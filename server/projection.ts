// The read projection (ADR 0002): every data read goes through `project`,
// which takes the data, the viewer (or no viewer) and what was asked for, and
// returns what that viewer may see. Read routes are thin adapters over it.
// No HTTP here: refusals are values the route turns into status codes.
//
// Extending it: what an employee may see of each collection lives in
// EMPLOYEE_VIEWS, one function per collection. A collection's view takes the
// rows and the viewer context and returns the rows that viewer may see.
// Admins see every collection whole. Which tabs employees may read at all,
// and what each tab sends besides its collections, lives in TAB_RULES.
import type { AppState, Db, Schedule, Trade, User } from '../shared/types.js';
import { hasRequiredRole } from '../shared/roles.js';
import type { CollectionKey } from './mysql.js';
import { preferenceStandings } from './scheduler.js';
import { DEFAULT_DATA } from './db.js';
import { can, capabilitiesOf, type Capability } from './capabilities.js';

export const TAB_KEYS = {
  schedule: ['schedules', 'shiftTypes', 'holidays', 'trades', 'settings'],
  // outsideShiftTypes: what a person may pick when recording an outside shift.
  preferences: ['timeOff', 'awayTime', 'holidays', 'settings', 'schedules', 'outsideShiftTypes', 'outsideShifts'],
  trades: ['schedules', 'trades', 'shiftTypes'],
  // trades: Rebuild lists what it would discard, a schedule's trades among it.
  // outsideShifts: the outside shift types' in-use locks read them.
  admin: ['roles', 'shiftTypes', 'settings', 'timeOff', 'schedules', 'awayTime', 'holidays', 'trades', 'outsideShiftTypes', 'outsideShifts'],
} satisfies Record<string, CollectionKey[]>;

export type TabName = keyof typeof TAB_KEYS;

// Who may read each tab beyond the admins, and what a tab sends besides its
// collections. A tab missing `employeesMayRead` is refused to employees, so a
// new tab stays invisible to them until someone decides what they may see.
// `adminKeys` are collections the tab sends only to viewers who see
// everyone's records; everyone else gets them empty on that tab.
type TabRule = { employeesMayRead?: true; adminKeys?: CollectionKey[]; extras?: (db: Db) => Partial<AppState> };
const TAB_RULES: { [T in TabName]: TabRule } = {
  // Outside shifts show on the schedule view for admins only (#151); a person
  // sees their own on the preferences calendar.
  schedule: { employeesMayRead: true, adminKeys: ['outsideShiftTypes', 'outsideShifts'] },
  preferences: { employeesMayRead: true, extras: (db) => ({ fullDays: fullDays(db) }) },
  trades: { employeesMayRead: true },
  admin: { extras: (db) => ({ fullDays: fullDays(db), preferenceStandings: preferenceStandings(db) }) },
};

export type ReadRequest =
  | { kind: 'state' }
  | { kind: 'tab'; tab: string }
  // `registered` (from the credential store, not the Db) is merged into each user record.
  | { kind: 'users'; registered: Record<string, boolean> };

export type Refusal = 'unauthenticated' | 'forbidden' | 'not_found';

export type Projection =
  | { refused: Refusal }
  | { state: AppState }
  // Admins get each record with `registered`; employees get no registration status.
  // `viewer` carries the viewer's own capabilities.
  | { users: User[]; viewer: { capabilities: Capability[] } };

/** Who is reading, resolved once per read and handed to every collection view. */
export type ViewContext = { viewer: User; db: Db };

type CollectionView<K extends CollectionKey> = (rows: Db[K], ctx: ViewContext) => Db[K];

const whole = <T,>(rows: T): T => rows;

// Away time is private to the person and the admins; the away memo is admin-only,
// so even the person's own away time reaches them with its label but no memo.
const ownAwayTimeWithoutMemo: CollectionView<'awayTime'> = (rows, { viewer }) =>
  rows.filter((a) => a.userId === viewer.id).map(({ memo: _memo, ...rest }) => rest);

