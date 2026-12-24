import { required } from '../utils/required';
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
  VerifiedAuthenticationResponse,
  VerifiedRegistrationResponse,
  WebAuthnCredential,
} from '@simplewebauthn/server';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { CliError } from '../utils/errors';
import { requestOrigin } from './install-guide';
import { daemonLog, logReason } from './http';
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
const HANDOFF_TTL_MS = 60_000;
const RP_NAME = 'agentio';
const NO_PRF = "This passkey can't unlock the vault: its password manager does not support the PRF extension.";
const BAD_HANDOFF = 'This sign-in code is not valid';

/** 32 bytes as unpadded base64url, and nothing else (Buffer alone would also take '+', '/', '=' and junk). */
const BASE64URL_32 = /^[A-Za-z0-9_-]{43}$/;

let now: () => number = Date.now;

/** Tests: replace the clock (null restores it). */
export function setClock(fn: (() => number) | null): void {
  now = fn ?? Date.now;
}

/** What an enrolment knows before the passkey is saved; the salt is the passkey's PRF salt from the start. */
interface Enrolment {
  name: string;
  userHandle: string;
  salt: string;
}

interface RegistrationChallenge extends Enrolment {
  challenge: string;
  expires: number;
}

interface PendingRegistration extends Enrolment {
  rp: RelyingParty;
  credential: WebAuthnCredential;
  challenge: string;
  expires: number;
}

/** After the create prompt: the passkey is saved, or the get options for a second prompt that yields the PRF output. */
export type RegistrationStep = { passkey: StoredPasskey } | { options: PublicKeyCredentialRequestOptionsJSON };

// Challenges live in memory only and are single use.
const registrations = new Map<string, RegistrationChallenge>();
const pending = new Map<string, PendingRegistration>();
const authentications = new Map<string, { expires: number }>();
// A code the AgentIO app redeems for a session, keyed by the code, bound to the app's PKCE challenge.
const handoffs = new Map<string, { challenge: string; expires: number }>();

/** Above this many entries in a challenge map, the oldest is dropped on insert. */
export const MAX_CHALLENGES = 1000;

/** Adds an entry after sweeping expired ones; evicts the oldest past the cap. */
function insert<T extends { expires: number }>(map: Map<string, T>, key: string, entry: T): void {
  const t = now();
  for (const [k, v] of map) if (v.expires <= t) map.delete(k);
  map.delete(key);
  map.set(key, entry);
  while (map.size > MAX_CHALLENGES) map.delete(required(map.keys().next().value));
}

/** Tests: forget every challenge and pending registration. */
export function resetCeremonies(): void {
  registrations.clear();
  pending.clear();
  authentications.clear();
  handoffs.clear();
}

/** Tests: how many entries each challenge map holds, to prove what a step left behind. */
export function ceremonyCounts(): { registrations: number; pending: number; authentications: number; handoffs: number } {
  return {
    registrations: registrations.size,
    pending: pending.size,
    authentications: authentications.size,
    handoffs: handoffs.size,
  };
}

/**
 * True for an IPv4 or IPv6 literal (bracketed or not): WebAuthn refuses one as
 * RP ID. The admin page gets this function's source (ui/assets.ts), so it
 * must reference nothing outside itself.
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
  daemonLog('passkeys', { stage, reason: logReason(err, 'not verified') });
  return authFailed(`Passkey ${stage} could not be verified`);
}

/** Takes an entry out of a challenge map; fails with `message` when absent or expired. */
function take<T extends { expires: number }>(map: Map<string, T>, key: string, message: string): T {
  const entry = map.get(key);
  map.delete(key);
  if (!entry || entry.expires <= now()) throw authFailed(message);
  return entry;
}

type CeremonyResponse = RegistrationResponseJSON | AuthenticationResponseJSON;

