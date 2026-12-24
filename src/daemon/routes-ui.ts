import { required } from '../utils/required';
import { randomBytes } from 'node:crypto';
import { CliError, profileNotFoundError } from '../utils/errors';
import { isVaultUnlocked, lockVault, unlockVault, verifyPassphrase } from '../vault/vault';
import { residentPassphrase } from '../vault/passphrase';
import { loadPasskeys, unwrapPassphrase, updatePasskeys, type StoredPasskey } from '../vault/passkey-store';
import {
  authenticationOptions, finishRegistration, handoffChallenge, mintHandoff, pageOwner, redeemHandoff, registrationOptions,
  relyingPartyOf, rewrap, verifyAuthentication, verifyRegistration,
} from './passkeys';
import { requestOrigin } from './install-guide';
import { parsePagerUrl } from '../plugins/pagerio/client';
import { startKeepalive, stopKeepalive } from './keepalive';
import { sessionProfileRemoved, sessionProfileRenamed, sessionStatus, startSessions, stopSessions } from './sessions';
import { listProfileRefs, loadConfig, normalizeDescription, updateProfileEntry } from '../config/config-manager';
import { effectiveAccess } from '../plugins/mcp/catalog';
import { deleteProfile, renameProfile, writeFailure } from '../config/profile-store';
import { createApiKey, listApiKeys, revokeApiKey, rotateApiKey, updateApiKey, type ApiKeyInput, validateFlag } from '../auth/api-keys';
import type { ServiceName } from '../types/config';
import { getProfileStatus, getProfileStatuses, type ProfileStatus } from '../commands/status';
import { DAY_MS, queryDailyByService, queryMachines, queryUsage } from '../usage/store';
import { RateLimiter } from './rate-limit';
import {
  clearSessions,
  createSession,
  deleteSession,
  expiredSessionCookie,
  hasSession,
  isSecureRequest,
  sessionCookie,
  sessionIdFrom,
} from './session';
import { ICON_PNG_PATH, ICON_SVG, INDEX_HTML } from './ui/assets';
import { approveDeviceAuth, denyDeviceAuth, describeDeviceAuth, listDeviceAuth } from './device-auth';
import { daemonLog, errorResponse, json, logReason, profilePath, readJson } from './http';
import { findServicePlugin, getPluginRegistry } from '../plugins/registry';
import { profileDetails } from '../plugins/profile-details';
import { getCredentials } from '../auth/token-store';
import { isLegacyServicePlugin } from '../plugins/types';

export interface UiContext {
  version: string;
}

/** Five wrong passphrases a minute per address, then 429 for the rest of it. */
export const unlockLimiter = new RateLimiter(5, 60_000);

/**
 * Wrong passphrases a minute across every address. The per-address limit alone
 * lets anyone with many addresses (an IPv6 block, a botnet) guess as fast as the
 * hub can derive keys; this caps the whole hub. Right passphrases and passkeys do
 * not count, so the owner can still get in with a passkey while it is spent.
 */
export const passphraseFailures = new RateLimiter(10, 60_000);
const HUB_WIDE = '*';

/**
 * Runs a check of a passphrase the caller typed. Every try is counted before it runs,
 * so guesses sent all at once cannot all pass while none has failed yet; anything but
 * a wrong passphrase is given back. Once the cap is spent no passphrase is tried, so a
 * right guess cannot be confirmed either.
 */
async function guessing<T>(check: () => Promise<T>): Promise<T> {
  if (!passphraseFailures.allow(HUB_WIDE)) {
    throw new CliError(
      'RATE_LIMITED',
      'Too many wrong passphrases on this hub, try again in a minute',
      'Sign in with a passkey, which this limit does not block',
    );
  }
  let wrong = false;
  try {
    return await check();
  } catch (err) {
    wrong = err instanceof CliError && err.code === 'AUTH_FAILED';
    throw err;
  } finally {
    if (!wrong) passphraseFailures.refund(HUB_WIDE);
  }
}

