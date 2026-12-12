// The Anthropic API key (ADR 0008): an admin sets it on the Admin screen; it
// is encrypted with the server secret APP_SECRET before it is stored, and it
// is never sent back. It lives in its own table (`app_secrets`), outside the
// Db collections, so no state read, tab payload, export or reset carries it.
import crypto from 'node:crypto';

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
