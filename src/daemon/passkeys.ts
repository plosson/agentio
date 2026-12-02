import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
  WebAuthnCredential,
} from '@simplewebauthn/server';
import { CliError } from '../utils/errors';
import { requestOrigin } from './install-guide';
import { daemonLog } from './http';
import { PagerioClient } from '../plugins/pagerio/client';
import {
  loadPasskeys,
  updatePasskeys,
  type NotifyTarget,
  newSalt,
  wrapPassphrase,
  type StoredPasskey,
} from '../vault/passkey-store';

export interface RelyingParty {
  origin: string;
  rpId: string;
}

const REGISTRATION_TTL_MS = 5 * 60_000;
const AUTHENTICATION_TTL_MS = 2 * 60_000;
const RP_NAME = 'agentio';
const NO_PRF = "This passkey can't unlock the vault: its password manager does not support the PRF extension.";

let now: () => number = Date.now;

/** Tests: replace the clock (null restores it). */
export function setClock(fn: (() => number) | null): void {
  now = fn ?? Date.now;
}

interface RegistrationChallenge {
  challenge: string;
  name: string;
  userHandle: string;
  expires: number;
}

interface PendingRegistration {
  rp: RelyingParty;
  name: string;
  userHandle: string;
  credential: WebAuthnCredential;
  salt: string;
  challenge: string;
  expires: number;
}

// Challenges live in memory only and are single use.
const registrations = new Map<string, RegistrationChallenge>();
const pending = new Map<string, PendingRegistration>();
const authentications = new Map<string, { expires: number }>();

/** Above this many entries in a challenge map, the oldest is dropped on insert. */
export const MAX_CHALLENGES = 1000;

/** Adds an entry after sweeping expired ones; evicts the oldest past the cap. */
function insert<T extends { expires: number }>(map: Map<string, T>, key: string, entry: T): void {
  const t = now();
  for (const [k, v] of map) if (v.expires <= t) map.delete(k);
  map.delete(key);
  map.set(key, entry);
  while (map.size > MAX_CHALLENGES) map.delete(map.keys().next().value!);
}

/** Tests: forget every challenge and pending registration. */
export function resetCeremonies(): void {
  registrations.clear();
  pending.clear();
  authentications.clear();
}

/**
 * True for an IPv4 or IPv6 literal (bracketed or not): WebAuthn refuses one as
 * RP ID. The page has its own copy (isIpHost in ui/model.ts, which daemon code
 * cannot import); tests hold both to one table of cases.
 */
export function isIpHost(hostname: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':');
}

/** The origin and RP ID a request names. WebAuthn forbids IP addresses as RP ID; localhost is fine. */
export function relyingPartyOf(request: Request): RelyingParty {
  const origin = requestOrigin(request);
  if (!origin) throw new CliError('INVALID_PARAMS', 'Passkeys need a plain host name');
  const rpId = new URL(origin).hostname;
  if (isIpHost(rpId)) {
    throw new CliError('INVALID_PARAMS', 'Passkeys do not work on an IP address', 'Open the hub by its host name');
  }
  return { origin, rpId };
}

const authFailed = (message: string) => new CliError('AUTH_FAILED', message);

/** A fixed message for the caller; the library's own text (origins, challenges) only reaches the log. */
function verifyFailed(stage: 'registration' | 'sign-in', err?: unknown): CliError {
  daemonLog('passkeys', { stage, reason: err instanceof Error ? err.message.slice(0, 200) : 'not verified' });
  return authFailed(`Passkey ${stage} could not be verified`);
}

/** Takes an entry out of a challenge map; fails when absent or expired. */
function take<T extends { expires: number }>(map: Map<string, T>, key: string, what: string): T {
  const entry = map.get(key);
  map.delete(key);
  if (!entry || entry.expires <= now()) throw authFailed(`Passkey ${what} expired or unknown`);
  return entry;
}

