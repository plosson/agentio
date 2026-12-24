import { required } from '../utils/required';
import { cannotManageProfilesError, CliError, profileNotFoundError } from '../utils/errors';
import { isVaultUnlocked } from '../vault/vault';
import { createHash } from 'node:crypto';
import { getProfileName, isProfileReadOnly, listProfileRefs, loadConfig, resolveProfile, updateConfig, type ProfileRef } from '../config/config-manager';
import { getAllCredentials, getCredentials, hasStored } from '../auth/token-store';
import { HUB_REFRESH_BUFFER_MS, getFreshCredentials, redactForRemote } from '../auth/refresh';
import { authenticateLocalToken, authenticateToken, DEFAULT_REQUESTS_PER_MINUTE, effectiveReadOnly, keyAllows, touchApiKey, validateFlag, type ApiKeyView } from '../auth/api-keys';
import { deleteProfileForKey, renameProfileForKey, saveProfileForKey, writeFailure, type WriteOutcome } from '../config/profile-store';
import { NO_STORED_CREDENTIALS, type RemoteAddBody, type RemoteRenameBody, type RemoteServiceDefinition, type RemoteServiceSummary } from '../auth/remote';
import type { ServiceName } from '../types/config';
import type { McpServerEntry } from '../plugins/mcp/types';
import { RateLimiter } from './rate-limit';
import { daemonLog, errorResponse, fileResponse, isServiceId, json, profilePath, readJson } from './http';
import { recordUsage } from '../usage/store';
import { USAGE_HEADERS } from '../usage/event';
import { pollDeviceAuth, startDeviceAuth } from './device-auth';
import { findServicePlugin, findSessionPlugin, storedPluginRefusal } from '../plugins/registry';
import { parseMcpDefinition } from '../plugins/mcp/definition';
import { createMcpPlugin } from '../plugins/mcp/plugin';
import { SessionFile } from '../plugins/types';
import {
  cancelPairing,
  pairingStatus,
  requireSession,
  sessionProfileRemoved,
  sessionProfileRenamed,
  sessionStatus,
  startPairing,
} from './sessions';

/**
 * The credential API remote agents call with `Authorization: Bearer agio1.…`.
 * The hub is a transparent vault: a profile's credentials come back in the
 * shape the local code expects, refreshed first when stale, minus the fields
 * that would let the agent refresh on its own.
 */

/** Five bad tokens a minute per address; a valid token is never limited by address. */
export const v1AuthLimiter = new RateLimiter(5, 60_000);

/**
 * Requests a minute per key, by default. An agent touches a handful of
 * profiles per command, so this is far above any honest single-agent use and
 * only stops a leaked token from hammering the hub. A key shared by many
 * agents can be given its own limit, or none (`requestsPerMinute` on the key,
 * read on every request, so a change applies at once). Upstream token
 * endpoints are protected separately, by the refresh buffer and the
 * per-profile mutex.
 */
export const V1_REQUESTS_PER_MINUTE = DEFAULT_REQUESTS_PER_MINUTE;
export const v1KeyLimiter = new RateLimiter(
  V1_REQUESTS_PER_MINUTE,
  60_000,
  (limit) => `More than ${limit} requests a minute for this key, try again in a minute`,
);

/**
 * Login requests and polls per address. A polite client polls every 3 s
 * (20 a minute); this leaves room for a retry without letting one address
 * spin the store.
 */
export const deviceLimiter = new RateLimiter(40, 60_000, 'Too many login requests from this address, slow down');

/** `agentio login` starts here: no token yet, so no bearer check, and the vault may still be locked. */
async function handleDeviceStart(request: Request, ip: string): Promise<Response> {
  const body = await readJson<{ name?: unknown; scopes?: unknown; replaces?: unknown; nameIsDefault?: unknown }>(request);
  return json(startDeviceAuth(body.name, Date.now(), body, ip), 201);
}

async function handleDevicePoll(request: Request): Promise<Response> {
  const { deviceCode } = await readJson<{ deviceCode?: unknown }>(request);
  return json(pollDeviceAuth(deviceCode));
}

