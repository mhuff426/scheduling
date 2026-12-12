// The shared Claude client (#117, ADR 0008). Preference-note screening (#113)
// and the agent pass (#114) get their client here and nowhere else: one when
// a working key is stored, nothing when none is (or it can't be read), so with
// no key the app behaves exactly as before.
import Anthropic from '@anthropic-ai/sdk';
import { readApiKey, type ApiKeyStore, type KeyCheck } from './anthropicKey.js';
import { testHooksEnabled } from './testHooks.js';
import { refuse, type Refused } from './outcome.js';

/** The smallest Claude model: the key check's, and the scripted stub's. */
export const HAIKU = 'claude-haiku-5-5';

export type ClaudeClient = Anthropic;

type Env = Record<string, string | undefined>;

// ---------------------------------------------------------------------------
// The scripted stub (test hooks only)
// ---------------------------------------------------------------------------

/**
 * What the scripted stub answers. It is a real SDK client whose `fetch`
 * answers the way Anthropic would, so SDK errors and replies come out exactly
 * as they would from the network, and nothing ever leaves the process.
 */
export interface ClaudeScript {
  /** Every call fails the way Anthropic would for such a key. Left out, calls succeed. */
  fail?: 'invalid-key' | 'no-credits' | 'unreachable';
  /**
   * Replies handed out in order, one per call, across all clients (#114's
   * scripted agent). Each is laid over a stock reply, so give only the fields
   * that matter. Once they run out, every call gets the stock reply.
   */
  replies?: Array<Partial<Anthropic.Message>>;
}

const STOCK_REPLY: Anthropic.Message = {
  id: 'msg_scripted', type: 'message', role: 'assistant', model: HAIKU,
  content: [{ type: 'text', text: 'OK', citations: null }],
  stop_reason: 'end_turn', stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
} as Anthropic.Message;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const apiError = (status: number, type: string, message: string) =>
  json(status, { type: 'error', error: { type, message } });

function scriptedFetch(script: ClaudeScript): typeof fetch {
  const replies = [...(script.replies ?? [])];
  return async () => {
    switch (script.fail) {
      case 'unreachable': throw new TypeError('fetch failed');
      case 'invalid-key': return apiError(401, 'authentication_error', 'invalid x-api-key');
      case 'no-credits': return apiError(400, 'invalid_request_error',
        'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.');
    }
    return json(200, { ...STOCK_REPLY, ...replies.shift() });
  };
}

let stubFetch: typeof fetch | null = null;

/**
 * Turns the scripted stub on (or, with null, off) for every client this
 * module hands out. Throws unless the test hooks are on, so it can't be
 * turned on in production.
 */
export function useScriptedClaude(next: ClaudeScript | null, env: Env = process.env): void {
  if (!testHooksEnabled(env)) throw new Error('The scripted Claude stub is for tests only (E2E_TESTING=1, not production).');
  stubFetch = next ? scriptedFetch(next) : null;
}

// ---------------------------------------------------------------------------
// Handing out clients
// ---------------------------------------------------------------------------

// The stored key only ever goes to Anthropic. The SDK would otherwise take
// its host from ANTHROPIC_BASE_URL (or a profile) and add headers from
// ANTHROPIC_CUSTOM_HEADERS, so a stray variable on the server could send the
// key elsewhere. An explicit baseURL and apiKey rule out the variable and the
// profiles; each environment header is unset (a null default header removes
// it); and the log level is pinned so ANTHROPIC_LOG can't turn on request logs.
const ANTHROPIC_API = 'https://api.anthropic.com';

function noEnvironmentHeaders(env: Env): Record<string, null> {
  const names = (env.ANTHROPIC_CUSTOM_HEADERS ?? '').split('\n')
    .filter((line) => line.includes(':'))
    .map((line) => line.slice(0, line.indexOf(':')).trim());
  return Object.fromEntries(names.map((name) => [name, null]));
}

/** A Claude client for `apiKey`: the scripted stub when it's on, else the real thing. */
export function claudeFor(apiKey: string): ClaudeClient {
  const pinned = {
    apiKey, baseURL: ANTHROPIC_API, logLevel: 'warn' as const,
    defaultHeaders: noEnvironmentHeaders(process.env),
  };
  if (stubFetch) return new Anthropic({ ...pinned, fetch: stubFetch, maxRetries: 0 });
  return new Anthropic(pinned);
}

// ---------------------------------------------------------------------------
// Trying a key before it is saved
// ---------------------------------------------------------------------------

// The cheapest call that proves a key both works and has credits: one output
// token from the smallest model. (Listing models is free but succeeds on an
// unfunded key.)

export const UNREACHABLE = "Couldn't reach Anthropic — try again.";

/**
 * Why a call failed, in words for the admin. Anything that isn't Anthropic's
 * answer (a bug, a broken stub) gets a plain "try again": its message may carry
 * the key, so neither the reason nor the log line includes it, only its kind.
 */
export function refusalReason(err: unknown): string {
  if (err instanceof Anthropic.APIConnectionError) return UNREACHABLE;
  if (err instanceof Anthropic.AuthenticationError) {
    return "Anthropic didn't accept this key: it's invalid or has been revoked. Check you copied all of it.";
  }
  if (err instanceof Anthropic.PermissionDeniedError) {
    return "Anthropic says this key isn't allowed to use the API. Check the key's workspace and permissions in the Anthropic Console.";
  }
  if (err instanceof Anthropic.APIError) {
    const noCredits = err instanceof Anthropic.PaymentRequiredError || err.type === 'billing_error'
      || (err instanceof Anthropic.BadRequestError && /credit balance/i.test(err.message));
    if (noCredits) return 'This key has no credits. Add credits in the Anthropic Console under Settings → Billing, then save it again.';
    return `Anthropic couldn't check the key (${err.message}). Try again.`;
  }
  console.error(`[claude] key check failed with ${err instanceof Error ? err.name : typeof err}`);
  return "Something went wrong checking the key with Anthropic. Try again.";
}

/** Tries `client` with one tiny call: null when it works, else a refusal saying why it doesn't. */
export async function tryClaude(client: ClaudeClient): Promise<Refused | null> {
  try {
    await client.messages.create({ model: HAIKU, max_tokens: 1, messages: [{ role: 'user', content: 'Hi' }] });
    return null;
  } catch (err) {
    return refuse('invalid', refusalReason(err));
  }
}

/** The KeyCheck for saveApiKey: tries the key with Anthropic before it is stored. */
export const checkApiKey: KeyCheck = (key) => tryClaude(claudeFor(key));

/** A Claude client on the stored key, or null when no key is set or it can't be read. */
export async function getClaude(store: ApiKeyStore, secret: string | undefined): Promise<ClaudeClient | null> {
  const key = await readApiKey(store, secret);
  return key ? claudeFor(key) : null;
}