function parseChallenge(response: any): string {
  try {
    const raw = Buffer.from(String(response.response.clientDataJSON), 'base64url').toString('utf-8');
    const challenge = JSON.parse(raw).challenge;
    if (typeof challenge === 'string') return challenge;
  } catch {}
  throw authFailed('Passkey response is malformed');
}

function prfFirst(response: any): Buffer {
  const first = response?.clientExtensionResults?.prf?.results?.first;
  const bytes = typeof first === 'string' ? Buffer.from(first, 'base64url') : null;
  if (!bytes || bytes.length !== 32) throw new CliError('INVALID_PARAMS', NO_PRF);
  return bytes;
}

/** Creation options for a new passkey; the challenge is bound to the session. */
export async function registrationOptions(
  rp: RelyingParty,
  sessionId: string,
  name: string,
): Promise<PublicKeyCredentialCreationOptionsJSON> {
  const file = await loadPasskeys();
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: rp.rpId,
    userName: 'owner',
    userDisplayName: 'agentio owner',
    userID: Buffer.from(file.userHandle, 'base64url'),
    attestationType: 'none',
    excludeCredentials: file.passkeys.map((p) => ({ id: p.id, transports: p.transports })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    extensions: { prf: {} } as any,
  });
  insert(registrations, sessionId, {
    challenge: options.challenge,
    name,
    userHandle: file.userHandle,
    expires: now() + REGISTRATION_TTL_MS,
  });
  return options;
}

/**
 * Verifies the creation response and holds the credential in memory. Returns
 * the get options (with the PRF salt) that finishRegistration needs answered.
 */
export async function verifyRegistration(
  rp: RelyingParty,
  sessionId: string,
  response: unknown,
): Promise<PublicKeyCredentialRequestOptionsJSON> {
  const entry = take(registrations, sessionId, 'registration');
  const res = response as RegistrationResponseJSON;
  if ((res as any)?.clientExtensionResults?.prf?.enabled === false) throw new CliError('INVALID_PARAMS', NO_PRF);
  let verified;
  try {
    verified = await verifyRegistrationResponse({
      response: res,
      expectedChallenge: entry.challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpId,
      requireUserVerification: true,
    });
  } catch (err) {
    throw verifyFailed('registration', err);
  }
  if (!verified.verified) throw verifyFailed('registration');
  const { credential } = verified.registrationInfo;
  const salt = newSalt();
  const options = await generateAuthenticationOptions({
    rpID: rp.rpId,
    allowCredentials: [{ id: credential.id, transports: credential.transports }],
    userVerification: 'required',
    extensions: { prf: { eval: { first: salt } } } as any,
  });
  insert(pending, sessionId, {
    rp,
    name: entry.name,
    userHandle: entry.userHandle,
    credential,
    salt,
    challenge: options.challenge,
    expires: now() + REGISTRATION_TTL_MS,
  });
  return options;
}

/** Verifies the PRF-bearing assertion for the pending credential, wraps the passphrase and saves the passkey. */
export async function finishRegistration(
  rp: RelyingParty,
  sessionId: string,
  response: unknown,
  passphrase: string,
): Promise<StoredPasskey> {
  const p = take(pending, sessionId, 'registration');
  // Both halves of an enrolment happen on one hub address.
  if (p.rp.origin !== rp.origin || p.rp.rpId !== rp.rpId) {
    daemonLog('passkeys', { stage: 'registration', reason: 'origin or RP ID changed' });
    throw authFailed('Passkey registration could not be verified');
  }
  const res = response as AuthenticationResponseJSON;
  let verified;
  try {
    verified = await verifyAuthenticationResponse({
      response: res,
      expectedChallenge: p.challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpId,
      credential: p.credential,
      requireUserVerification: true,
    });
  } catch (err) {
    throw verifyFailed('registration', err);
  }
  if (!verified.verified) throw verifyFailed('registration');
  const prfOutput = prfFirst(res);
  const passkey: StoredPasskey = {
    id: p.credential.id,
    name: p.name,
    publicKey: Buffer.from(p.credential.publicKey).toString('base64url'),
    counter: verified.authenticationInfo.newCounter,
    transports: p.credential.transports ?? [],
    createdAt: new Date(now()).toISOString(),
    lastUsedAt: null,
    prfSalt: p.salt,
    wrapped: wrapPassphrase(passphrase, prfOutput, Buffer.from(p.salt, 'base64url')),
  };
  await updatePasskeys((file) => {
    if (file.passkeys.length === 0) file.userHandle = p.userHandle;
    file.passkeys.push(passkey);
  });
  return passkey;
}

