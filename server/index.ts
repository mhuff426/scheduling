import express from 'express';
import type { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { initDb, readState, withMutation, resetDbForTests, getPool } from './db.js';
import { parseConfirmedWarnings } from './eligibility.js';
import {
  createTrade, respondToOpenTrade, withdrawResponse, acceptTrade, rejectDirect, claimGiveaway, cancelTrade,
  setExtraElection, tradeOptions, swapPartners,
} from './trades.js';
import { runCommand, mapOutcome, refusalResponse, findActor, type Command, type CommandContext, type Outcome } from './outcome.js';
import {
  apiKeyStatus, saveApiKey, clearApiKey, mysqlKeyStore,
  type ApiKeyContext,
} from './anthropicKey.js';
import { checkApiKey, getClaude, useScriptedClaude, type ClaudeScript } from './claude.js';
import { claudeScreener, screenSavedNote, screenUnscreenedNotes, type ScreeningDeps } from './preferenceScreening.js';
import { reviewPreferenceNote } from './preferenceReview.js';
import { testHooksEnabled } from './testHooks.js';
import { appSecret } from './config.js';
import { updateSettings } from './cadence.js';
import { createShiftType, editShiftType, deleteShiftType, retireShiftType } from './shiftTypes.js';
import { createOutsideShiftType, editOutsideShiftType, deleteOutsideShiftType } from './outsideShiftTypes.js';
import { recordOutsideShift, removeOutsideShift } from './outsideShifts.js';
import { createHoliday, editHoliday, deleteHoliday } from './holidays.js';
import { createAwayTime, editAwayTime, deleteAwayTime } from './awayTime.js';
import { buildIcs } from './ics.js';
import { requestMustOff, withdrawMustOff } from './mustOff.js';
import { createPerson, editPerson, removePerson, createRole, renameRole, deleteRole } from './people.js';
import { project, tradeSeenBy, type ReadRequest, type Refusal } from './projection.js';
import { can, capabilitiesOf, type Capability } from './capabilities.js';
import type { AgentRun, ApiKeyStatus, Db, PreferenceNote, Trade, User } from '../shared/types.js';
import { buildSchedule, deleteSchedule, reassignShift, rebuildSchedule } from './schedules.js';
import {
  agentRunPreview, agentRunPreviews, discardAgentRun, failInterruptedRuns, saveAgentVersion, saveGeneratorDraft, startAgentPass, startRebuildAgentPass,
} from './agentPass.js';
import { runAgentPass, type AgentRunnerDeps } from './agentRunner.js';
import { agentRunLogs } from './agentRunLog.js';
import { scriptedAgentIfSet, useScriptedAgent, type AgentScript } from './scriptedAgent.js';
import { claudeAgent } from './claudeAgent.js';
import type { SchedulingAgent } from './agent.js';
import { todayYmd } from '../shared/blocks.js';
import {
  passwordProblem, verifyPassword, ensureCredentialRows, getCredential,
  setPassword, createInvite, findUserIdByInviteToken, registeredMap,
} from './auth.js';
import { attachSession, sessionUserId, createSession, destroySession, sessionCookie, clearedSessionCookie, parseCookies } from './sessions.js';
import { sendInviteEmail, inviteLink } from './email.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json());

// Attach the session middleware. We defer pool resolution to per-request so
// the app can import this module before initDb() completes.
app.use((req: Request, res: Response, next) => {
  attachSession(getPool())(req, res, next);
});

// The auth, read and notification routes throw one of these to refuse
// (inside withMutation() it rolls the transaction back). Domain commands
// return an Outcome instead (see sendCommand).
class HttpError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}