async function authenticate(request: Request, ip: string): Promise<ApiKeyView> {
  const header = request.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  const key = token ? (authenticateLocalToken(token) ?? await authenticateToken(token)) : null;
  if (!key) {
    v1AuthLimiter.check(ip);
    throw new CliError('AUTH_FAILED', 'Invalid or missing token', 'Set AGENTIO_TOKEN to a token from the hub');
  }
  return key;
}

/** The profile must exist and be on the key's allow-list; returns its effective read-only flag. */
async function allowedProfile(key: ApiKeyView, service: ServiceName, name: string): Promise<boolean> {
  const resolved = await resolveProfile(service, name);
  if (resolved.profile === null) throw profileNotFoundError(service, name);
  if (!keyAllows(key, service, name)) {
    throw new CliError('PERMISSION_DENIED', `This token is not allowed to use ${service}/${name}`);
  }
  return effectiveReadOnly(key, resolved.readOnly);
}

function audit(key: ApiKeyView, action: string, service: string, name: string, outcome: string, refreshed?: boolean): void {
  daemonLog('v1', { action, key: `${key.id} (${key.name})`, profile: `${service}/${name}`, outcome, refreshed });
}

/** A remote agent's credential request, for the usage store: the key from the token, the rest as the client says. */
function recordRemoteUse(request: Request, key: ApiKeyView, service: string, name: string, outcome: string, refreshed: boolean | null): Promise<void> {
  return recordUsage({
    service,
    profile: name,
    command: request.headers.get(USAGE_HEADERS.command),
    host: request.headers.get(USAGE_HEADERS.host),
    version: request.headers.get(USAGE_HEADERS.version),
    keyId: key.id,
    keyName: key.name,
    outcome,
    refreshed,
  });
}

/** Run `work` and write its outcome to the audit log, the error code when it is a CliError. */
async function audited<T>(
  key: ApiKeyView, action: string, service: string, name: string,
  work: () => Promise<T>, refreshedOf?: (result: T) => boolean,
): Promise<T> {
  try {
    const result = await work();
    audit(key, action, service, name, 'ok', refreshedOf?.(result));
    return result;
  } catch (err) {
    if (err instanceof CliError) audit(key, action, service, name, err.code.toLowerCase());
    throw err;
  }
}

/** Credentials the way the hub hands them out: refreshed with the wider buffer. */
const hubCredentials = (service: ServiceName, name: string) =>
  getFreshCredentials<Record<string, unknown>>(service, name, { bufferMs: HUB_REFRESH_BUFFER_MS });

const definitionHash = (entry: McpServerEntry) => createHash('sha256').update(JSON.stringify(entry)).digest('hex');

/** The stored definitions a key may read: those of services where it reaches at least one profile. */
async function visibleDefinitions(allowed: ProfileRef[]): Promise<Map<string, RemoteServiceDefinition>> {
  const reached = new Set(allowed.map((r) => r.service));
  const visible = new Map<string, RemoteServiceDefinition>();
  for (const [id, entry] of Object.entries((await loadConfig()).mcp ?? {})) {
    if (reached.has(id)) visible.set(id, { kind: 'mcp', hash: definitionHash(entry), definition: entry });
  }
  return visible;
}

const allowedRefs = async (key: ApiKeyView) => (await listProfileRefs()).filter((r) => keyAllows(key, r.service, r.name));

async function handleList(key: ApiKeyView): Promise<Response> {
  const stored = await getAllCredentials();
  const allowed = await allowedRefs(key);
  const services: RemoteServiceSummary[] = [...(await visibleDefinitions(allowed))]
    .map(([id, { kind, hash }]) => ({ id, kind, hash }));
  const profiles = allowed
    .map((r) => ({
      service: r.service,
      name: r.name,
      readOnly: effectiveReadOnly(key, r.readOnly),
      hasCredentials: hasStored(stored, r.service, r.name),
      ...(r.description ? { description: r.description } : {}),
    }));
  // The key's own managing right rides along so a client can refuse a profile write before any OAuth dance.
  return json({ profiles, services, canManageProfiles: key.canManageProfiles });
}

