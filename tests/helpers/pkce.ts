import { createHash, randomBytes } from 'node:crypto';

/** What the AgentIO app makes for a passkey handoff: a random verifier and its SHA-256, both base64url. */
export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}