// Trades an employee may see: ones they offered (posted, or offered a shift in
// reply to), were offered or claimed, whatever their status; plus coworkers'
// open trades and giveaways that are still open. Direct trades between two
// other people and coworkers' finished trades are hidden.
const tradesOpenToViewer: CollectionView<'trades'> = (trades, { viewer }) =>
  trades.filter((t) =>
    t.fromUserId === viewer.id ||
    t.toUserId === viewer.id ||
    t.claimedBy === viewer.id ||
    t.responses.some((r) => r.userId === viewer.id) ||
    (t.status === 'open' && (t.type === 'open' || t.type === 'giveaway')))
    .map((t) => ownResponsesUnlessPoster(t, viewer));

// The poster of an open trade sees every response to it; anyone else sees
// only the responses they offered themselves.
const ownResponsesUnlessPoster = (t: Trade, viewer: User): Trade =>
  t.fromUserId === viewer.id ? t : { ...t, responses: t.responses.filter((r) => r.userId === viewer.id) };

/**
 * One trade as this viewer's projection would show it: for a mutation's
 * response, so a route never sends a raw trade row.
 */
export function tradeSeenBy(db: Db, viewerId: string, trade: Trade): Trade {
  const viewer = db.users.find((u) => u.id === viewerId);
  if (!viewer) throw new Error(`tradeSeenBy: unknown viewer ${viewerId}`);
  return seesEveryonesRecords(viewer) ? trade : ownResponsesUnlessPoster(trade, viewer);
}

// Schedule settlement is private to the person and the admins: an employee's
// copy keeps the dates, people, assignments, unfilled slots and contractor
// shifts with their labels (a contractor isn't a person in the system), plus
// only their own vacation charges, extra-day election, and required shifts
// and shift maximum. The schedule's warnings, counts, preference stats and
// overnight shares (with each person's overnight target, which reflects their
// private overnight preference) are admin-only and left out.
const ownSettlement: CollectionView<'schedules'> = (rows, { viewer }) =>
  rows.map((s): Schedule => {
    const { warnings: _warnings, counts: _counts, preferenceStats: _stats, overnightShares: _shares, ...own } = s;
    if (s.vacationCharges) own.vacationCharges = s.vacationCharges.filter((c) => c.userId === viewer.id);
    if (s.extraElections) {
      const el = s.extraElections[viewer.id];
      own.extraElections = el ? { [viewer.id]: el } : {};
    }
    if (s.personValues) {
      const v = s.personValues[viewer.id];
      own.personValues = v ? { [viewer.id]: v } : {};
    }
    return own;
  });

// Coworkers appear by name and colour only (ADR 0002); the viewer's own record
// stays complete. The client must treat other users' other fields as absent.
const coworkersByName: CollectionView<'users'> = (rows, { viewer }) =>
  rows.map((u) => (u.id === viewer.id ? u : ({ id: u.id, name: u.name, color: u.color } as User)));

// What an employee may see of each collection. Every key must be listed, so a
// new collection can't reach employees until someone decides its view.
const EMPLOYEE_VIEWS: { [K in CollectionKey]: CollectionView<K> } = {
  users: coworkersByName,
  roles: whole,
  shiftTypes: whole,
  settings: whole,
  // Must-off days are private to their owner (ADR 0002); coworkers learn only
  // which days are full, from `fullDays` on the tab read.
  timeOff: (rows, { viewer }) => rows.filter((t) => t.userId === viewer.id),
  schedules: ownSettlement,
  trades: tradesOpenToViewer,
  notifications: whole,
  awayTime: ownAwayTimeWithoutMemo,
  holidays: whole,
  meta: whole,
  // Agent runs are for schedule builders only (GET /api/agent-runs).
  agentRuns: () => [],
  // Run logs are for schedule builders only (GET /api/agent-run-logs, #128).
  agentRunLogs: () => [],
  // Outside shift types the viewer's roles allow (the ones they may record),
  // plus those of their own outside shifts, kept after losing a role.
  outsideShiftTypes: (rows, { viewer, db }) => (rows ?? []).filter((o) => hasRequiredRole(viewer, o)
    || (db.outsideShifts ?? []).some((s) => s.userId === viewer.id && s.outsideShiftTypeId === o.id)),
  // Outside shifts are private to the person and admins (ADR 0002): where
  // someone else works is never sent to a coworker.
  outsideShifts: (rows, { viewer }) => (rows ?? []).filter((o) => o.userId === viewer.id),
};