/**
 * Passkey sign-in options are not a guess at anything (the verification is, and it counts on
 * unlockLimiter), so they get their own, looser bucket: a cancelled Face ID sheet costs nothing there.
 */
export const passkeyOptionsLimiter = new RateLimiter(30, 60_000, 'Too many sign-in requests, try again in a minute');

/**
 * Response headers that lock the admin UI down. The vault-unlock panel is a
 * prime clickjacking target, so framing is denied outright; a strict CSP with a
 * per-response nonce lets the single inline script and style run while blocking
 * anything injected, and HSTS keeps the browser on TLS. The page pulls in nothing
 * from another origin; its icon comes from 'self'.
 */
function securityHeaders(nonce: string): Record<string, string> {
  return {
    'Content-Security-Policy':
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; ` +
      `connect-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  };
}

/** An MCP server as the page shows it: public facts from its stored definition, no secret. */
export interface McpServiceSummary {
  url: string;
  tools: number;
  /** Tools a read-only profile cannot call, held ones included. */
  write: number;
  /** Tools that newly claim to be read-only, treated as write until the change is accepted. */
  held: string[];
  fetchedAt: string;
}

/** What the page knows about a service beyond its id. */
export interface ServiceMetadata {
  displayName: string;
  color?: string;
  addable: boolean;
  session: boolean;
  reauth: boolean;
  /** Set for a service defined in the vault as an MCP server. */
  mcp?: McpServiceSummary;
}

/** Every service this hub runs, from the registry: built-in ones, and stored ones once the vault is open. */
function serviceMetadata(): Record<string, ServiceMetadata> {
  return Object.fromEntries(getPluginRegistry().plugins.map((plugin) => [plugin.id, {
    displayName: plugin.displayName,
    color: plugin.brand?.color && /^#[0-9a-f]{6}$/i.test(plugin.brand.color) ? plugin.brand.color : undefined,
    // `agentio <id> profile add` exists for every plugin with profiles or a session.
    addable: Boolean(plugin.profile) || (isLegacyServicePlugin(plugin) && Boolean(plugin.session)),
    session: isLegacyServicePlugin(plugin) && Boolean(plugin.session),
    // `agentio profile reauth` only works where the plugin defines it; otherwise the fix is `profile add --profile <name>`.
    reauth: Boolean(plugin.profile?.reauthenticate),
  }]));
}

/**
 * The services as of now. The page is first served while the vault may still be
 * locked, so it reads this after unlocking and after each change, to learn the
 * MCP servers the vault defines.
 */
async function handleServices(): Promise<Response> {
  const services = serviceMetadata();
  for (const [id, entry] of Object.entries((await loadConfig()).mcp ?? {})) {
    // A definition the registry refused (a taken or invalid name) is not a service here.
    const known = services[id];
    if (!known) continue;
    const tools = entry.catalog?.tools ?? [];
    known.mcp = {
      url: entry.url,
      tools: tools.length,
      write: tools.filter((tool) => effectiveAccess(tool, undefined) === 'write').length,
      held: tools.filter((tool) => tool.held).map((tool) => tool.slug),
      fetchedAt: entry.catalog?.fetchedAt ?? '',
    };
  }
  return json({ services });
}

function page(ctx: UiContext): Response {
  const nonce = randomBytes(16).toString('base64');
  const metadata = serviceMetadata();
  const serialized = JSON.stringify(metadata).replace(/[<>&]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const html = INDEX_HTML
    .replaceAll('__CSP_NONCE__', nonce)
    .replaceAll('__VERSION__', encodeURIComponent(ctx.version))
    .replace('__PLUGIN_METADATA__', serialized);
  return new Response(html, {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...securityHeaders(nonce) },
  });
}

async function handleUnlock(request: Request, ip: string): Promise<Response> {
  unlockLimiter.check(ip);
  const { passphrase } = await readJson<{ passphrase?: unknown }>(request);
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new CliError('INVALID_PARAMS', 'passphrase is required');
  }
  await guessing(() => unlockVault(passphrase));
  return signedIn(request);
}