/**
 * A remote `mcp add`, or a refresh: the machine connected to the server
 * itself and hands over what it found. Changing a server the key reaches
 * needs the hash it read, so two machines never overwrite each other's
 * change unseen; a name no profile uses yet is free to take.
 */
async function handleDefine(request: Request, key: ApiKeyView, id: string): Promise<Response> {
  requireManage(key);
  const body = await readJson<Partial<Record<'kind' | 'definition' | 'ifHash', unknown>>>(request);
  if (body.kind !== 'mcp') throw new CliError('INVALID_PARAMS', 'kind must be "mcp"');
  if (body.ifHash !== undefined && body.ifHash !== null && typeof body.ifHash !== 'string') throw new CliError('INVALID_PARAMS', 'ifHash must be a string');
  const ifHash = (body.ifHash as string | null | undefined) ?? null;
  const definition = parseMcpDefinition(body.definition);
  let refusal: string | null;
  try {
    refusal = storedPluginRefusal(createMcpPlugin(id, definition));
  } catch (err) {
    refusal = err instanceof Error ? err.message : String(err);
  }
  if (refusal) throw new CliError('INVALID_PARAMS', refusal);
  const { hash, created } = await audited(key, 'define', id, '-', () => updateConfig((config) => {
    const current = config.mcp?.[id];
    const profiles = (config.profiles[id] ?? []).map(getProfileName);
    // A definition no profile uses is no one's: it can be taken as if it were free.
    const inUse = current !== undefined && profiles.length > 0;
    if (inUse && !profiles.some((name) => keyAllows(key, id, name))) {
      throw new CliError('INVALID_PARAMS', `"${id}" is already taken on the hub`, 'Pick another name');
    }
    if (inUse ? ifHash !== definitionHash(current) : ifHash !== null) {
      throw new CliError('INVALID_PARAMS', `${id} changed on the hub since it was read`, 'Run the command again');
    }
    config.mcp ??= {};
    config.mcp[id] = definition;
    return { hash: definitionHash(definition), created: !inUse };
  }));
  return json({ id, kind: 'mcp', hash }, created ? 201 : 200);
}

/** A remote `mcp remove`: only once no profile is left, as on the hub itself. */
async function handleUndefine(key: ApiKeyView, id: string): Promise<Response> {
  requireManage(key);
  await audited(key, 'undefine', id, '-', () => updateConfig((config) => {
    const profiles = (config.profiles[id] ?? []).map(getProfileName);
    if (!config.mcp?.[id] || (profiles.length > 0 && !profiles.some((name) => keyAllows(key, id, name)))) {
      throw new CliError('NOT_FOUND', `No service definition "${id}"`);
    }
    if (profiles.length > 0) throw new CliError('INVALID_PARAMS', `${id} still has profiles`, `Remove them first: agentio ${id} profile remove --profile <name>`);
    delete config.mcp[id];
  }));
  return new Response(null, { status: 204 });
}

/** One stored definition; a service the key cannot see is answered exactly like one that does not exist. */
async function handleServiceDefinition(key: ApiKeyView, id: string): Promise<Response> {
  const found = (await visibleDefinitions(await allowedRefs(key))).get(id);
  if (!found) throw new CliError('NOT_FOUND', `No service definition "${id}"`);
  return json(found);
}

/** Distinct from a bad token on the wire: 404 NOT_FOUND, not 401. */
async function requireStoredCredentials(service: ServiceName, name: string): Promise<void> {
  if (!(await getCredentials(service, name))) {
    throw new CliError('NOT_FOUND', `${NO_STORED_CREDENTIALS} for ${service}/${name}`, 'Add them on the hub host');
  }
}