function parseChallenge(response: CeremonyResponse): string {
  try {
    const raw = Buffer.from(String(response.response.clientDataJSON), 'base64url').toString('utf-8');
    const challenge = JSON.parse(raw).challenge;
    if (typeof challenge === 'string') return challenge;
  } catch {}
  throw authFailed('Passkey response is malformed');
}

/** The 32-byte PRF output, from unpadded base64url only (Buffer alone would also take '+', '/', '=' and junk). */
function prfFirst(response: CeremonyResponse): Buffer {
  const first = response?.clientExtensionResults?.prf?.results?.first;
  if (typeof first !== 'string' || !BASE64URL_32.test(first)) throw new CliError('INVALID_PARAMS', NO_PRF);
  const bytes = Buffer.from(first, 'base64url');
  if (bytes.length !== 32) throw new CliError('INVALID_PARAMS', NO_PRF);
  return bytes;
}

/**
 * The PRF output a create response carries, or null when it carries none: no `results`, or a plain
 * object without `first`. Anything else (null, an array, a string, a bad `first`) must pass prfFirst.
 */
function prfAtCreate(response: CeremonyResponse): Buffer | null {
  const results = response?.clientExtensionResults?.prf?.results;
  const plainObject = typeof results === 'object' && results !== null && !Array.isArray(results);
  if (results === undefined || (plainObject && results.first === undefined)) return null;
  return prfFirst(response);
}

/** Wraps the passphrase with the passkey's PRF output and saves it; the first passkey fixes the user handle. */
async function savePasskey(
  enrolment: Enrolment,
  credential: WebAuthnCredential,
  counter: number,
  prfOutput: Uint8Array,
  passphrase: string,
): Promise<StoredPasskey> {
  const passkey: StoredPasskey = {
    id: credential.id,
    name: enrolment.name,
    publicKey: Buffer.from(credential.publicKey).toString('base64url'),
    counter,
    transports: credential.transports ?? [],
    createdAt: new Date(now()).toISOString(),
    lastUsedAt: null,
    prfSalt: enrolment.salt,
    wrapped: wrapPassphrase(passphrase, prfOutput, Buffer.from(enrolment.salt, 'base64url')),
  };
  await updatePasskeys((file) => {
    if (file.passkeys.length === 0) file.userHandle = enrolment.userHandle;
    file.passkeys.push(passkey);
  });
  return passkey;
}

/**
 * Creation options for a new passkey; the challenge is bound to the session. They already ask
 * for the PRF output over the passkey's salt, which some authenticators return at creation.
 */
export async function registrationOptions(
  rp: RelyingParty,
  sessionId: string,
  name: string,
): Promise<PublicKeyCredentialCreationOptionsJSON> {
  const file = await loadPasskeys();
  const salt = newSalt();
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: rp.rpId,
    userName: 'owner',
    userDisplayName: 'agentio owner',
    userID: Buffer.from(file.userHandle, 'base64url'),
    attestationType: 'none',
    excludeCredentials: file.passkeys.map((p) => ({ id: p.id, transports: p.transports })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    extensions: { prf: { eval: { first: salt } } } as unknown as AuthenticationExtensionsClientInputs,
  });
  insert(registrations, sessionId, {
    challenge: options.challenge,
    name,
    userHandle: file.userHandle,
    salt,
    expires: now() + REGISTRATION_TTL_MS,
  });
  return options;
}

/**
 * Verifies the creation response. When it carries the PRF output, the passkey is saved now
 * (one prompt). Otherwise the credential is held in memory and the reply is the get options,
 * over the same salt, that finishRegistration needs answered.
 */