/** Starts what an unlocked vault needs. */
async function startUnlocked(): Promise<void> {
  // Tokens are reachable again, so the keepalive starts here and passes at once.
  startKeepalive();
  await startSessions();
}

/** Starts what an unlocked vault needs and gives this browser a session. */
async function signedIn(request: Request): Promise<Response> {
  await startUnlocked();
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(createSession(), isSecureRequest(request)) });
}

/** The body a WebAuthn ceremony posts, whose `response` must be an object, or INVALID_PARAMS. */
async function ceremonyBody<T extends object = object>(request: Request): Promise<T & { response: object }> {
  const body = await readJson<T & { response?: unknown }>(request);
  const { response } = body;
  if (typeof response !== 'object' || response === null || Array.isArray(response)) {
    throw new CliError('INVALID_PARAMS', 'response is required');
  }
  return body as T & { response: object };
}

async function handlePasskeyUnlockOptions(request: Request, ip: string): Promise<Response> {
  passkeyOptionsLimiter.check(ip);
  await readJson(request);
  return json(await authenticationOptions(relyingPartyOf(request)));
}

/**
 * Unlocks (or just signs in to) the hub with a passkey. The passkey's wrapped
 * passphrase opens a locked vault; on an unlocked one it is refreshed when the
 * passphrase has changed since the passkey was set up. With `handoff`, the sign-in
 * is for the AgentIO app: the reply is a one-time code for its challenge, not a cookie.
 */
async function handlePasskeyUnlock(request: Request, ip: string): Promise<Response> {
  unlockLimiter.check(ip);
  const { response, handoff } = await ceremonyBody<{ handoff?: unknown }>(request);
  // Checked before the assertion is, so a malformed handoff never spends the owner's challenge.
  const challenge = handoff === undefined ? null : handoffChallenge((handoff as { challenge?: unknown } | null)?.challenge);
  const { passkey, prfOutput } = await verifyAuthentication(relyingPartyOf(request), response);
  const salt = Buffer.from(passkey.prfSalt, 'base64url');
  const passphrase = unwrapPassphrase(passkey.wrapped, prfOutput, salt);
  const resident = residentPassphrase();
  if (resident === null) {
    try {
      await unlockVault(passphrase);
    } catch (err) {
      if (err instanceof CliError && err.code === 'AUTH_FAILED') {
        throw new CliError(
          'AUTH_FAILED',
          'This passkey was set up before the passphrase changed.',
          'Unlock with the passphrase once; the passkey refreshes the next time you use it.',
        );
      }
      throw err;
    }
  } else if (passphrase !== resident) {
    await rewrap(passkey.id, resident, prfOutput);
  }
  if (challenge === null) return signedIn(request);
  await startUnlocked();
  return json({ code: mintHandoff(challenge) });
}

/** The AgentIO app's web view trades the code its passkey sheet got, with the PKCE verifier, for a session. */
async function handlePasskeyHandoff(request: Request, ip: string): Promise<Response> {
  unlockLimiter.check(ip);
  const { code, verifier } = await readJson<{ code?: unknown; verifier?: unknown }>(request);
  redeemHandoff(code, verifier);
  if (!isVaultUnlocked()) throw new CliError('VAULT_LOCKED', 'Vault is locked');
  return signedIn(request);
}

const NAME_MAX = 64;

/** Only what the Settings list shows: never the public key, the salt or the wrapped passphrase. */
const publicPasskey = ({ id, name, createdAt, lastUsedAt }: StoredPasskey) => ({ id, name, createdAt, lastUsedAt });

/**
 * Start of an enrolment: the passphrase is checked against the vault itself, and every try counts on the limiter.
 * An address passkeys cannot work on (an IP) is refused first, so it never costs a try or tests a passphrase.
 */
