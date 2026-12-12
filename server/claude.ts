// The shared Claude client (#117, ADR 0008). Preference-note screening (#113)
// and the agent pass (#114) get their client here and nowhere else: one when
// a working key is stored, nothing when none is (or it can't be read), so with
// no key the app behaves exactly as before.
import Anthropic from '@anthropic-ai/sdk';
import { readApiKey, type ApiKeyStore } from './anthropicKey.js';

export type ClaudeClient = Anthropic;

/** A Claude client for `apiKey`. */
export function claudeFor(apiKey: string): ClaudeClient {
  return new Anthropic({ apiKey });
}

/** A Claude client on the stored key, or null when no key is set or it can't be read. */
export async function getClaude(store: ApiKeyStore, secret: string | undefined): Promise<ClaudeClient | null> {
  const key = await readApiKey(store, secret);
  return key ? claudeFor(key) : null;
}
