// The Anthropic API key (ADR 0008): an admin sets it on the Admin screen; it
// is encrypted with the server secret APP_SECRET before it is stored, and it
// is never sent back. It lives in its own table (`app_secrets`), outside the
// Db collections, so no state read, tab payload, export or reset carries it.
import crypto from 'node:crypto';
import type { Pool } from 'mysql2/promise';
import { ok, refuse, requireCan, type Outcome, type Refused } from './outcome.js';
import type { User } from '../shared/types.js';

// ---------------------------------------------------------------------------
// Encryption: AES-256-GCM under a key derived from APP_SECRET
// ---------------------------------------------------------------------------

const FORMAT = 'v1';

const keyFrom = (secret: string): Buffer =>
  crypto.createHash('sha256').update(`anthropic-api-key:${secret}`).digest();

/** The stored form of `plain`: `v1:<iv>:<tag>:<ciphertext>`, base64 parts. */
export function encryptApiKey(plain: string, secret: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFrom(secret), iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [FORMAT, iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join(':');
}

/** The plain key, or null when `stored` can't be read with this secret. Never throws. */
export function decryptApiKey(stored: string, secret: string): string | null {
  try {
    const [format, iv, tag, ct] = stored.split(':');
    if (format !== FORMAT || iv === undefined || tag === undefined || ct === undefined) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyFrom(secret), Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(ct, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Where the encrypted key lives
// ---------------------------------------------------------------------------

/** Holds the one encrypted key: MySQL in the app, memory in tests. */
export interface ApiKeyStore {
  read(): Promise<string | null>;
  write(stored: string): Promise<void>;
  clear(): Promise<void>;
}

export function memoryKeyStore(initial: string | null = null): ApiKeyStore {
  let stored = initial;
  return {
    read: async () => stored,
    write: async (s) => { stored = s; },
    clear: async () => { stored = null; },
  };
}

const KEY_ROW = 'anthropic_api_key';

/** The app's store: one row of `app_secrets`. */
export function mysqlKeyStore(pool: Pool): ApiKeyStore {
  return {
    read: async () => {
      const [rows] = await pool.query<any[]>('SELECT `value` FROM `app_secrets` WHERE `name` = ?', [KEY_ROW]);
      return (rows as Array<{ value: string }>)[0]?.value ?? null;
    },
    write: async (stored) => {
      await pool.query(
        'INSERT INTO `app_secrets` (`name`, `value`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)',
        [KEY_ROW, stored]
      );
    },
    clear: async () => {
      await pool.query('DELETE FROM `app_secrets` WHERE `name` = ?', [KEY_ROW]);
    },
  };
}

/** The server secret the key is encrypted with, from the environment. */
export const appSecret = (): string | undefined => process.env.APP_SECRET || undefined;

// ---------------------------------------------------------------------------
// What counts as a key
// ---------------------------------------------------------------------------

// Anthropic keys start `sk-ant-` and are one unbroken run of letters, digits,
// `-` and `_`. Only the shape is checked here; whether the key works is a
// separate check (KeyCheck).
const KEY_SHAPE = /^sk-ant-[A-Za-z0-9_-]{8,}$/;

/** Null when `key` (already trimmed) looks like an Anthropic key, else what's wrong. */
export function apiKeyProblem(key: string): string | null {
  if (!key) return 'Enter an Anthropic API key.';
  if (!KEY_SHAPE.test(key)) return "That doesn't look like an Anthropic API key. It should start with sk-ant- and have no spaces.";
  return null;
}

// ---------------------------------------------------------------------------
// The commands (ADR 0003 outcomes)
// ---------------------------------------------------------------------------

/** What the Admin screen may know about the key: never the key itself. */
export type ApiKeyStatus =
  | { state: 'none' }
  | { state: 'set'; last4: string }
  | { state: 'unreadable' }; // stored, but APP_SECRET is missing or changed

export interface ApiKeyContext {
  actor: User;
  store: ApiKeyStore;
  secret: string | undefined; // APP_SECRET
}

/** The plain key, or null when none is set or it can't be read. For the server's own use only. */
export async function readApiKey(store: ApiKeyStore, secret: string | undefined): Promise<string | null> {
  const stored = await store.read();
  if (!stored || !secret) return null;
  return decryptApiKey(stored, secret);
}

async function statusOf(store: ApiKeyStore, secret: string | undefined): Promise<ApiKeyStatus> {
  if (!(await store.read())) return { state: 'none' };
  const key = await readApiKey(store, secret);
  return key ? { state: 'set', last4: key.slice(-4) } : { state: 'unreadable' };
}

// Setting the key turns on the agent pass, which builds schedules, so the key
// is the schedule builders' to manage (today: admins).
const mayManage = (actor: User) => requireCan(actor, 'buildSchedules');

export async function apiKeyStatus({ actor, store, secret }: ApiKeyContext): Promise<Outcome<ApiKeyStatus>> {
  const no = mayManage(actor);
  if (no) return no;
  return ok(await statusOf(store, secret));
}

/**
 * Tries a well-formed key before it is stored. A guard, like requireCan: the
 * refusal to send back when the key doesn't work (its message is the reason
 * for the admin), or null when it does. The seam for testing the key with
 * Anthropic (#117); left out, any well-formed key is accepted.
 */
export type KeyCheck = (key: string) => Promise<Refused | null>;

/** Saves (or replaces) the key. Nothing is stored unless every check passes. */
export async function saveApiKey(
  { actor, store, secret }: ApiKeyContext, input: { key?: unknown }, check?: KeyCheck
): Promise<Outcome<ApiKeyStatus>> {
  const no = mayManage(actor);
  if (no) return no;
  const key = typeof input.key === 'string' ? input.key.trim() : '';
  const problem = apiKeyProblem(key);
  if (problem) return refuse('invalid', problem);
  if (!secret) return refuse('invalid', "The server has no APP_SECRET set, so it can't store a key. Ask whoever runs the server to set one.");
  const refused = check ? await check(key) : null;
  if (refused) return refused;
  await store.write(encryptApiKey(key, secret));
  return ok(await statusOf(store, secret));
}

export async function clearApiKey({ actor, store, secret }: ApiKeyContext): Promise<Outcome<ApiKeyStatus>> {
  const no = mayManage(actor);
  if (no) return no;
  await store.clear();
  return ok(await statusOf(store, secret));
}