// Express 4 doesn't catch rejected async handlers — every route goes through
// this wrapper.
const handle = (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response) => {
    fn(req, res).catch((e) => {
      if (e instanceof HttpError) {
        return res.status(e.status).json({ error: e.message, ...(e.code ? { code: e.code } : {}) });
      }
      const code = (e as { code?: string })?.code;
      if (code === 'ER_LOCK_WAIT_TIMEOUT') {
        return res.status(503).json({ error: 'The server is busy — please try again in a moment.' });
      }
      if (code === 'ECONNREFUSED' || code === 'PROTOCOL_CONNECTION_LOST' || code === 'ETIMEDOUT') {
        return res.status(503).json({ error: 'The database is unreachable — please try again in a moment.' });
      }
      console.error(e);
      res.status(500).json({ error: 'Unexpected server error.' });
    });
  };

// The route adapter for domain commands (ADR 0003): runs `command` in one
// transaction as the session user, as of today, and sends its outcome. A
// refusal rolls back unless it persists; outcome.ts maps reasons to statuses.
// Call it inside handle(), which still turns thrown errors into 500/503.
// `afterCommit` runs only after a success commits and may shape the response.
const sendCommand = async <T>(
  req: Request, res: Response, command: Command<T>, afterCommit?: (value: T) => unknown
) => {
  const { status, body } = await runCommand(withMutation, sessionUserId(req), todayYmd(), command, afterCommit);
  res.status(status).json(body);
};

// ---------------------------------------------------------------------------
// Auth helpers
// ---------------------------------------------------------------------------

// One refusal per reason, shared by the projection's refusals and the
// capability checks, so a read and a write refuse the same way.
const REFUSALS: Record<Refusal, HttpError> = {
  unauthenticated: new HttpError(401, 'Please log in.', 'unauthenticated'),
  forbidden: new HttpError(403, 'Admin access required.'),
  not_found: new HttpError(404, 'Unknown tab.'),
};

/** Returns the authed User, or throws 401. */
function authedUser(db: Db, req: Request): User {
  const uid = sessionUserId(req);
  const u = uid ? db.users.find((x) => x.id === uid) : undefined;
  if (!u) throw REFUSALS.unauthenticated;
  return u;
}

/**
 * Returns the authed User if they have the named capability, else throws 403.
 * Capabilities come from the viewer's current roles, read fresh on every request.
 */
function requireCapability(db: Db, req: Request, capability: Capability): User {
  const u = authedUser(db, req);
  if (!can(u, capability)) throw REFUSALS.forbidden;
  return u;
}

/** User fields safe to send to the client (no credentials). Merges optional `registered`. */
function redactUser(u: User, registered?: boolean): object {
  const base = { ...u };
  if (registered !== undefined) return { ...base, registered };
  return base;
}

// Single-instance in-memory login throttle. Acceptable: single-instance only.
const loginAttempts = new Map<string, { fails: number; lockedUntil: number }>();

function checkLoginThrottle(ip: string): void {
  const entry = loginAttempts.get(ip);
  if (entry && entry.lockedUntil > Date.now()) {
    throw new HttpError(429, 'Too many attempts — try again shortly.');
  }
}

function recordLoginFailure(ip: string): void {
  const entry = loginAttempts.get(ip) ?? { fails: 0, lockedUntil: 0 };
  entry.fails += 1;
  if (entry.fails >= 5) entry.lockedUntil = Date.now() + 30_000;
  loginAttempts.set(ip, entry);
}

function recordLoginSuccess(ip: string): void {
  loginAttempts.delete(ip);
}

// ---------------------------------------------------------------------------
// Auth routes
// ---------------------------------------------------------------------------

app.post('/api/auth/login', handle(async (req, res) => {
  const ip = req.ip || 'unknown';
  checkLoginThrottle(ip);
  const email = String(req.body.email || '').toLowerCase().trim();
  const password = String(req.body.password || '');
  const db = await readState();
  const user = db.users.find((u) => u.email?.toLowerCase() === email);
  if (!user) {
    recordLoginFailure(ip);
    throw new HttpError(401, 'Invalid email or password.');
  }
  const cred = await getCredential(getPool(), user.id);
  if (!cred || !cred.registered) {
    // User exists but has not set a password.
    return res.json({ needsRegistration: true });
  }
  const ok = await verifyPassword(password, cred.password_hash || '');
  if (!ok) {
    recordLoginFailure(ip);
    throw new HttpError(401, 'Invalid email or password.');
  }
  recordLoginSuccess(ip);
  const { id, expiresAt } = await createSession(getPool(), user.id);
  res.setHeader('Set-Cookie', sessionCookie(id));
  return res.json({ user: redactUser(user, true) });
}));

