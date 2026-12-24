import { required } from '../utils/required';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { getProfileName, loadConfig, updateConfig, listProfileRefs, profileRef } from '../config/config-manager';
import { CliError } from '../utils/errors';
import type { ApiKey, ApiKeyScope, Config, ServiceName } from '../types/config';
import { decodeToken, encodeToken, type TokenParts } from './token';

/** What callers may see: everything but the hash, with every flag a plain boolean. */
export type ApiKeyView = Omit<ApiKey, 'secretHash' | 'canManageProfiles' | 'canAddProfiles' | 'requestsPerMinute'> & {
  canManageProfiles: boolean;
  /** The effective limit: a number of /v1 requests a minute, or null for unlimited. */
  requestsPerMinute: number | null;
};

/** Raw caller input; every field is validated here, so routes pass JSON through untouched. */
export interface ApiKeyInput {
  name?: unknown;
  allowedProfiles?: unknown;
  readOnly?: unknown;
  canManageProfiles?: unknown;
  /** A positive whole number, or null / 0 for unlimited. */
  requestsPerMinute?: unknown;
}

export interface IssuedKey {
  key: ApiKeyView;
  /** Shown once; only its hash is stored. */
  token: string;
}

/** A touch inside this window is not written; minute granularity is all lastUsedAt needs. */
export const TOUCH_INTERVAL_MS = 60_000;

/**
 * The one place the stored shape is normalised: a key from before the right
 * existed has no field and reads as no, and one minted by v2.4.0 carries the
 * older `canAddProfiles` spelling.
 */
function view({ secretHash: _hash, canAddProfiles, canManageProfiles = canAddProfiles ?? false, requestsPerMinute, ...rest }: ApiKey): ApiKeyView {
  return { ...rest, canManageProfiles, requestsPerMinute: effectiveRequestsPerMinute(requestsPerMinute) };
}

/** /v1 requests a minute for a key that sets nothing; keys from before the setting read as this. */
export const DEFAULT_REQUESTS_PER_MINUTE = 120;
/** The highest finite limit a key may have; anything above is a typo, and "unlimited" says it plainly. */
export const MAX_REQUESTS_PER_MINUTE = 100_000;

/** Stored value to effective limit: absent is the default, null or 0 is unlimited (null). */
export function effectiveRequestsPerMinute(stored: number | null | undefined): number | null {
  if (stored === undefined) return DEFAULT_REQUESTS_PER_MINUTE;
  return stored === null || stored === 0 ? null : stored;
}

/** Caller input to the stored value: null for unlimited, else a whole number in 1..MAX. */
export function validateRequestsPerMinute(value: unknown): number | null {
  if (value === null || value === 0) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_REQUESTS_PER_MINUTE) {
    throw new CliError(
      'INVALID_PARAMS',
      `requestsPerMinute must be a whole number from 1 to ${MAX_REQUESTS_PER_MINUTE}, or null for unlimited`,
    );
  }
  return value;
}

/** "120/min" or "unlimited", for lists and confirmations. */
export function describeRateLimit(limit: number | null): string {
  return limit === null ? 'unlimited' : `${limit}/min`;
}

function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** Random secrets need no slow hash; equality is checked in constant time. */
function secretMatches(secret: string, storedHash: string): boolean {
  return hashesMatch(hashSecret(secret), storedHash);
}