export async function verifyRegistration(
  rp: RelyingParty,
  sessionId: string,
  response: unknown,
  passphrase: string,
): Promise<RegistrationStep> {
  const entry = take(registrations, sessionId, 'Passkey registration expired or unknown');
  const res = response as RegistrationResponseJSON;
  if (res?.clientExtensionResults?.prf?.enabled === false) throw new CliError('INVALID_PARAMS', NO_PRF);
  let verified: VerifiedRegistrationResponse;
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
  const enrolment: Enrolment = { name: entry.name, userHandle: entry.userHandle, salt: entry.salt };
  const prfOutput = prfAtCreate(res);
  if (prfOutput) return { passkey: await savePasskey(enrolment, credential, credential.counter, prfOutput, passphrase) };
  const options = await generateAuthenticationOptions({
    rpID: rp.rpId,
    allowCredentials: [{ id: credential.id, transports: credential.transports }],
    userVerification: 'required',
    extensions: { prf: { eval: { first: entry.salt } } } as unknown as AuthenticationExtensionsClientInputs,
  });
  insert(pending, sessionId, {
    ...enrolment,
    rp,
    credential,
    challenge: options.challenge,
    expires: now() + REGISTRATION_TTL_MS,
  });
  return { options };
}

/** Verifies the PRF-bearing assertion for the pending credential, wraps the passphrase and saves the passkey. */
export async function finishRegistration(
  rp: RelyingParty,
  sessionId: string,
  response: unknown,
  passphrase: string,
): Promise<StoredPasskey> {
  const p = take(pending, sessionId, 'Passkey registration expired or unknown');
  // Both halves of an enrolment happen on one hub address.
  if (p.rp.origin !== rp.origin || p.rp.rpId !== rp.rpId) {
    daemonLog('passkeys', { stage: 'registration', reason: 'origin or RP ID changed' });
    throw authFailed('Passkey registration could not be verified');
  }
  const res = response as AuthenticationResponseJSON;
  let verified: VerifiedAuthenticationResponse;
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
  return savePasskey(p, p.credential, verified.authenticationInfo.newCounter, prfFirst(res), passphrase);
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
    extensions: { prf: { evalByCredential } } as unknown as AuthenticationExtensionsClientInputs,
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
  take(authentications, challenge, 'Passkey challenge expired or unknown');
  const file = await loadPasskeys();
  const passkey = file.passkeys.find((p) => p.id === res.id);
  if (!passkey) throw authFailed('Passkey is not registered');
  let verified: VerifiedAuthenticationResponse;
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
        transports: passkey.transports as WebAuthnCredential['transports'],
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

/**
 * The AgentIO app's PKCE challenge (the SHA-256 of its verifier, base64url), or INVALID_PARAMS. The unlock
 * route checks it before verifying the assertion, so a malformed one never spends the owner's challenge.
 */
export function handoffChallenge(challenge: unknown): string {
  if (typeof challenge !== 'string' || !BASE64URL_32.test(challenge)) {
    throw new CliError('INVALID_PARAMS', 'handoff.challenge must be 43 characters of base64url');
  }
  return challenge;
}

/** A one-time code for the AgentIO app, after a verified passkey sign-in; only the challenge's verifier redeems it. */
export function mintHandoff(challenge: string): string {
  const code = randomBytes(32).toString('base64url');
  insert(handoffs, code, { challenge: handoffChallenge(challenge), expires: now() + HANDOFF_TTL_MS });
  return code;
}

/** Spends the code, whatever the outcome (a bad verifier too), and passes only when the verifier hashes to its challenge. */
export function redeemHandoff(code: unknown, verifier: unknown): void {
  if (typeof code !== 'string') throw new CliError('INVALID_PARAMS', 'code and verifier are required');
  const { challenge } = take(handoffs, code, BAD_HANDOFF);
  if (typeof verifier !== 'string') throw new CliError('INVALID_PARAMS', 'code and verifier are required');
  const hashed = createHash('sha256').update(verifier).digest();
  if (!timingSafeEqual(hashed, Buffer.from(challenge, 'base64url'))) throw authFailed(BAD_HANDOFF);
}

/** Sends one page through the stored copy of the owner's pager URL; the link opens the hub's admin. */
export async function pageOwner(target: NotifyTarget, title: string, message: string): Promise<void> {
  await new PagerioClient({ url: target.url }).send({ title, message, url: `${target.hubUrl}/ui` });
}