app.post('/api/auth/register', handle(async (req, res) => {
  const { token, email, password } = req.body;
  const prob = passwordProblem(password);
  if (prob) throw new HttpError(400, prob);

  const pool = getPool();
  let userId: string;

  if (token) {
    const uid = await findUserIdByInviteToken(pool, String(token));
    if (!uid) throw new HttpError(400, 'This invite link is invalid or has expired.');
    userId = uid;
  } else if (email) {
    const emailNorm = String(email).toLowerCase().trim();
    const db = await readState();
    const user = db.users.find((u) => u.email?.toLowerCase() === emailNorm);
    if (!user) throw new HttpError(404, 'No account found with that email.');
    const cred = await getCredential(pool, user.id);
    if (cred?.registered) throw new HttpError(400, 'This account is already set up — log in instead.');
    userId = user.id;
  } else {
    throw new HttpError(400, 'token or email is required.');
  }

  await setPassword(pool, userId, String(password));
  const db = await readState();
  const user = db.users.find((u) => u.id === userId);
  if (!user) throw new HttpError(404, 'User not found.');
  const { id } = await createSession(pool, userId);
  res.setHeader('Set-Cookie', sessionCookie(id));
  return res.json({ user: redactUser(user, true) });
}));

app.post('/api/auth/logout', handle(async (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  const sid = cookies['sid'];
  if (sid && sid !== 'logged-out') {
    await destroySession(getPool(), sid).catch(() => {});
  }
  res.setHeader('Set-Cookie', clearedSessionCookie());
  return res.json({ ok: true });
}));

app.get('/api/auth/me', handle(async (req, res) => {
  const uid = sessionUserId(req);
  if (!uid) return res.status(401).json({ error: 'Not logged in.' });
  const db = await readState();
  const user = db.users.find((u) => u.id === uid);
  if (!user) return res.status(401).json({ error: 'Not logged in.' });
  const map = await registeredMap(getPool());
  // The viewer's capabilities ride with their user record: the UI's hint for
  // which controls to show. The server still checks every request.
  return res.json({ user: redactUser(user, !!map[user.id]), capabilities: capabilitiesOf(user) });
}));

// Dev/test-only impersonation (never in production).
if (process.env.NODE_ENV !== 'production') {
  app.post('/api/dev/impersonate', handle(async (req, res) => {
    const { userId } = req.body;
    const db = await readState();
    const user = db.users.find((u) => u.id === userId);
    if (!user) throw new HttpError(404, 'User not found.');
    const { id } = await createSession(getPool(), user.id);
    res.setHeader('Set-Cookie', sessionCookie(id));
    return res.json({ user: redactUser(user) });
  }));
}

// ---------------------------------------------------------------------------
// Test-only hooks
// ---------------------------------------------------------------------------