/** Get options naming every stored passkey, each with its PRF salt. */
export async function authenticationOptions(rp: RelyingParty): Promise<PublicKeyCredentialRequestOptionsJSON> {
  const { passkeys } = await loadPasskeys();
  if (passkeys.length === 0) throw new CliError('NOT_FOUND', 'No passkey is registered');
  const evalByCredential: Record<string, { first: string }> = {};
  for (const p of passkeys) evalByCredential[p.id] = { first: p.prfSalt };
  const options = await generateAuthenticationOptions({
    rpID: rp.rpId,
    allowCredentials: passkeys.map((p) => ({ id: p.id, transports: p.transports })),
    userVerification: 'required',
    extensions: { prf: { evalByCredential } } as any,
  });
  insert(authentications, options.challenge, { expires: now() + AUTHENTICATION_TTL_MS });
  return options;
}

/** Verifies an assertion against the stored passkey, bumps its counter and returns it with the PRF output. */
export async function verifyAuthentication(
  rp: RelyingParty,
  response: unknown,
): Promise<{ passkey: StoredPasskey; prfOutput: Uint8Array }> {
  const res = response as AuthenticationResponseJSON;
  const challenge = parseChallenge(res);
  take(authentications, challenge, 'challenge');
  const file = await loadPasskeys();
  const passkey = file.passkeys.find((p) => p.id === res.id);
  if (!passkey) throw authFailed('Passkey is not registered');
  let verified;
  try {
    verified = await verifyAuthenticationResponse({
      response: res,
      expectedChallenge: challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpId,
      credential: {
        id: passkey.id,
        publicKey: Buffer.from(passkey.publicKey, 'base64url'),
        counter: passkey.counter,
        transports: passkey.transports as any,
      },
      requireUserVerification: true,
    });
  } catch (err) {
    throw verifyFailed('sign-in', err);
  }
  if (!verified.verified) throw verifyFailed('sign-in');
  const received = verified.authenticationInfo.newCounter;
  const prfOutput = prfFirst(res);
  const updated = await updatePasskeys((fresh) => {
    const current = fresh.passkeys.find((p) => p.id === passkey.id);
    if (!current) throw authFailed('Passkey is not registered');
    if (received <= current.counter && !(received === 0 && current.counter === 0)) {
      daemonLog('passkeys', { stage: 'sign-in', reason: 'counter did not advance' });
      throw authFailed('Passkey sign-in could not be verified');
    }
    current.counter = received;
    current.lastUsedAt = new Date(now()).toISOString();
    return { ...current };
  });
  return { passkey: updated, prfOutput };
}

/** Re-wraps the passphrase for a passkey after a successful unlock (e.g. the passphrase changed). */
export async function rewrap(passkeyId: string, passphrase: string, prfOutput: Uint8Array): Promise<void> {
  await updatePasskeys((file) => {
    const passkey = file.passkeys.find((p) => p.id === passkeyId);
    if (!passkey) throw new CliError('NOT_FOUND', 'Passkey not found');
    passkey.wrapped = wrapPassphrase(passphrase, prfOutput, Buffer.from(passkey.prfSalt, 'base64url'));
  });
}

/** Sends one page through the stored copy of the owner's pager URL; the link opens the hub's admin. */
export async function pageOwner(target: NotifyTarget, title: string, message: string): Promise<void> {
  await new PagerioClient({ url: target.url }).send({ title, message, url: `${target.hubUrl}/ui` });
}
