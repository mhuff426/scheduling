// Smoke test: tsx server/sessions.test.ts
// The no-cookie admin bypass (e2e only): a request with no sid cookie acts as
// the first admin under the test hooks, and never otherwise, production
// included. No DB: the pool answers the one query the bypass makes.
import assert from 'assert';
import type { Pool } from 'mysql2/promise';
import type { Request, Response } from 'express';
import { attachSession, sessionUserId } from './sessions.js';

const pool = { query: async () => [[{ id: 'u-admin' }]] } as unknown as Pool;

async function userWithNoCookie(env: Record<string, string | undefined>): Promise<string | null> {
  const saved = { E2E_TESTING: process.env.E2E_TESTING, NODE_ENV: process.env.NODE_ENV };
  Object.assign(process.env, env);
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k];
  try {
    const req = { headers: {} } as Request;
    await attachSession(pool)(req, {} as Response, () => {});
    return sessionUserId(req);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

// ---- under the test hooks, no cookie is the first admin ----
assert.strictEqual(await userWithNoCookie({ E2E_TESTING: '1', NODE_ENV: undefined }), 'u-admin');

// ---- otherwise anonymous: hooks off, or production whatever E2E_TESTING says ----
assert.strictEqual(await userWithNoCookie({ E2E_TESTING: undefined, NODE_ENV: undefined }), null);
assert.strictEqual(await userWithNoCookie({ E2E_TESTING: '1', NODE_ENV: 'production' }), null, 'never in production');

console.log('All sessions tests passed.');