// Gated by testHooksEnabled() (E2E_TESTING=1, never in production) so they
// never exist in normal runs.
// - reset: e2e seeds a known DB state before each test so cases never depend
//   on ambient dev data. It also puts Claude back on the stock script.
// - claude: scripts the Claude stub (./claude.ts). Under the test hooks every
//   Claude client is the stub, so e2e never needs a network or a real key; the
//   stock script ({}) accepts any key. #114's scripted agent sets replies here.
// - agent: scripts the agent pass (./scriptedAgent.ts). Under the test hooks
//   every agent pass plays the script (by default: no moves, then finish).
if (testHooksEnabled()) {
  useScriptedClaude({});
  useScriptedAgent({ calls: [] });
  app.post('/api/test/reset', handle(async (req, res) => {
    await resetDbForTests(req.body as Db);
    useScriptedClaude({});
    useScriptedAgent({ calls: [] });
    res.json({ ok: true });
  }));
  app.post('/api/test/agent', handle(async (req, res) => {
    const body = (req.body ?? {}) as Partial<AgentScript>;
    useScriptedAgent({
      calls: Array.isArray(body.calls) ? body.calls : [],
      ...(body.fail ? { fail: String(body.fail) } : {}),
      ...(Number(body.turnMs) > 0 ? { turnMs: Math.min(Number(body.turnMs), 10_000) } : {}),
    });
    res.json({ ok: true });
  }));
  app.post('/api/test/claude', handle(async (req, res) => {
    useScriptedClaude((req.body ?? {}) as ClaudeScript);
    res.json({ ok: true });
  }));
}

// ---- whole app state (kept for debugging/tooling; the client fetches per tab) ----
// ---- reads: thin adapters over the read projection (ADR 0002) ----
// Each tab fetches only the collections it renders. Cross-tab data (users,
// notifications) deliberately has its OWN endpoints — fetched alongside
// every tab and easy to upgrade to an SSE stream later.
async function projectRead(req: Request, request: ReadRequest): Promise<object> {
  const db = await readState();
  const out = project(db, sessionUserId(req), request);
  if ('refused' in out) throw REFUSALS[out.refused];
  return 'state' in out ? out.state : out;
}

// Whole app state, for debugging/tooling (admin-only); the client fetches per tab.
app.get('/api/state', handle(async (req, res) => {
  res.json(await projectRead(req, { kind: 'state' }));
}));

app.get('/api/tabs/:tab', handle(async (req, res) => {
  res.json(await projectRead(req, { kind: 'tab', tab: req.params.tab }));
}));

app.get('/api/users', handle(async (req, res) => {
  // Refuse before touching the credential store.
  if (!sessionUserId(req)) throw REFUSALS.unauthenticated;
  res.json(await projectRead(req, { kind: 'users', registered: await registeredMap(getPool()) }));
}));

app.get('/api/notifications', handle(async (req, res) => {
  const db = await readState();
  const user = authedUser(db, req);
  res.json({ notifications: db.notifications.filter((n) => n.userId === user.id) });
}));

// ---- roster (commands in ./people.ts) ----
// Creating a person commits the data first; the credential row and invite
// are made after, outside the transaction.
app.post('/api/users', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => createPerson(db, ctx, req.body), async (user) => {
    const pool = getPool();
    await ensureCredentialRows(pool, [user.id]);
    const rawToken = await createInvite(pool, user.id);
    const link = inviteLink(rawToken);
    const { delivered } = await sendInviteEmail({ to: user.email!, name: user.name, link });
    return { ...redactUser(user, false), ...(delivered ? {} : { inviteLink: link }) };
  })));

// Preference-note screening (#119): Claude, on the stored key, through the
// shared client; no screener when no key is set. The agent pass (#114) runs
// screenUnscreenedNotes(screening) before the agent is briefed (agentRunner).
const screening: ScreeningDeps = {
  read: readState,
  mutate: withMutation,
  screener: async () => {
    const client = await getClaude(mysqlKeyStore(getPool()), appSecret());
    return client ? claudeScreener(client) : null;
  },
};

// Saving a note answers at once; the note is screened after, outside the
// command, and its status changes when the verdict comes back.
app.put('/api/users/:id', handle((req, res) => {
  let noteBefore: PreferenceNote | undefined;
  return sendCommand(req, res, (db, ctx) => {
    noteBefore = db.users.find((u) => u.id === req.params.id)?.preferenceNote;
    return editPerson(db, ctx, { ...req.body, id: req.params.id });
  }, (user) => {
    screenSavedNote(screening, noteBefore, user).catch((e) => console.error('[screening] failed to record a verdict', e));
    return user;
  });
}));