async function handleStatus(key: ApiKeyView, service: ServiceName, name: string): Promise<Response> {
  const readOnly = await allowedProfile(key, service, name);
  if (!(await getCredentials(service, name))) return json({ status: 'no_creds', readOnly });
  try {
    await hubCredentials(service, name);
    return json({ status: 'ok', readOnly });
  } catch (err) {
    if (err instanceof CliError && err.code === 'TOKEN_EXPIRED') return json({ status: 'needs_reauth', readOnly });
    throw err;
  }
}

/**
 * A session's state never leaves the daemon: a copy of it would open a second
 * connection for the same account, and would stop matching the daemon's copy
 * as soon as the session wrote to it. NOT_FOUND, so a client reads it as
 * "nothing to hand out" rather than as a broken hub.
 */
function refuseSessionCredentials(service: ServiceName): void {
  if (findSessionPlugin(service)) {
    throw new CliError('NOT_FOUND', `${service} credentials never leave the daemon`, `Use agentio ${service} commands, which run through the daemon`);
  }
}

/** `refresh: false` hands out the stored credentials as they are, for a re-sign-in that replaces them. */
async function handleCredentials(request: Request, key: ApiKeyView, service: ServiceName, name: string, refresh: boolean): Promise<Response> {
  try {
    const readOnly = await allowedProfile(key, service, name);
    refuseSessionCredentials(service);
    await requireStoredCredentials(service, name);
    if (!findServicePlugin(service)?.profile) {
      throw new CliError(
        'NOT_FOUND',
        `Plugin "${service}" is not installed on this hub`,
        'Update the hub to an agentio version that includes this plugin',
      );
    }
    const read = refresh
      ? () => hubCredentials(service, name)
      : async () => ({ credentials: required(await getCredentials<Record<string, unknown>>(service, name), 'profile credentials'), refreshed: false });
    const { credentials, refreshed } = await audited(key, 'credentials', service, name, read, (r) => r.refreshed);
    await recordRemoteUse(request, key, service, name, 'ok', refreshed);
    return json({ service, name, readOnly, refreshed, credentials: redactForRemote(service, credentials) });
  } catch (err) {
    await recordRemoteUse(request, key, service, name, err instanceof CliError ? err.code.toLowerCase() : 'error', null);
    throw err;
  }
}

/** Every profile write asks the same first question. */
function requireManage(key: ApiKeyView): void {
  if (!key.canManageProfiles) throw cannotManageProfilesError();
}

/** Run a keyed write and turn anything but success into the shared error, inside the audited span. */
async function applyWrite(
  key: ApiKeyView, action: string, service: ServiceName, name: string,
  write: () => Promise<WriteOutcome>, to?: string,
): Promise<void> {
  await audited(key, action, service, name, async () => {
    const failure = writeFailure(await write(), service, name, to);
    if (failure) throw failure;
  });
}

/**
 * A remote `profile add`: the agent did the OAuth or token dance on its own
 * machine and hands the result over. The hub does not re-validate the
 * credentials against the service, exactly as the local flow does not. A name
 * the key already reaches is replaced; one it cannot reach is refused.
 */
async function handleSave(request: Request, key: ApiKeyView, service: ServiceName, name: string): Promise<Response> {
  requireManage(key);
  if (findSessionPlugin(service)) {
    throw new CliError('INVALID_PARAMS', `${service} profiles are added by pairing`, `Run: agentio ${service} profile add --profile ${name}`);
  }
  // The client's body type with every field unvalidated: the shapes stay in step, and each known field is checked below.
  const body = await readJson<Partial<Record<keyof RemoteAddBody, unknown>>>(request);
  // Undefined means "not stated", which a replace answers by keeping the owner's flag.
  const stated = body.readOnly === undefined ? undefined : validateFlag('readOnly', body.readOnly);
  // A re-sign-in replaces; a profile deleted meanwhile is refused rather than created again.
  const replaceOnly = body.replaceOnly === undefined ? false : validateFlag('replaceOnly', body.replaceOnly);
  const { credentials } = body;
  if (typeof credentials !== 'object' || credentials === null || Array.isArray(credentials) || Object.keys(credentials).length === 0) {
    throw new CliError('INVALID_PARAMS', 'credentials must be a non-empty object');
  }
  await applyWrite(key, 'save', service, name, () => saveProfileForKey(key.id, service, name, credentials, { readOnly: stated, replaceOnly }));
  // Report what the profile ends up with, which for a replace may be the flag already stored.
  return json({ service, name, readOnly: await isProfileReadOnly(service, name) }, 201);
}