async function handleRegisterOptions(request: Request, ip: string): Promise<Response> {
  const rp = relyingPartyOf(request);
  unlockLimiter.check(ip);
  const { name, passphrase } = await readJson<{ name?: unknown; passphrase?: unknown }>(request);
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (trimmed.length < 1 || trimmed.length > NAME_MAX) {
    throw new CliError('INVALID_PARAMS', `name must be 1 to ${NAME_MAX} characters`);
  }
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new CliError('INVALID_PARAMS', 'passphrase is required');
  }
  await guessing(() => verifyPassphrase(passphrase));
  return json(await registrationOptions(rp, required(sessionIdFrom(request)), trimmed));
}

/**
 * `{ passkey }` when the create response carried the PRF output and the passkey is saved;
 * `{ options }` when the page must run the get prompt and call register/finish.
 */
async function handleRegisterVerify(request: Request): Promise<Response> {
  const { response } = await ceremonyBody(request);
  // The vault is unlocked here, so the resident passphrase is the one enrolment verified.
  const step = await verifyRegistration(relyingPartyOf(request), required(sessionIdFrom(request)), response, required(residentPassphrase()));
  return json('passkey' in step ? { passkey: publicPasskey(step.passkey) } : step);
}

async function handleRegisterFinish(request: Request): Promise<Response> {
  const { response } = await ceremonyBody(request);
  const passkey = await finishRegistration(relyingPartyOf(request), required(sessionIdFrom(request)), response, required(residentPassphrase()));
  return json({ passkey: publicPasskey(passkey) });
}

async function handleListPasskeys(): Promise<Response> {
  const file = await loadPasskeys();
  return json({ passkeys: file.passkeys.map(publicPasskey), notify: file.notify ? { profile: file.notify.profile } : null });
}

async function handleDeletePasskey(id: string): Promise<Response> {
  await updatePasskeys((file) => {
    const index = file.passkeys.findIndex((p) => p.id === id);
    if (index < 0) throw new CliError('NOT_FOUND', 'Passkey not found');
    file.passkeys.splice(index, 1);
  });
  return new Response(null, { status: 204 });
}

/** Chooses the pagerio profile the hub pages when it restarts locked; its URL is copied out of the vault. */
async function handleSetNotify(request: Request): Promise<Response> {
  const { profile } = await readJson<{ profile?: unknown }>(request);
  if (profile !== null && typeof profile !== 'string') throw new CliError('INVALID_PARAMS', 'profile must be a string or null');
  if (profile === null) {
    await updatePasskeys((file) => { file.notify = null; });
    return new Response(null, { status: 204 });
  }
  const credentials = await getCredentials<{ url?: unknown }>('pagerio', profile);
  if (!credentials || typeof credentials.url !== 'string') throw new CliError('NOT_FOUND', 'No pagerio profile with that name');
  const url = parsePagerUrl(credentials.url);
  const hubUrl = requestOrigin(request);
  if (!hubUrl) throw new CliError('INVALID_PARAMS', 'The hub address could not be determined');
  await updatePasskeys((file) => { file.notify = { url, profile, hubUrl }; });
  return new Response(null, { status: 204 });
}

async function handleNotifyTest(): Promise<Response> {
  const { notify } = await loadPasskeys();
  if (!notify) throw new CliError('NOT_FOUND', 'No restart notification is set');
  await pageOwner(notify, 'agentio test', 'Pages like this arrive when the hub restarts locked.');
  return new Response(null, { status: 204 });
}

const signedOut = (request: Request) =>
  new Response(null, { status: 204, headers: { 'Set-Cookie': expiredSessionCookie(isSecureRequest(request)) } });

async function handleLock(request: Request): Promise<Response> {
  lockVault();
  // Nothing to refresh once locked, and a pass would only log that every time.
  stopKeepalive();
  // Their stores are unreadable from now on, which is what locking means.
  await stopSessions();
  clearSessions();
  return signedOut(request);
}

/** Ends this browser's session only; the vault and other sessions are untouched. */
function handleLogout(request: Request): Response {
  deleteSession(request);
  return signedOut(request);
}