// An admin clears or upholds a flagged note (#120); the body carries the
// decision and the note's text as the admin read it.
app.put('/api/users/:id/preference-note/review', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => reviewPreferenceNote(db, ctx, { ...req.body, id: req.params.id }))));

app.delete('/api/users/:id', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => removePerson(db, ctx, { id: req.params.id }), async (removed) => {
    // Explicit cleanup of auth tables (no FK cascade — see schema comments).
    const pool = getPool();
    await pool.query('DELETE FROM `user_credentials` WHERE `user_id` = ?', [req.params.id]);
    await pool.query('DELETE FROM `sessions` WHERE `user_id` = ?', [req.params.id]);
    return removed;
  })));

// ---- resend invite ----
app.post('/api/users/:id/resend-invite', handle(async (req, res) => {
  const db = await readState();
  requireCapability(db, req, 'managePeople');
  const user = db.users.find((u) => u.id === req.params.id);
  if (!user) throw new HttpError(404, 'User not found.');
  const pool = getPool();
  const cred = await getCredential(pool, user.id);
  if (cred?.registered) throw new HttpError(400, 'This user has already registered.');
  await ensureCredentialRows(pool, [user.id]);
  const rawToken = await createInvite(pool, user.id);
  const link = inviteLink(rawToken);
  const { delivered } = await sendInviteEmail({ to: user.email || '', name: user.name, link });
  return res.json({ ok: true, ...(delivered ? {} : { inviteLink: link }) });
}));

// ---- employee roles (commands in ./people.ts) ----
app.post('/api/roles', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => createRole(db, ctx, req.body))));

app.put('/api/roles/:id', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => renameRole(db, ctx, { ...req.body, id: req.params.id }))));

app.delete('/api/roles/:id', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => deleteRole(db, ctx, { id: req.params.id }))));

// ---- shift types (./shiftTypes.ts) ----
app.post('/api/shift-types', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => createShiftType(db, ctx, req.body))));

app.put('/api/shift-types/:id', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => editShiftType(db, ctx, { ...req.body, id: req.params.id }))));

app.delete('/api/shift-types/:id', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => deleteShiftType(db, ctx, { id: req.params.id }))));

app.post('/api/shift-types/:id/retire', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => retireShiftType(db, ctx, { id: req.params.id }))));

// ---- outside shift types (./outsideShiftTypes.ts, ADR 0010) ----
app.post('/api/outside-shift-types', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => createOutsideShiftType(db, ctx, req.body))));

app.put('/api/outside-shift-types/:id', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => editOutsideShiftType(db, ctx, { ...req.body, id: req.params.id }))));

app.delete('/api/outside-shift-types/:id', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => deleteOutsideShiftType(db, ctx, { id: req.params.id }))));

// ---- settings ----
app.put('/api/settings', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => updateSettings(db, ctx, req.body ?? {}))));

// ---- the Anthropic API key (./anthropicKey.ts, ADR 0008) ----
// Write-only: every response is the key's status, never the key. The body of
// a save is never logged.
// The read adapter: runs a read-only command on the current data as the
// session user, as of today, and sends its outcome (refusals mapped as
// sendCommand's are).
const sendRead = async <T>(req: Request, res: Response, read: (db: Db, ctx: CommandContext) => Outcome<T>) => {
  const db = await readState();
  const actor = findActor(db.users, sessionUserId(req));
  const o = actor.ok ? read(db, { actor: actor.value, today: todayYmd() }) : actor;
  sendOutcome(res, o);
};

const sendOutcome = <T>(res: Response, o: Outcome<T>) => {
  const { status, body } = o.ok ? { status: 200, body: o.value } : refusalResponse(o.refusal);
  res.status(status).json(body);
};