// Admins see every collection whole: the "see everyone's records" capability.
const seesEveryonesRecords = (u: User) => can(u, 'seeEveryonesRecords');

function viewOf<K extends CollectionKey>(key: K, ctx: ViewContext): Db[K] {
  if (seesEveryonesRecords(ctx.viewer)) return ctx.db[key];
  return EMPLOYEE_VIEWS[key](ctx.db[key], ctx);
}

// Tab responses keep the full AppState shape (components index collections
// without guards); unrequested keys are empty/default.
function emptyState(): AppState {
  return {
    users: [], roles: [], shiftTypes: [], timeOff: [], schedules: [],
    trades: [], notifications: [], awayTime: [], holidays: [], outsideShiftTypes: [], outsideShifts: [],
    settings: structuredClone(DEFAULT_DATA.settings),
    meta: { rotationCursor: 0 },
  };
}

// Full days: dates where everyone's must-off days reach the per-day limit.
// Sent instead of the must-off days themselves, so nobody learns who is off
// or how many.
export function fullDays(db: Db): string[] {
  const perDay = new Map<string, number>();
  for (const t of db.timeOff) if (t.type === 'vacation') perDay.set(t.date, (perDay.get(t.date) || 0) + 1);
  return [...perDay].filter(([, n]) => n >= db.settings.maxVacationPerDay).map(([d]) => d).sort();
}

const isTab = (t: string): t is TabName => Object.prototype.hasOwnProperty.call(TAB_KEYS, t);

export function project(db: Db, viewerId: string | null, request: ReadRequest): Projection {
  const viewer = viewerId ? db.users.find((u) => u.id === viewerId) : undefined;
  if (!viewer) return { refused: 'unauthenticated' };
  const ctx: ViewContext = { viewer, db };

  switch (request.kind) {
    case 'state': {
      if (!seesEveryonesRecords(viewer)) return { refused: 'forbidden' };
      // Run logs grow with every agent pass: read from their own route (#128).
      const { agentRunLogs: _logs, ...rest } = db;
      return { state: { ...rest, preferenceStandings: preferenceStandings(db) } };
    }

    case 'tab': {
      if (!isTab(request.tab)) return { refused: 'not_found' };
      const rule = TAB_RULES[request.tab];
      if (!rule.employeesMayRead && !seesEveryonesRecords(viewer)) return { refused: 'forbidden' };
      const out = emptyState();
      const keys: readonly CollectionKey[] = TAB_KEYS[request.tab];
      for (const k of keys) (out as any)[k] = viewOf(k, ctx);
      if (seesEveryonesRecords(viewer)) for (const k of rule.adminKeys ?? []) (out as any)[k] = viewOf(k, ctx);
      return { state: { ...out, ...rule.extras?.(db) } };
    }

    case 'users': {
      // The viewer's own capabilities ride on every users poll, so a role
      // change reaches the UI without an extra request.
      const viewerCaps = { capabilities: capabilitiesOf(viewer) };
      // Registration status goes to admins only.
      if (!seesEveryonesRecords(viewer)) return { users: viewOf('users', ctx), viewer: viewerCaps };
      return {
        users: viewOf('users', ctx).map((u) => ({ ...u, registered: !!request.registered[u.id] })),
        viewer: viewerCaps,
      };
    }
  }
}