async function handleProfiles(): Promise<Response> {
  const profiles = (await listProfileRefs()).map((r) => ({ ...r, readOnly: r.readOnly ?? false }));
  return json({ profiles });
}

const noProfile = (ref: { service: ServiceName; name: string }) => profileNotFoundError(ref.service, ref.name);

async function handleDeleteProfile(ref: { service: ServiceName; name: string }): Promise<Response> {
  if (!(await deleteProfile(ref.service, ref.name))) throw noProfile(ref);
  await sessionProfileRemoved(ref.service, ref.name);
  return new Response(null, { status: 204 });
}

/**
 * One PATCH for what a profile's page can change: its name, or else its
 * read-only flag, its description, or both. The answer echoes what changed,
 * the description as stored ('' once cleared).
 */
async function handlePatchProfile(request: Request, ref: { service: ServiceName; name: string }): Promise<Response> {
  const body = await readJson<{ readOnly?: unknown; name?: unknown; description?: unknown }>(request);
  if (body.name !== undefined) {
    if (typeof body.name !== 'string') throw new CliError('INVALID_PARAMS', 'name must be a string');
    const failure = writeFailure(await renameProfile(ref.service, ref.name, body.name), ref.service, ref.name, body.name);
    if (failure) throw failure;
    await sessionProfileRenamed(ref.service, ref.name, body.name);
    return json({ service: ref.service, name: body.name });
  }
  if (body.description !== undefined && typeof body.description !== 'string') {
    throw new CliError('INVALID_PARAMS', 'description must be a string');
  }
  const description = body.description;
  // Without a description the flag is required, as before.
  const readOnly = description === undefined || body.readOnly !== undefined ? validateFlag('readOnly', body.readOnly) : undefined;
  if (!(await updateProfileEntry(ref.service, ref.name, { readOnly, description }))) throw noProfile(ref);
  return json({
    service: ref.service,
    name: ref.name,
    ...(readOnly === undefined ? {} : { readOnly }),
    ...(description === undefined ? {} : { description: normalizeDescription(description) ?? '' }),
  });
}

/** `/ui/api/keys/<id>[/rotate]` → the id and whether the action is rotate, or null. */
function keyRef(pathname: string): { id: string; rotate: boolean } | null {
  const m = pathname.match(/^\/ui\/api\/keys\/([^/]+)(\/rotate)?$/);
  return m ? { id: decodeURIComponent(m[1]), rotate: !!m[2] } : null;
}

type KeyBody = ApiKeyInput & { url?: unknown };

async function handleCreateKey(request: Request): Promise<Response> {
  const body = await readJson<KeyBody>(request);
  const { key, token } = await createApiKey(body, body.url);
  return json({ key, token }, 201);
}

async function handleUpdateKey(request: Request, id: string): Promise<Response> {
  return json(await updateApiKey(id, await readJson<KeyBody>(request)));
}

async function handleRotateKey(request: Request, id: string): Promise<Response> {
  const body = await readJson<KeyBody>(request);
  return json(await rotateApiKey(id, body.url));
}

async function handleRevokeKey(id: string): Promise<Response> {
  await revokeApiKey(id);
  return new Response(null, { status: 204 });
}

/** `/ui/api/authorize/<user-code>` → the code, or null. */
function authorizeCode(pathname: string): string | null {
  const m = pathname.match(/^\/ui\/api\/authorize\/([^/]+)$/);
  return m ? decodeURIComponent(m[1]) : null;
}

/** Approve creates the key (the request's scopes, or the owner's choice) and revokes the one it replaces; deny just answers the CLI. */
async function handleAuthorize(request: Request, code: string): Promise<Response> {
  const body = await readJson<KeyBody & { approve?: unknown }>(request);
  if (body.approve !== true) {
    denyDeviceAuth(code);
    return new Response(null, { status: 204 });
  }
  const { key, replaced } = await approveDeviceAuth(code, body, body.url);
  return json({ key, replaced: replaced?.id ?? null }, 201);
}