const sendKeyCommand = async (
  req: Request, res: Response, command: (ctx: ApiKeyContext) => Promise<Outcome<ApiKeyStatus>>
) => {
  const actor = findActor((await readState()).users, sessionUserId(req));
  const o = actor.ok ? await command({ actor: actor.value, store: mysqlKeyStore(getPool()), secret: appSecret() }) : actor;
  sendOutcome(res, o);
};

app.get('/api/anthropic-key', handle((req, res) => sendKeyCommand(req, res, apiKeyStatus)));

app.put('/api/anthropic-key', handle((req, res) =>
  sendKeyCommand(req, res, (ctx) => saveApiKey(ctx, { key: req.body?.key }, checkApiKey))));

app.delete('/api/anthropic-key', handle((req, res) => sendKeyCommand(req, res, clearApiKey)));

// ---- time off requests ----
app.post('/api/timeoff', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => requestMustOff(db, ctx, req.body))));

app.delete('/api/timeoff/:id', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => withdrawMustOff(db, ctx, { id: req.params.id }))));

// ---- outside shifts (./outsideShifts.ts): own, or anyone's for an admin; no notification ----
app.post('/api/outside-shifts', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => recordOutsideShift(db, ctx, req.body ?? {}))));

app.delete('/api/outside-shifts/:id', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => removeOutsideShift(db, ctx, { id: req.params.id }))));

// ---- away time (./awayTime.ts; admin-managed, never counts against vacation) ----
app.post('/api/awaytime', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => createAwayTime(db, ctx, req.body))));

app.put('/api/awaytime/:id', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => editAwayTime(db, ctx, { ...req.body, id: req.params.id }))));

app.delete('/api/awaytime/:id', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => deleteAwayTime(db, ctx, { id: req.params.id }))));

// ---- holidays (./holidays.ts) ----
app.post('/api/holidays', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => createHoliday(db, ctx, req.body))));

app.put('/api/holidays/:id', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => editHoliday(db, ctx, { ...req.body, id: req.params.id }))));

app.delete('/api/holidays/:id', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => deleteHoliday(db, ctx, { id: req.params.id }))));

// ---- schedules ----
app.post('/api/schedules', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => buildSchedule(db, ctx, req.body))));

app.post('/api/schedules/:id/rebuild', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => rebuildSchedule(db, ctx, { ...req.body, id: req.params.id }))));

app.post('/api/schedules/:id/reassign', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => reassignShift(db, ctx, { ...req.body, id: req.params.id }))));

app.delete('/api/schedules/:id', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => deleteSchedule(db, ctx, { id: req.params.id }))));

// ---- the agent pass (./agentPass.ts, ADR 0007) ----
// Starting a run makes the generator draft and records the run in one
// transaction; the agent then works in the background, outside it
// (./agentRunner.ts). The client polls GET /api/agent-runs for progress and
// the preview.
// Before the agent is briefed, every unscreened preference note is screened
// (#125), so only notes that passed (or were cleared) reach it.
const agentRunner: AgentRunnerDeps = {
  read: readState, mutate: withMutation, screenNotes: () => screenUnscreenedNotes(screening),
};
app.get('/api/agent-runs', handle((req, res) => sendRead(req, res, agentRunPreviews)));

// The run logs (#128): every log, with ?scheduleId= a schedule's own and its
// block's unsaved runs', or with ?startDate= a block's unsaved runs' only.
// Schedule builders only; employees get 403.
const queryString = (v: unknown) => (typeof v === 'string' ? v : undefined);
app.get('/api/agent-run-logs', handle((req, res) => sendRead(req, res, (db, ctx) =>
  agentRunLogs(db, ctx, { scheduleId: queryString(req.query.scheduleId), startDate: queryString(req.query.startDate) }))));