/** Two hex hashes, compared in constant time; different lengths simply differ. */
function hashesMatch(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

const newSecret = () => randomBytes(32).toString('base64url');
/** Enough to recognise a token an agent has in hand, far too little to guess it. */
const hintOf = (secret: string) => secret.slice(-4);
/** Ids are typed on the command line, so none may start with a dash and read as an option. */
export function newKeyId(): string {
  let id = randomBytes(6).toString('base64url');
  while (id.startsWith('-')) id = randomBytes(6).toString('base64url');
  return id;
}
const findKey = (config: Config, id: string) => config.apiKeys?.find((k) => k.id === id);

/**
 * What a pending login keeps of the token it would replace: the key id and
 * the secret's hash, never the secret, so a request held in memory proves
 * nothing to anyone who reads it.
 */
export interface TokenProof {
  kid: string;
  secretHash: string;
}

/** The proof a token carries, or null when it is not a token at all. */
export function tokenProof(token: unknown): TokenProof | null {
  if (typeof token !== 'string') return null;
  try {
    const { kid, secret } = decodeToken(token);
    return { kid, secretHash: hashSecret(secret) };
  } catch {
    return null;
  }
}

/** The stored key a proof still stands for: gone once revoked or rotated. */
function provenKey(config: Config, proof: TokenProof): ApiKey | undefined {
  const key = findKey(config, proof.kid);
  return key && hashesMatch(proof.secretHash, key.secretHash) ? key : undefined;
}

/** The key a proof stands for now, or null. */
export async function keyProvenBy(proof: TokenProof): Promise<ApiKeyView | null> {
  const key = provenKey(await loadConfig(), proof);
  return key ? view(key) : null;
}

/**
 * The owner, as a CLI on the daemon's own machine proves to be: it read the
 * token the daemon wrote into the config directory, which is the same trust
 * the vault pointer gets. Every profile, writable, allowed to manage profiles.
 * Minted ids are 8 characters, so this one cannot collide with a key.
 */
export const LOCAL_OWNER: ApiKeyView = Object.freeze({
  id: 'local',
  name: 'local owner',
  allowedProfiles: '*',
  readOnly: false,
  canManageProfiles: true,
  requestsPerMinute: DEFAULT_REQUESTS_PER_MINUTE,
  createdAt: new Date(0).toISOString(),
});

let localTokenHash: Buffer | null = null;

/** A new local token for this daemon run; the previous one stops working. */
export function issueLocalToken(): string {
  const token = newSecret();
  localTokenHash = Buffer.from(hashSecret(token), 'hex');
  return token;
}

/** The owner when `token` is this run's local token, compared in constant time; else null. */
export function authenticateLocalToken(token: string): ApiKeyView | null {
  if (!localTokenHash) return null;
  const candidate = Buffer.from(hashSecret(token), 'hex');
  return timingSafeEqual(candidate, localTokenHash) ? LOCAL_OWNER : null;
}
const noKey = (id: string) => new CliError('NOT_FOUND', `No key with id ${id}`, 'Run: agentio key list');

export const MAX_KEY_NAME = 64;

/** Also the name a machine introduces itself with in `agentio login`. */
export function validateName(name: unknown): string {
  if (typeof name !== 'string' || name.trim().length === 0 || name.trim().length > MAX_KEY_NAME) {
    throw new CliError('INVALID_PARAMS', `A key needs a name of 1 to ${MAX_KEY_NAME} characters`);
  }
  return name.trim();
}

/** "all profiles" or the list, plus the flags: the one-line summary the CLI prints. */
export function describeScope(key: ApiKeyView): string {
  const scope = key.allowedProfiles === '*' ? 'all profiles' : key.allowedProfiles.join(', ') || 'no profiles';
  const rate = key.requestsPerMinute === DEFAULT_REQUESTS_PER_MINUTE ? '' : `, ${describeRateLimit(key.requestsPerMinute)} requests`;
  return `${scope}${key.readOnly ? ', read-only' : ''}${key.canManageProfiles ? ', can manage profiles' : ''}${rate}`;
}

export function validateFlag(field: string, value: unknown): boolean {
  if (typeof value !== 'boolean') throw new CliError('INVALID_PARAMS', `${field} must be true or false`);
  return value;
}

/** The hub base URL that goes into the token, as the browser or --url saw it. */
export function validateHubUrl(url: unknown): string {
  let parsed: URL;
  try {
    parsed = new URL(String(url));
  } catch {
    throw new CliError('INVALID_PARAMS', 'The hub URL must be absolute, e.g. https://vault.example.com');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new CliError('INVALID_PARAMS', 'The hub URL must use http or https');
  }
  return parsed.origin;
}

/** `*` or a list of `service/name` pairs that exist in the vault. */
async function validateScope(scope: unknown): Promise<ApiKeyScope> {
  if (scope === '*') return '*';
  if (!Array.isArray(scope) || scope.length === 0 || !scope.every((s) => typeof s === 'string')) {
    throw new CliError('INVALID_PARAMS', 'allowedProfiles must be "*" or a non-empty list of service/name');
  }
  const known = new Set((await listProfileRefs()).map((r) => profileRef(r.service, r.name)));
  const unknown = (scope as string[]).filter((s) => !known.has(s));
  if (unknown.length > 0) {
    throw new CliError(
      'INVALID_PARAMS',
      `Unknown profile${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`,
      'Use service/name pairs from `agentio profile list`',
    );
  }
  return [...new Set(scope as string[])];
}

/** Find the key or throw NOT_FOUND and apply `mutate`, atomically. */
function withKey<T>(id: string, mutate: (key: ApiKey, config: Config) => T | Promise<T>): Promise<T> {
  return updateConfig((config) => {
    const key = findKey(config, id);
    if (!key) throw noKey(id);
    // Any touch is a chance to leave 2.4.0's spelling behind, so the fallback in view() can go one day.
    if (key.canAddProfiles !== undefined) {
      key.canManageProfiles ??= key.canAddProfiles;
      delete key.canAddProfiles;
    }
    return mutate(key, config);
  });
}

export async function listApiKeys(): Promise<ApiKeyView[]> {
  return ((await loadConfig()).apiKeys ?? []).map(view);
}

/**
 * A new key. With `replaces`, the key that proof still stands for is revoked
 * in the same write, so the machine never has two keys nor none; a proof
 * that no longer stands replaces nothing.
 */
export async function createApiKey(
  input: ApiKeyInput,
  hubUrl: unknown,
  replaces: TokenProof | null = null,
): Promise<IssuedKey & { replaced: ApiKeyView | null }> {
  const name = validateName(input.name);
  const readOnly = validateFlag('readOnly', input.readOnly ?? false);
  const canManageProfiles = validateFlag('canManageProfiles', input.canManageProfiles ?? false);
  const requestsPerMinute = input.requestsPerMinute === undefined ? undefined : validateRequestsPerMinute(input.requestsPerMinute);
  const url = validateHubUrl(hubUrl);
  const allowedProfiles = await validateScope(input.allowedProfiles);

  const secret = newSecret();
  const { key, replaced } = await updateConfig((config) => {
    const old = replaces ? provenKey(config, replaces) : undefined;
    const keys = (config.apiKeys ?? []).filter((k) => k !== old);
    config.apiKeys = keys;
    let id = newKeyId();
    while (id === old?.id || keys.some((k) => k.id === id)) id = newKeyId();
    const created: ApiKey = { id, name, secretHash: hashSecret(secret), hint: hintOf(secret), allowedProfiles, readOnly, canManageProfiles, createdAt: new Date().toISOString() };
    if (requestsPerMinute !== undefined) created.requestsPerMinute = requestsPerMinute;
    keys.push(created);
    return { key: created, replaced: old ? view(old) : null };
  });

  return { key: view(key), token: encodeToken({ url, kid: key.id, secret }), replaced };
}

export function updateApiKey(id: string, patch: ApiKeyInput): Promise<ApiKeyView> {
  return withKey(id, async (key) => {
    if (patch.name !== undefined) key.name = validateName(patch.name);
    if (patch.allowedProfiles !== undefined) key.allowedProfiles = await validateScope(patch.allowedProfiles);
    if (patch.readOnly !== undefined) key.readOnly = validateFlag('readOnly', patch.readOnly);
    if (patch.canManageProfiles !== undefined) key.canManageProfiles = validateFlag('canManageProfiles', patch.canManageProfiles);
    if (patch.requestsPerMinute !== undefined) key.requestsPerMinute = validateRequestsPerMinute(patch.requestsPerMinute);
    return view(key);
  });
}

/** New secret, same id and scope. The old token stops working at once. */
export function rotateApiKey(id: string, hubUrl: unknown): Promise<IssuedKey> {
  const url = validateHubUrl(hubUrl);
  return withKey(id, (key) => {
    const secret = newSecret();
    key.secretHash = hashSecret(secret);
    key.hint = hintOf(secret);
    return { key: view(key), token: encodeToken({ url, kid: key.id, secret }) };
  });
}

/** Revoking deletes the record; there is no revoked state to keep or prune. */
export function revokeApiKey(id: string): Promise<void> {
  return withKey(id, (key, config) => {
    config.apiKeys = required(config.apiKeys).filter((k) => k !== key);
  });
}

/**
 * Drop scope entries that no longer name a profile in `config`, in place.
 * Called wherever profiles disappear (a delete, a replace-mode import), so
 * re-adding a profile under the same name does not silently re-grant access.
 * `*` keys are untouched. Returns whether anything changed.
 */
export function pruneDanglingScopes(config: Config): boolean {
  const known = new Set(
    Object.entries(config.profiles).flatMap(([service, profiles]) =>
      (profiles ?? []).map((p) => profileRef(service, getProfileName(p))),
    ),
  );
  let changed = false;
  for (const key of config.apiKeys ?? []) {
    if (key.allowedProfiles === '*') continue;
    const kept = key.allowedProfiles.filter((ref) => known.has(ref));
    if (kept.length !== key.allowedProfiles.length) {
      key.allowedProfiles = kept;
      changed = true;
    }
  }
  return changed;
}

/**
 * Put a profile on a key's allow-list, in place, so the key that just added
 * it can use it. A `*` key already sees everything. Unknown key: nothing.
 */
export function grantProfileToKey(config: Config, keyId: string, service: ServiceName, profile: string): void {
  const key = findKey(config, keyId);
  if (!key || key.allowedProfiles === '*') return;
  const ref = profileRef(service, profile);
  if (!key.allowedProfiles.includes(ref)) key.allowedProfiles.push(ref);
}

/**
 * The stored key as a write path sees it, or null when it is gone. A view
 * authenticated at the start of a request can be stale by the time the write
 * runs: the owner may have revoked or rescoped it, and a rename earlier in the
 * same request moves its own allow-list. Scope checks inside `updateVault` use
 * this instead.
 */
export function keyInConfig(config: Config, keyId: string): ApiKeyView | null {
  if (keyId === LOCAL_OWNER.id) return LOCAL_OWNER;
  const key = findKey(config, keyId);
  return key ? view(key) : null;
}

/** Follow a profile rename through every list scope, in place, so no key loses access to it. */
export function renameProfileInScopes(config: Config, service: ServiceName, from: string, to: string): void {
  const before = profileRef(service, from);
  const after = profileRef(service, to);
  for (const key of config.apiKeys ?? []) {
    if (key.allowedProfiles === '*') continue;
    key.allowedProfiles = [...new Set(key.allowedProfiles.map((ref) => (ref === before ? after : ref)))];
  }
}

/** The key a token proves possession of, or null. Malformed tokens are null too. */
export async function authenticateToken(token: string): Promise<ApiKeyView | null> {
  let parts: TokenParts;
  try {
    parts = decodeToken(token);
  } catch {
    return null;
  }
  const key = findKey(await loadConfig(), parts.kid);
  if (!key || !secretMatches(parts.secret, key.secretHash)) return null;
  return view(key);
}

/** Whether a key's allow-list covers a profile. */
export function keyAllows(key: ApiKeyView, service: string, profile: string): boolean {
  return key.allowedProfiles === '*' || key.allowedProfiles.includes(profileRef(service, profile));
}

/** A profile is read-only for a key when either the profile or the key says so. */
export function effectiveReadOnly(key: ApiKeyView, profileReadOnly: boolean | undefined): boolean {
  return key.readOnly || !!profileReadOnly;
}

const touchDue = (key: { lastUsedAt?: string }, at: Date) =>
  !key.lastUsedAt || at.getTime() - Date.parse(key.lastUsedAt) >= TOUCH_INTERVAL_MS;

/**
 * Record use. `key` is the view the caller already authenticated, so the
 * common case (touched within the interval) costs no vault access at all;
 * the check is repeated under the lock so concurrent first touches write once.
 */
export async function touchApiKey(key: ApiKeyView, at = new Date()): Promise<void> {
  if (key.id === LOCAL_OWNER.id || !touchDue(key, at)) return;
  await updateConfig((config) => {
    const stored = findKey(config, key.id);
    if (stored && touchDue(stored, at)) stored.lastUsedAt = at.toISOString();
  });
}