/** A remote `profile rename`. The credentials and every key's scope follow the new name. */
async function handleRename(request: Request, key: ApiKeyView, service: ServiceName, name: string): Promise<Response> {
  requireManage(key);
  const { name: to } = await readJson<Partial<Record<keyof RemoteRenameBody, unknown>>>(request);
  if (typeof to !== 'string') throw new CliError('INVALID_PARAMS', 'name must be a string');
  await applyWrite(key, 'rename', service, name, () => renameProfileForKey(key.id, service, name, to), to);
  await sessionProfileRenamed(service, name, to);
  return json({ service, name: to });
}

/** A remote `profile remove`. */
async function handleDelete(key: ApiKeyView, service: ServiceName, name: string): Promise<Response> {
  requireManage(key);
  await applyWrite(key, 'delete', service, name, () => deleteProfileForKey(key.id, service, name));
  await sessionProfileRemoved(service, name);
  return new Response(null, { status: 204 });
}

/** The session capability of a profile's plugin, or NOT_FOUND. */
function requireSessionPlugin(service: ServiceName) {
  const plugin = findSessionPlugin(service);
  if (!plugin) throw new CliError('NOT_FOUND', `${service} has no session`);
  return plugin;
}

async function handleSessionStatus(key: ApiKeyView, service: ServiceName, name: string): Promise<Response> {
  requireSessionPlugin(service);
  const readOnly = await allowedProfile(key, service, name);
  return json({ ...sessionStatus(service, name), readOnly });
}

/**
 * Pairing adds a profile or replaces an existing one's account, so it needs
 * the managing right, and an existing profile must be one the key reaches.
 * The QR code or pairing code is the key's alone to read.
 */
async function requirePairingRight(key: ApiKeyView, service: ServiceName, name: string): Promise<void> {
  requireSessionPlugin(service);
  requireManage(key);
  const resolved = await resolveProfile(service, name);
  if (resolved.profile !== null && !keyAllows(key, service, name)) {
    throw new CliError('PERMISSION_DENIED', `This token is not allowed to use ${service}/${name}`);
  }
}

/** E.164, the only form WhatsApp takes a pairing number in: digits, no leading zero. */
function phoneDigits(phone: unknown): string | undefined {
  if (phone === undefined) return undefined;
  const digits = typeof phone === 'string' ? phone.replace(/[\s()-]/g, '').replace(/^\+/, '') : '';
  if (!/^[1-9]\d{6,14}$/.test(digits)) {
    throw new CliError('INVALID_PARAMS', 'phone must be a number in international format', 'For example: +33612345678');
  }
  return digits;
}

async function handlePairStart(request: Request, key: ApiKeyView, service: ServiceName, name: string): Promise<Response> {
  await requirePairingRight(key, service, name);
  const body = await readJson<{ phone?: unknown; readOnly?: unknown }>(request);
  const phone = phoneDigits(body.phone);
  const readOnly = body.readOnly === undefined ? undefined : validateFlag('readOnly', body.readOnly);
  await audited(key, 'pair', service, name, () => startPairing(service, name, { keyId: key.id, phone, readOnly }));
  return json({ state: 'waiting' }, 202);
}

async function handlePairPoll(key: ApiKeyView, service: ServiceName, name: string): Promise<Response> {
  await requirePairingRight(key, service, name);
  return json(pairingStatus(service, name, key.id));
}

async function handlePairCancel(key: ApiKeyView, service: ServiceName, name: string): Promise<Response> {
  await requirePairingRight(key, service, name);
  await audited(key, 'pair.cancel', service, name, () => cancelPairing(service, name, key.id));
  return new Response(null, { status: 204 });
}