// Starts a run: `start` makes the draft and records the run (Build or
// Rebuild), refused with no API key, then the agent works on it in the
// background: the scripted agent under the test hooks, else Claude. The
// model, limits and run instructions in the body are kept on the run, where
// the agent reads them.
const launchAgentPass = (start: (db: Db, ctx: CommandContext, req: Request, agent: SchedulingAgent | null) => Outcome<AgentRun>) =>
  handle(async (req, res) => {
    const client = await getClaude(mysqlKeyStore(getPool()), appSecret());
    const agent = client ? scriptedAgentIfSet() ?? claudeAgent(client) : null;
    return sendCommand(req, res, (db, ctx) => mapOutcome(start(db, ctx, req, agent), (run) => agentRunPreview(db, run)),
      (preview) => {
        runAgentPass(agentRunner, preview.id, agent!);
        return preview;
      });
  });

app.post('/api/agent-runs', launchAgentPass((db, ctx, req, agent) => startAgentPass(db, ctx, req.body, agent)));

app.post('/api/schedules/:id/agent-runs', launchAgentPass((db, ctx, req, agent) =>
  startRebuildAgentPass(db, ctx, { ...req.body, id: req.params.id }, agent)));

app.post('/api/agent-runs/:id/save-agent-version', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => saveAgentVersion(db, ctx, { id: req.params.id }))));

app.post('/api/agent-runs/:id/save-draft', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => saveGeneratorDraft(db, ctx, { id: req.params.id }))));

app.delete('/api/agent-runs/:id', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => discardAgentRun(db, ctx, { id: req.params.id }))));

// ---- shift trading ----
// Trade commands (./trades.ts) run through sendCommand. The trade in a
// response is the one the actor's projection would show, never the raw row
// (an employee never receives a coworker's responses).
const seenByActor = (db: Db, ctx: CommandContext, o: Outcome<Trade>) =>
  mapOutcome(o, (trade) => tradeSeenBy(db, ctx.actor.id, trade));

// A trade request's body with its `confirmedWarnings` read into messages, and
// the trade named in the path.
const tradeInput = (req: Request) => ({
  ...req.body, tradeId: req.params.id,
  confirmedWarnings: parseConfirmedWarnings(req.body?.confirmedWarnings),
});

app.post('/api/trades', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => seenByActor(db, ctx, createTrade(db, ctx, tradeInput(req))))));

app.post('/api/trades/:id/respond', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => seenByActor(db, ctx, respondToOpenTrade(db, ctx, tradeInput(req))))));

app.post('/api/trades/:id/withdraw', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => seenByActor(db, ctx, withdrawResponse(db, ctx, tradeInput(req))))));

app.post('/api/trades/:id/accept', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => seenByActor(db, ctx, acceptTrade(db, ctx, tradeInput(req))))));

app.post('/api/trades/:id/reject', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => seenByActor(db, ctx, rejectDirect(db, ctx, tradeInput(req))))));

app.post('/api/trades/:id/claim', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => seenByActor(db, ctx, claimGiveaway(db, ctx, tradeInput(req))))));

app.post('/api/trades/:id/cancel', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => seenByActor(db, ctx, cancelTrade(db, ctx, tradeInput(req))))));

// Read-only eligibility lookups so the UI only offers feasible trades.
app.get('/api/schedules/:id/trade-options', handle(async (req, res) => {
  const db = await readState();
  const authed = authedUser(db, req);
  return res.json(tradeOptions(db, req.params.id, authed.id, todayYmd()));
}));

app.get('/api/schedules/:id/swap-partners', handle(async (req, res) => {
  const db = await readState();
  const authed = authedUser(db, req);
  return res.json(
    swapPartners(db, req.params.id, authed.id, {
      date: req.query.date as string,
      shiftTypeId: req.query.shiftTypeId as string,
    }, todayYmd())
  );
}));

// Split your extra days (worked beyond required) into extra vacation and
// incentive pay. Repeatable — the new split replaces the old one.
app.put('/api/schedules/:id/extra-election', handle((req, res) =>
  sendCommand(req, res, (db, ctx) => setExtraElection(db, ctx, { ...req.body, scheduleId: req.params.id }))));