/** Sessions run in this very process, so their state is read here rather than over HTTP. */
const inDaemon = async (service: ServiceName, name: string) => sessionStatus(service, name);

const USAGE_WINDOW_MS = 30 * DAY_MS;

/** The Usage page's four views of the last 30 days, all over the same window. */
async function handleUsage(): Promise<Response> {
  const window = { since: USAGE_WINDOW_MS, now: Date.now() };
  const [daily, machines, profiles, commands] = await Promise.all([
    queryDailyByService(window),
    queryMachines(window),
    queryUsage({ by: 'profile', ...window }),
    queryUsage({ by: 'command', ...window }),
  ]);
  return json({ daily, machines, profiles, commands });
}

/** Same payload as `agentio status --json`. */
async function handleStatus(request: Request, ctx: UiContext): Promise<Response> {
  const test = new URL(request.url).searchParams.get('test') !== 'false';
  const statuses = await getProfileStatuses({ test, sessionStatus: inDaemon });
  const services: Record<string, Array<Omit<ProfileStatus, 'service'> & { account?: string; url?: string; serviceUrl?: true }>> = {};
  for (const { service, ...rest } of statuses) {
    // Public facts only, read from the vault: no call to the service, no secret.
    const details = profileDetails(findServicePlugin(service), await getCredentials(service, rest.profile));
    services[service] ??= [];
    services[service].push({ ...rest, ...details });
  }
  return json({ version: ctx.version, services });
}

const ICON_HEADERS = {
  'Cache-Control': 'public, max-age=31536000, immutable',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'",
};

/** `/ui/icon.svg`: the vault icon, public so the gate and the favicon can use it. Its URL carries the version. */
function icon(): Response {
  return new Response(ICON_SVG, { headers: { 'Content-Type': 'image/svg+xml', ...ICON_HEADERS } });
}

/** `/ui/icon.png` and `/favicon.ico`: the same icon as a PNG, public, for clients that do not draw SVG. */
export function iconPng(): Response {
  return new Response(Bun.file(ICON_PNG_PATH), { headers: { 'Content-Type': 'image/png', ...ICON_HEADERS } });
}

/**
 * Refuses a write that a browser sent from another origin. SameSite=Strict keeps the
 * session cookie from other sites, but every app on a sibling subdomain is the same
 * site, so the cookie goes along from there: without this, such a page could approve
 * a login it started and receive a token. A browser names where a request came from
 * in Sec-Fetch-Site. One too old to say still cannot POST JSON across origins without
 * a CORS preflight, which the hub never grants, and other write methods always need
 * one; so a POST must also be JSON, as the page sends every body.
 */
function assertSameOriginWrite(request: Request): void {
  const site = request.headers.get('sec-fetch-site');
  if (site === 'same-site' || site === 'cross-site') {
    throw new CliError('PERMISSION_DENIED', 'The hub accepts changes only from its own page');
  }
  const type = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (request.method === 'POST' && type !== 'application/json') {
    throw new CliError('INVALID_PARAMS', 'Send the body as JSON, with Content-Type: application/json');
  }
}

/**
 * Routes under /ui. Returns null for anything else so the caller can keep
 * matching. The page and the session probe are public; the rest needs a
 * session, and the vault-reading routes additionally need it unlocked.
 */
