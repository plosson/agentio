import { required } from '../utils/required';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, unlink } from 'node:fs/promises';
import { writePrivateFile } from '../vault/private-file';
import { join } from 'node:path';
import { cannotManageProfilesError, CliError, httpStatusToErrorCode, type ErrorCode } from '../utils/errors';
import { assertTestWritable, configDir } from '../vault/pointer';
import type { ServiceName } from '../types/config';
import type { ProfileRef } from '../config/config-manager';
import type { SaveProfileOptions, WriteOutcome } from '../config/profile-store';
import { decodeToken, type TokenParts } from './token';
import { usageHeaders } from '../usage/client';
import { readPluginCache, writePluginCache } from '../config/plugin-cache';
import { MCP_CMD_PATTERN, type McpServerEntry } from '../plugins/mcp/types';

/**
 * Remote mode: this machine has no vault. A token names a hub and a key, and
 * every profile or credential read becomes one HTTPS call. The hub owns the
 * vault; the single write from here is `remoteAddProfile`. A CLI process is
 * short-lived, so the listing is fetched once and credentials once per
 * profile touched.
 *
 * The token comes from AGENTIO_TOKEN, else from the file `agentio login`
 * writes. The env var wins so a script can override a stored login.
 */

export function tokenFilePath(): string {
  return join(configDir(), 'token');
}

let fileToken: string | null | undefined;