app.put('/api/notifications/read', handle(async (req, res) => {
  await withMutation((db) => {
    const authed = authedUser(db, req);
    for (const n of db.notifications) {
      if (n.userId === authed.id) n.read = true;
    }
  });
  res.json({ ok: true });
}));

// Dismissing hides a notification from the Trades inbox for good. The bulk
// route clears the viewer's whole list; the per-id route clears one.
app.put('/api/notifications/dismiss', handle(async (req, res) => {
  await withMutation((db) => {
    const authed = authedUser(db, req);
    for (const n of db.notifications) {
      if (n.userId === authed.id) { n.read = true; n.dismissed = true; }
    }
  });
  res.json({ ok: true });
}));

app.put('/api/notifications/:id/dismiss', handle(async (req, res) => {
  await withMutation((db) => {
    const authed = authedUser(db, req);
    const n = db.notifications.find((x) => x.id === req.params.id);
    if (!n) throw new HttpError(404, 'Notification not found.');
    if (n.userId !== authed.id)
      throw new HttpError(403, 'You can only dismiss your own notifications.');
    n.read = true;
    n.dismissed = true;
  });
  res.json({ ok: true });
}));

// ---- personal calendar export ----
app.get('/api/schedules/:id/ics', handle(async (req, res) => {
  const db = await readState();
  const schedule = db.schedules.find((s) => s.id === req.params.id);
  if (!schedule) throw new HttpError(404, 'Schedule not found.');
  const authed = authedUser(db, req);
  // Without "see everyone's records" a viewer always gets their own ICS;
  // with it they may pass ?userId for someone else.
  const targetId = can(authed, 'seeEveryonesRecords') && req.query.userId ? req.query.userId as string : authed.id;
  const user = db.users.find((u) => u.id === targetId);
  if (!user) throw new HttpError(404, 'User not found.');
  const mine = schedule.assignments.filter((a) => a.userId === user.id);
  const ics = buildIcs({
    user,
    assignments: mine,
    shiftTypes: db.shiftTypes,
    scheduleId: schedule.id,
  });
  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="shifts-${user.name.replace(/[^a-z0-9]/gi, '-').toLowerCase()}.ics"`
  );
  res.send(ics);
}));

// ---- static hosting of the built frontend (after `npm run build`) ----
const dist = path.join(__dirname, '..', 'dist');
if (fs.existsSync(path.join(dist, 'index.html'))) {
  app.use(express.static(dist));
  app.get('*', (req, res) => res.sendFile(path.join(dist, 'index.html')));
}

// API_PORT, not PORT — dev tools (e.g. preview panels) inject PORT for the
// frontend server, and the API must not steal it.
const PORT = process.env.API_PORT || 3001;
initDb()
  .then(async () => {
    const pool = getPool();
    // An agent pass still marked running lost its agent with the last server.
    const lost = await withMutation(failInterruptedRuns);
    if (lost) console.log(`[agent pass] ${lost} run${lost === 1 ? '' : 's'} interrupted by a restart marked failed`);
    const db = await readState();
    // Ensure every user has a credential row (idempotent).
    await ensureCredentialRows(pool, db.users.map((u) => u.id));
    // Bootstrap: if no admin has registered, print a one-time setup link.
    const map = await registeredMap(pool);
    const admins = db.users.filter((u) => can(u, 'managePeople'));
    const anyAdminRegistered = admins.some((u) => map[u.id]);
    if (!anyAdminRegistered && admins.length > 0) {
      const firstAdmin = admins[0];
      const rawToken = await createInvite(pool, firstAdmin.id);
      const link = inviteLink(rawToken);
      console.log(`\n[bootstrap] No admin has a password yet. One-time setup link:\n  ${link}\n`);
    }
    app.listen(PORT, () => console.log(`API listening on http://localhost:${PORT}`));
  })
  .catch((err) => {
    console.error('Failed to initialize database:', err);
    process.exit(1);
  });

// Every committed transaction is durable — nothing to flush on shutdown.
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => process.exit(0));
}