export async function handleUiRequest(request: Request, ip: string, ctx: UiContext): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const { method } = request;

  if (!pathname.startsWith('/ui')) return null;

  try {
    if (method === 'GET' && (pathname === '/ui' || pathname === '/ui/')) return page(ctx);
    if (method === 'GET' && pathname === '/ui/icon.svg') return icon();
    if (method === 'GET' && pathname === '/ui/icon.png') return iconPng();

    if (method !== 'GET' && method !== 'HEAD') assertSameOriginWrite(request);

    if (method === 'GET' && pathname === '/ui/api/session') {
      // The passphrase always works: an unreadable passkey file only hides the passkey button.
      const passkeys = await loadPasskeys().then((f) => f.passkeys.length > 0, (err) => {
        daemonLog('passkeys', { stage: 'probe', reason: logReason(err, 'unreadable') });
        return false;
      });
      return json({ authenticated: hasSession(request), locked: !isVaultUnlocked(), passkeys });
    }
    if (method === 'POST' && pathname === '/ui/api/unlock') return await handleUnlock(request, ip);
    if (method === 'POST' && pathname === '/ui/api/passkeys/unlock/options') return await handlePasskeyUnlockOptions(request, ip);
    if (method === 'POST' && pathname === '/ui/api/passkeys/unlock') return await handlePasskeyUnlock(request, ip);
    if (method === 'POST' && pathname === '/ui/api/passkeys/handoff') return await handlePasskeyHandoff(request, ip);

    if (!hasSession(request)) throw new CliError('AUTH_FAILED', 'Unauthorized');

    if (method === 'POST' && pathname === '/ui/api/lock') return await handleLock(request);
    if (method === 'POST' && pathname === '/ui/api/logout') return handleLogout(request);

    if (!isVaultUnlocked()) throw new CliError('VAULT_LOCKED', 'Vault is locked');

    if (method === 'POST' && pathname === '/ui/api/passkeys/register/options') return await handleRegisterOptions(request, ip);
    if (method === 'POST' && pathname === '/ui/api/passkeys/register/verify') return await handleRegisterVerify(request);
    if (method === 'POST' && pathname === '/ui/api/passkeys/register/finish') return await handleRegisterFinish(request);
    if (method === 'GET' && pathname === '/ui/api/passkeys') return await handleListPasskeys();
    if (method === 'PUT' && pathname === '/ui/api/passkeys/notify') return await handleSetNotify(request);
    if (method === 'POST' && pathname === '/ui/api/passkeys/notify/test') return await handleNotifyTest();
    const passkeyId = pathname.match(/^\/ui\/api\/passkeys\/([^/]+)$/);
    if (method === 'DELETE' && passkeyId) return await handleDeletePasskey(decodeURIComponent(passkeyId[1]));

    if (method === 'GET' && pathname === '/ui/api/profiles') return await handleProfiles();
    if (method === 'GET' && pathname === '/ui/api/status') return await handleStatus(request, ctx);
    if (method === 'GET' && pathname === '/ui/api/services') return await handleServices();
    if (method === 'GET' && pathname === '/ui/api/usage') return await handleUsage();

    const ref = profilePath(pathname, '/ui/api/profiles');
    if (ref?.action === 'status' && method === 'GET') {
      const { service: _s, ...rest } = await getProfileStatus(ref.service, ref.name, { sessionStatus: inDaemon });
      return json(rest);
    }
    if (ref?.action) throw new CliError('NOT_FOUND', 'Not found');
    if (ref && method === 'DELETE') return await handleDeleteProfile(ref);
    if (ref && method === 'PATCH') return await handlePatchProfile(request, ref);

    if (method === 'GET' && pathname === '/ui/api/authorize') return json({ requests: await listDeviceAuth() });

    const code = authorizeCode(pathname);
    if (code && method === 'GET') return json(await describeDeviceAuth(code));
    if (code && method === 'POST') return await handleAuthorize(request, code);

    if (method === 'GET' && pathname === '/ui/api/keys') return json({ keys: await listApiKeys() });
    if (method === 'POST' && pathname === '/ui/api/keys') return await handleCreateKey(request);
    const key = keyRef(pathname);
    if (key?.rotate && method === 'POST') return await handleRotateKey(request, key.id);
    if (key && !key.rotate && method === 'PATCH') return await handleUpdateKey(request, key.id);
    if (key && !key.rotate && method === 'DELETE') return await handleRevokeKey(key.id);

    throw new CliError('NOT_FOUND', 'Not found');
  } catch (err) {
    return errorResponse(err);
  }
}