/** One of the service's own operations, run by the profile's session. A file it answers with is sent as is; anything else as JSON. */
async function handleSessionOperation(request: Request, key: ApiKeyView, service: ServiceName, name: string, operation: string): Promise<Response> {
  const plugin = requireSessionPlugin(service);
  const readOnly = await allowedProfile(key, service, name);
  if (readOnly && plugin.writeOperations.includes(operation)) {
    audit(key, `session.${operation}`, service, name, 'read_only');
    throw new CliError('PERMISSION_DENIED', `Cannot ${operation}: profile "${name}" is read-only`);
  }
  const text = await request.text();
  let params: unknown = {};
  if (text.trim()) {
    try {
      params = JSON.parse(text);
    } catch {
      throw new CliError('INVALID_PARAMS', 'Body must be JSON');
    }
  }
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    throw new CliError('INVALID_PARAMS', 'Body must be a JSON object');
  }
  const result = await audited(key, `session.${operation}`, service, name,
    () => requireSession(service, name).handle({ operation, params: params as Record<string, unknown>, readOnly }));
  return result instanceof SessionFile ? fileResponse(result) : json(result ?? null);
}

/** Routes under /v1. Returns null for anything else. */
export async function handleV1Request(request: Request, ip: string): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const { method } = request;
  if (!pathname.startsWith('/v1/')) return null;

  try {
    if (method === 'POST' && (pathname === '/v1/device' || pathname === '/v1/device/token')) {
      deviceLimiter.check(ip);
      return pathname === '/v1/device' ? await handleDeviceStart(request, ip) : await handleDevicePoll(request);
    }

    if (!isVaultUnlocked()) throw new CliError('VAULT_LOCKED', 'Vault is locked on the hub');
    const key = await authenticate(request, ip);
    v1KeyLimiter.check(key.id, Date.now(), key.requestsPerMinute);
    // Awaited: a write must never be left pending after the request is answered.
    await touchApiKey(key);

    if (method === 'GET' && pathname === '/v1/profiles') return await handleList(key);
    // Stored service ids are plain lowercase names, so the segment needs no decoding.
    const service = /^\/v1\/services\/([^/]+)$/.exec(pathname);
    if (service && !isServiceId(service[1])) throw new CliError('NOT_FOUND', 'Not found');
    if (service && method === 'GET') return await handleServiceDefinition(key, service[1]);
    if (service && method === 'PUT') return await handleDefine(request, key, service[1]);
    if (service && method === 'DELETE') return await handleUndefine(key, service[1]);

    const ref = profilePath(pathname, '/v1/profiles');
    if (ref && ref.action === null && method === 'GET') return await handleStatus(key, ref.service, ref.name);
    if (ref && ref.action === 'credentials' && method === 'POST') {
      return await handleCredentials(request, key, ref.service, ref.name, new URL(request.url).searchParams.get('refresh') !== 'false');
    }
    if (ref && ref.action === null && method === 'PUT') return await handleSave(request, key, ref.service, ref.name);
    if (ref && ref.action === null && method === 'PATCH') return await handleRename(request, key, ref.service, ref.name);
    if (ref && ref.action === null && method === 'DELETE') return await handleDelete(key, ref.service, ref.name);

    const session = profilePath(pathname, '/v1/sessions');
    if (session && session.action === null && method === 'GET') return await handleSessionStatus(key, session.service, session.name);
    if (session && session.action === 'pair' && method === 'POST') return await handlePairStart(request, key, session.service, session.name);
    if (session && session.action === 'pair' && method === 'GET') return await handlePairPoll(key, session.service, session.name);
    if (session && session.action === 'pair' && method === 'DELETE') return await handlePairCancel(key, session.service, session.name);
    if (session?.action && session.action !== 'pair' && method === 'POST') {
      return await handleSessionOperation(request, key, session.service, session.name, session.action);
    }

    throw new CliError('NOT_FOUND', 'Not found');
  } catch (err) {
    return errorResponse(err);
  }
}