function readTokenFile(): string | null {
  try {
    return readFileSync(tokenFilePath(), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** Where the token comes from, so commands can say so; null in local mode. */
export function tokenSource(): 'env' | 'file' | null {
  if (process.env.AGENTIO_TOKEN?.trim()) return 'env';
  if (fileToken === undefined) fileToken = readTokenFile();
  return fileToken === null ? null : 'file';
}

export function remoteToken(): string | null {
  switch (tokenSource()) {
    case 'env': return required(process.env.AGENTIO_TOKEN).trim();
    case 'file': return required(fileToken);
    default: return null;
  }
}

export function isRemoteMode(): boolean {
  return tokenSource() !== null;
}

/** Store a token for this user, readable by them alone. */
export async function saveRemoteToken(token: string): Promise<string> {
  const path = tokenFilePath();
  assertTestWritable(path, 'token');
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  await writePrivateFile(path, `${token}\n`);
  resetRemoteCache();
  return path;
}

/** Forget the stored token; false when there was none. */
export async function clearRemoteToken(): Promise<boolean> {
  const path = tokenFilePath();
  if (!existsSync(path)) return false;
  assertTestWritable(path, 'token');
  await unlink(path);
  resetRemoteCache();
  return true;
}

/** A profile as the hub lists it for this token. */
export interface RemoteProfile extends ProfileRef {
  readOnly: boolean;
  hasCredentials: boolean;
}

/** The kinds of service whose definition is data in the vault, not code. */
export type ServiceKind = 'mcp';

/** One stored service definition as `GET /v1/services/:id` answers it; the hub builds this same type. */
export interface RemoteServiceDefinition {
  kind: ServiceKind;
  hash: string;
  definition: McpServerEntry;
}

/** A definition as the listing names it: enough to tell whether a local copy is current. */
export type RemoteServiceSummary = Omit<RemoteServiceDefinition, 'definition'> & { id: string };

/** What `GET /v1/profiles` answers: the key's view of the vault, plus its own add right. */
interface RemoteListing {
  profiles: RemoteProfile[];
  /** Stored definitions of services the key reaches; absent from a hub older than them. */
  services?: RemoteServiceSummary[];
  /** Absent from a hub older than the right, which is not the same as a key that lacks it. */
  canManageProfiles?: boolean;
}

let parsed: TokenParts | null = null;
let listingPromise: Promise<RemoteListing> | null = null;

/** Forget the parsed token and the cached listing (tests change the env). */
export function resetRemoteCache(): void {
  parsed = null;
  listingPromise = null;
  fileToken = undefined;
}

export function hub(): TokenParts {
  parsed ??= decodeToken(required(remoteToken()));
  return parsed;
}

/** The one error every owner-only path raises when there is no vault here. */
export function remoteModeError(what: string): CliError {
  return new CliError(
    'CONFIG_ERROR',
    `${what} is not available in remote mode`,
    `This machine uses the vault hub at ${hub().url}. Manage profiles and keys there.`,
  );
}

export function assertLocalMode(what: string): void {
  if (isRemoteMode()) throw remoteModeError(what);
}

/** The refusal a `profile add` gets here, naming the hub the token points at. */
export function remoteCannotManageError(): CliError {
  return cannotManageProfilesError(hub().url);
}

/** A hub too old to know the right says nothing about it; that is the hub's problem, not the key's. */
export function hubTooOldToManageError(): CliError {
  return new CliError(
    'CONFIG_ERROR',
    `The vault hub at ${hub().url} does not support managing profiles from an agent`,
    'Update the hub to agentio 2.5 or later',
  );
}

const REQUEST_TIMEOUT_MS = 15_000;
const KNOWN_CODES = new Set<string>([
  'AUTH_FAILED', 'AUTH_EXPIRED', 'TOKEN_EXPIRED', 'PROFILE_NOT_FOUND', 'INVALID_PARAMS', 'API_ERROR', 'NETWORK_ERROR',
  'PERMISSION_DENIED', 'READ_ONLY_PROFILE', 'PREMIUM_REQUIRED', 'NO_ACTIVE_DEVICE', 'RATE_LIMITED', 'QUOTA_EXCEEDED',
  'NOT_FOUND', 'CONFIG_ERROR', 'VAULT_NOT_CONFIGURED', 'VAULT_LOCKED', 'VAULT_CORRUPT',
]);

/**
 * The hub speaks this CLI's own error codes, so a failure keeps its code and
 * suggestion. Two are re-read for the agent's situation: a refresh the hub
 * could not do is an auth problem to fix on the hub, and a locked hub is
 * configuration, not a locked local vault. A non-JSON body (a proxy page) falls
 * back to the status.
 */
function hubError(
  status: number,
  body: { error?: string; code?: string; suggestion?: string },
  url: string,
  request?: { method: string; path: string },
): CliError {
  const code: ErrorCode = body.code && KNOWN_CODES.has(body.code) ? (body.code as ErrorCode) : httpStatusToErrorCode(status);
  const detail = body.error ?? `HTTP ${status}`;

  // A hub older than remote MCP changes has no such route at all.
  // A current hub never answers a PUT there with 404, and a DELETE only with its own wording.
  if (code === 'NOT_FOUND' && request && /^\/v1\/services\//.test(request.path) && (request.method === 'PUT' || (request.method === 'DELETE' && body.error === 'Not found'))) {
    return new CliError('CONFIG_ERROR', `The vault hub at ${url} cannot change MCP servers from another machine`, 'Update the hub, or run the command on the hub host');
  }

  // A PUT to a profile route creates it, so a 404 is not "no such profile" —
  // the hub has no route for that service at all, which means it predates it.
  // Without this the caller sees the hub's bare "Not found", with nothing to
  // say that remote mode was even in play.
  if (code === 'NOT_FOUND' && request?.method === 'PUT') {
    const service = serviceOfProfileRoute(request.path);
    if (service) {
      return new CliError(
        'CONFIG_ERROR',
        `The vault hub at ${url} does not know the service "${service}"`,
        `The hub is running an older agentio. Update it, or unset the hub token to store this profile in the local vault.`,
      );
    }
  }

  switch (code) {
    case 'AUTH_FAILED':
      return new CliError('AUTH_FAILED', `The vault hub rejected this token: ${detail}`,
        'Get a new token from the hub admin UI, or `agentio key create` on the hub host');
    // Kept as TOKEN_EXPIRED, not widened to AUTH_FAILED: callers tell one
    // expired profile apart from a token the hub rejects outright, and only
    // the latter should abandon a run over every profile.
    case 'TOKEN_EXPIRED':
      return new CliError('TOKEN_EXPIRED', `Re-authentication is needed on the vault host: ${detail}`,
        'Reauth the profile on the hub host, then retry');
    case 'VAULT_LOCKED':
      return new CliError('CONFIG_ERROR', 'The vault is locked on the hub', `Unlock it at ${url}/ui`);
    default:
      return new CliError(code, detail, body.suggestion);
  }
}

export interface HubCallOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** JSON body; sets the content type. */
  body?: unknown;
  /** Bearer token; omitted for the public login routes. */
  token?: string;
  /** Extra request headers, such as the usage headers on a credential request. */
  headers?: Record<string, string>;
  /** How long to wait for the whole answer; 15 seconds unless set. */
  timeoutMs?: number;
}

/** A file a hub answered with, and the name it suggests for it. */
export interface HubFile {
  data: Uint8Array<ArrayBuffer>;
  contentType: string;
  fileName?: string;
}

/** The request, sent; a transport failure is NETWORK_ERROR. */
async function hubFetch(url: string, path: string, { method = 'GET', body, token, headers: extra, timeoutMs = REQUEST_TIMEOUT_MS }: HubCallOptions): Promise<Response> {
  try {
    return await fetch(`${url}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...extra,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new CliError('NETWORK_ERROR', `Cannot reach the vault hub at ${url}: ${reason}`,
      'Check the network, and that the hub daemon is running');
  }
}

/** An error answer as the CLI error it stands for. */
async function hubFailure(response: Response, url: string, request: { method: string; path: string }): Promise<CliError> {
  let answer: unknown = null;
  try { answer = JSON.parse(await response.text()); } catch { answer = null; }
  return hubError(response.status, (answer ?? {}) as { error?: string; code?: string; suggestion?: string }, url, request);
}

/**
 * One JSON call to a hub. Transport failures are NETWORK_ERROR; an error
 * answer keeps the hub's own code and suggestion (see hubError). Shared by
 * the authenticated credential and profile calls and the pre-token login flow.
 */
export async function hubCall<T>(url: string, path: string, options: HubCallOptions = {}): Promise<T> {
  const response = await hubFetch(url, path, options);
  if (!response.ok) throw await hubFailure(response, url, { method: options.method ?? 'GET', path });
  const text = await response.text();
  try {
    return (text ? JSON.parse(text) : null) as T;
  } catch {
    return null as T;
  }
}

/** The file name a Content-Disposition header suggests, if any. */
export function dispositionFileName(header: string | null): string | undefined {
  if (!header) return undefined;
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded.trim());
    } catch {
      // Not valid percent-encoding; try the plain form.
    }
  }
  return /filename="?([^";]+)"?/i.exec(header)?.[1];
}

/** One call to a hub that answers with a file. Errors are read as hubCall reads them. */
export async function hubDownload(url: string, path: string, options: HubCallOptions = {}): Promise<HubFile> {
  const response = await hubFetch(url, path, options);
  if (!response.ok) throw await hubFailure(response, url, { method: options.method ?? 'GET', path });
  const fileName = dispositionFileName(response.headers.get('Content-Disposition'));
  return {
    data: new Uint8Array(await response.arrayBuffer()),
    contentType: response.headers.get('Content-Type') ?? 'application/octet-stream',
    ...(fileName ? { fileName } : {}),
  };
}

const hubRequest = <T>(path: string, method: HubCallOptions['method'] = 'GET', body?: unknown) =>
  hubCall<T>(hub().url, path, { method, body, token: required(remoteToken()) });

const profileRoute = (service: ServiceName, name: string) => `/v1/profiles/${encodeURIComponent(service)}/${encodeURIComponent(name)}`;

/** The service segment of a profile route, or null when the path is not one. */
function serviceOfProfileRoute(path: string): string | null {
  const match = /^\/v1\/profiles\/([^/]+)\/[^/]+$/.exec(path);
  return match ? decodeURIComponent(match[1]) : null;
}

/** This key's view of the hub, fetched once per process and shared by both readers below. */
function remoteListing(): Promise<RemoteListing> {
  listingPromise ??= hubRequest<RemoteListing>('/v1/profiles');
  return listingPromise;
}

/** The profiles this token may use. */
export function remoteProfiles(): Promise<RemoteProfile[]> {
  return remoteListing().then((l) => l.profiles);
}

/** Whether this token may change which profiles the hub holds; undefined from a hub that predates the right. */
export function remoteCanManageProfiles(): Promise<boolean | undefined> {
  return remoteListing().then((l) => l.canManageProfiles);
}

/**
 * The MCP definitions this key reaches, by command name. Each is kept on disk
 * and fetched again only when the hub's hash for it changes, so a command
 * costs the one listing call it already made.
 */
export async function remoteMcpDefinitions(): Promise<Record<string, McpServerEntry>> {
  // An id is also a cache file name and a command name: anything else is not one this CLI can load.
  const summaries = ((await remoteListing()).services ?? []).filter((s) => s.kind === 'mcp' && MCP_CMD_PATTERN.test(s.id));
  const url = hub().url;
  const entries = await Promise.all(summaries.map(async ({ id, hash }) => {
    const cached = await readPluginCache<RemoteServiceDefinition>('mcp', url, id);
    if (cached?.hash === hash && cached.definition) return [id, cached.definition] as const;
    let fresh: RemoteServiceDefinition;
    try {
      fresh = await hubRequest<RemoteServiceDefinition>(`/v1/services/${id}`);
    } catch (err) {
      // A previous copy beats losing the command over one failed fetch; it is replaced on the next run.
      if (cached?.definition) return [id, cached.definition] as const;
      throw err;
    }
    // The copy is only a shortcut: failing to keep it must not fail the command.
    await writePluginCache('mcp', url, id, fresh).catch(() => undefined);
    return [id, fresh.definition] as const;
  }));
  return Object.fromEntries(entries);
}

/** One definition this key can see, or undefined when the hub has none it may show. */
export async function remoteMcpDefinition(id: string): Promise<RemoteServiceDefinition | undefined> {
  try {
    return await hubRequest<RemoteServiceDefinition>(`/v1/services/${id}`);
  } catch (err) {
    if (err instanceof CliError && err.code === 'NOT_FOUND') return undefined;
    throw err;
  }
}

/** The body of `PUT /v1/services/:id`; the hub parses this same type. */
export type RemoteDefineBody = { kind: ServiceKind; definition: McpServerEntry; ifHash: string | null };

/** Store a definition on the hub, changed from the version read (`ifHash`), or new when null. Keeps the local copy current. */
export async function remoteSaveMcpDefinition(id: string, definition: McpServerEntry, ifHash: string | null): Promise<void> {
  const body: RemoteDefineBody = { kind: 'mcp', definition, ifHash };
  const { hash } = await hubRequest<{ hash: string }>(`/v1/services/${id}`, 'PUT', body);
  await writePluginCache('mcp', hub().url, id, { kind: 'mcp', hash, definition } satisfies RemoteServiceDefinition).catch(() => undefined);
  // What this process listed before no longer holds.
  listingPromise = null;
}

/** Drop a definition on the hub; it refuses while profiles are left. */
export async function remoteDeleteMcpDefinition(id: string): Promise<void> {
  await hubRequest(`/v1/services/${id}`, 'DELETE');
  listingPromise = null;
}

/** The body of `PUT /v1/profiles/:service/:name`; the hub parses this same type. */
export type RemoteAddBody = SaveProfileOptions & { credentials: object };

/** The body of `PATCH /v1/profiles/:service/:name`; the hub parses this same type. */
export type RemoteRenameBody = { name: string };

/** A `profile add` finished on this machine, handed to the hub to store. Replaces what the key already reaches. */
export async function remoteSaveProfile(service: ServiceName, name: string, credentials: object, options: SaveProfileOptions): Promise<void> {
  const body: RemoteAddBody = {
    ...(options.readOnly === undefined ? {} : { readOnly: options.readOnly }),
    ...(options.replaceOnly ? { replaceOnly: true } : {}),
    credentials,
  };
  await hubRequest(profileRoute(service, name), 'PUT', body);
}

/** Rename a profile on the hub. */
export function remoteRenameProfile(service: ServiceName, from: string, to: string): Promise<WriteOutcome> {
  const body: RemoteRenameBody = { name: to };
  return absentAsOutcome(hubRequest(profileRoute(service, from), 'PATCH', body));
}

/** Drop a profile on the hub. */
export function remoteDeleteProfile(service: ServiceName, name: string): Promise<WriteOutcome> {
  return absentAsOutcome(hubRequest(profileRoute(service, name), 'DELETE'));
}

/**
 * A profile the hub does not hold is an outcome, not a failure: the caller
 * reports it the way the local path does. Everything else, a refusal or a
 * taken name included, keeps the hub's own error and wording.
 */
export async function absentAsOutcome(call: Promise<unknown>): Promise<WriteOutcome> {
  try {
    await call;
    return 'ok';
  } catch (err) {
    if (err instanceof CliError && err.code === 'PROFILE_NOT_FOUND') return 'absent';
    throw err;
  }
}

/**
 * How every hub, old and new, words "the profile exists but holds no
 * credentials". The hub also answers NOT_FOUND when it cannot hand them out
 * (its build lacks the plugin, or a session keeps them), and only this wording
 * tells the cases apart.
 */
export const NO_STORED_CREDENTIALS = 'No credentials stored';

export interface CredentialReadOptions {
  /**
   * Throw the hub's reason when it has credentials it cannot hand out, rather
   * than answering null as if none were stored. For a caller about to use them.
   */
  strict?: boolean;
  /**
   * false: the credentials as stored, without the hub refreshing them first. For a re-sign-in,
   * which replaces them anyway and must not stop at a refresh that can no longer succeed.
   */
  refresh?: boolean;
}

/** Fresh credentials from the hub, in the shape the local code expects, or null when none are stored. */
export async function remoteCredentials<T = Record<string, unknown>>(
  service: ServiceName,
  name: string,
  options: CredentialReadOptions = {},
): Promise<T | null> {
  try {
    const query = options.refresh === false ? '?refresh=false' : '';
    const path = `${profileRoute(service, name)}/credentials${query}`;
    return (await hubCall<{ credentials: T }>(hub().url, path, { method: 'POST', token: required(remoteToken()), headers: usageHeaders() })).credentials;
  } catch (err) {
    // NOT_FOUND is "nothing to hand out"; an unknown profile stays PROFILE_NOT_FOUND.
    if (!(err instanceof CliError) || err.code !== 'NOT_FOUND') throw err;
    if (!options.strict || err.message.startsWith(NO_STORED_CREDENTIALS)) return null;
    throw new CliError('NOT_FOUND', `The vault hub at ${hub().url} cannot hand out ${service}/${name}: ${err.message}`, err.suggestion);
  }
}
