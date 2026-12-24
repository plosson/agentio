import { required } from '../../utils/required';
import { createHash, randomBytes } from 'node:crypto';
import { CliError } from '../../utils/errors';
import { createPkcePair } from '../../auth/pkce';
import { findAvailablePort, DEFAULT_CALLBACK_PATH } from '../../auth/oauth-server';
import { agentioVersion } from '../../utils/version';
import type { SetupContext } from '../../plugin-sdk';
import type { McpCredentials } from './types';

/** Client ID Metadata Document URL. Off until set: AGENTIO_MCP_CLIENT_METADATA_URL. */
export function clientMetadataUrl(): string | undefined {
  const value = process.env.AGENTIO_MCP_CLIENT_METADATA_URL?.trim();
  return value ? value : undefined;
}

export interface WwwAuthenticate {
  scheme?: string;
  resourceMetadata?: string;
  scope?: string;
  error?: string;
}

/** Parse a Bearer WWW-Authenticate challenge (RFC 6750, RFC 9728 section 5.1). */
export function parseWwwAuthenticate(header: string | null | undefined): WwwAuthenticate {
  if (!header) return {};
  const match = /^\s*(\w+)\s*(.*)$/s.exec(header);
  if (!match) return {};
  const params: Record<string, string> = {};
  const re = /([a-zA-Z_][\w-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g;
  for (const m of match[2].matchAll(re)) {
    params[m[1].toLowerCase()] = m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : m[3];
  }
  return { scheme: match[1], resourceMetadata: params.resource_metadata, scope: params.scope, error: params.error };
}

/** The canonical resource URI (RFC 8707): lowercase scheme and host, no fragment, no trailing slash. */
export function canonicalResource(url: string): string {
  const u = new URL(url);
  u.hash = '';
  u.search = '';
  let out = `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${u.pathname}`;
  if (out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127\./.test(h);
}

const PRIVATE_HOST = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|fc|fd|fe80:)/i;

/**
 * A URL learned during discovery may only be https, and may only point into
 * private or loopback space when the MCP server itself lives there.
 */
export function checkDiscoveredUrl(raw: string, serverUrl: string, what: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new CliError('AUTH_FAILED', `Invalid ${what} URL: ${raw}`); }
  const server = new URL(serverUrl);
  const serverLocal = isLoopbackHost(server.hostname) || PRIVATE_HOST.test(server.hostname);
  const host = url.hostname;
  const local = isLoopbackHost(host) || PRIVATE_HOST.test(host) || host === 'metadata.google.internal';
  if (local && !serverLocal) throw new CliError('AUTH_FAILED', `Refusing ${what} at a private address: ${url.origin}`);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(host) && serverLocal)) {
    throw new CliError('AUTH_FAILED', `Refusing ${what} over ${url.protocol.replace(':', '')}: ${url.origin}`, 'Authorization endpoints must use https');
  }
  if (url.username || url.password) throw new CliError('AUTH_FAILED', `Refusing ${what} with credentials in the URL`);
  return url;
}

async function getJson(url: string, fetchImpl: typeof fetch): Promise<Record<string, unknown> | null> {
  let response: Response;
  try {
    response = await fetchImpl(url, { headers: { Accept: 'application/json', 'MCP-Protocol-Version': '2026-07-28' }, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  } catch {
    return null;
  }
  if (!response.ok) { await response.body?.cancel(); return null; }
  const text = await response.text();
  if (text.length > 1_048_576) throw new CliError('AUTH_FAILED', `Metadata document too large: ${url}`);
  try { return JSON.parse(text) as Record<string, unknown>; } catch { return null; }
}

export interface ProtectedResourceMetadata { resource?: string; authorization_servers?: string[]; scopes_supported?: string[] }

/** RFC 9728: the challenge's resource_metadata URL, else the path-aware well-known URL, then the root one. */
export async function discoverProtectedResource(serverUrl: string, challenge: WwwAuthenticate, fetchImpl: typeof fetch = fetch): Promise<ProtectedResourceMetadata> {
  const server = new URL(serverUrl);
  const candidates: string[] = [];
  if (challenge.resourceMetadata) candidates.push(checkDiscoveredUrl(challenge.resourceMetadata, serverUrl, 'resource metadata').href);
  const path = server.pathname.replace(/\/$/, '');
  if (path) candidates.push(`${server.origin}/.well-known/oauth-protected-resource${path}`);
  candidates.push(`${server.origin}/.well-known/oauth-protected-resource`);
  for (const candidate of candidates) {
    const doc = await getJson(candidate, fetchImpl);
    if (!doc) continue;
    const prm = doc as ProtectedResourceMetadata;
    if (prm.resource && canonicalResource(prm.resource) !== canonicalResource(serverUrl)) {
      throw new CliError('AUTH_FAILED', `Protected resource metadata names another resource: ${prm.resource}`);
    }
    if (!Array.isArray(prm.authorization_servers) || prm.authorization_servers.length === 0) continue;
    return prm;
  }
  throw new CliError('AUTH_FAILED', 'The MCP server asked for authorization but publishes no protected resource metadata (RFC 9728)');
}

export interface AuthServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  code_challenge_methods_supported?: string[];
  scopes_supported?: string[];
  client_id_metadata_document_supported?: boolean;
  authorization_response_iss_parameter_supported?: boolean;
  token_endpoint_auth_methods_supported?: string[];
}

/** RFC 8414 and OIDC discovery, in the order the MCP spec gives. */
export function authServerMetadataUrls(issuer: string): string[] {
  const u = new URL(issuer);
  const path = u.pathname.replace(/\/$/, '');
  if (!path) return [`${u.origin}/.well-known/oauth-authorization-server`, `${u.origin}/.well-known/openid-configuration`];
  return [
    `${u.origin}/.well-known/oauth-authorization-server${path}`,
    `${u.origin}/.well-known/openid-configuration${path}`,
    `${u.origin + path}/.well-known/openid-configuration`,
  ];
}

export async function discoverAuthServer(issuer: string, serverUrl: string, fetchImpl: typeof fetch = fetch): Promise<AuthServerMetadata> {
  checkDiscoveredUrl(issuer, serverUrl, 'authorization server');
  for (const candidate of authServerMetadataUrls(issuer)) {
    const doc = await getJson(candidate, fetchImpl) as AuthServerMetadata | null;
    if (!doc) continue;
    if (doc.issuer !== issuer && doc.issuer !== issuer.replace(/\/$/, '')) {
      throw new CliError('AUTH_FAILED', `Authorization server metadata issuer ${doc.issuer} does not match ${issuer}`);
    }
    if (!doc.code_challenge_methods_supported?.includes('S256')) {
      throw new CliError('AUTH_FAILED', 'The authorization server does not advertise PKCE S256 support', 'agentio refuses to sign in without PKCE, as the MCP spec requires');
    }
    checkDiscoveredUrl(doc.authorization_endpoint, serverUrl, 'authorization endpoint');
    checkDiscoveredUrl(doc.token_endpoint, serverUrl, 'token endpoint');
    if (doc.registration_endpoint) checkDiscoveredUrl(doc.registration_endpoint, serverUrl, 'registration endpoint');
    return doc;
  }
  throw new CliError('AUTH_FAILED', `No authorization server metadata found for ${issuer}`);
}

export interface ClientInfo { clientId: string; clientSecret?: string; registration: 'static' | 'cimd' | 'dcr' }

/** Static, then stored for the same issuer, then a metadata document, then RFC 7591 registration. */
export async function chooseClient(options: {
  meta: AuthServerMetadata;
  redirectUri: string;
  staticClient?: { id: string; secret?: string };
  stored?: McpCredentials | null;
  context: SetupContext;
  fetchImpl?: typeof fetch;
}): Promise<ClientInfo> {
  const { meta, redirectUri, staticClient, stored, context } = options;
  if (staticClient) return { clientId: staticClient.id, clientSecret: staticClient.secret, registration: 'static' };
  if (stored?.clientId && stored.issuer === meta.issuer && stored.redirectUri === redirectUri) {
    return { clientId: stored.clientId, clientSecret: stored.clientSecret, registration: stored.clientRegistration ?? 'dcr' };
  }
  const cimd = clientMetadataUrl();
  if (cimd && meta.client_id_metadata_document_supported) return { clientId: cimd, registration: 'cimd' };
  if (meta.registration_endpoint) {
    const response = await (options.fetchImpl ?? fetch)(meta.registration_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_name: 'agentio',
        client_uri: 'https://github.com/plosson/agentio',
        software_id: 'agentio',
        software_version: agentioVersion(),
        application_type: 'native',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new CliError('AUTH_FAILED', `Client registration was refused (HTTP ${response.status})`, 'Pass a pre-registered client with --client-id');
    }
    const body = await response.json() as { client_id?: string; client_secret?: string };
    if (!body.client_id) throw new CliError('AUTH_FAILED', 'Client registration returned no client_id');
    return { clientId: body.client_id, clientSecret: body.client_secret, registration: 'dcr' };
  }
  const id = await context.ask({ label: `OAuth client id registered with ${meta.issuer}`, kind: 'text', help: `This server offers no automatic registration: register a client with redirect URI ${redirectUri}` });
  const secret = await context.ask({ label: 'OAuth client secret (empty for a public client)', kind: 'secret', required: false });
  return { clientId: id, clientSecret: secret || undefined, registration: 'static' };
}

export function buildAuthorizationUrl(meta: AuthServerMetadata, params: { clientId: string; redirectUri: string; challenge: string; state: string; resource: string; scope?: string }): string {
  const url = new URL(meta.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('code_challenge', params.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', params.state);
  url.searchParams.set('resource', params.resource);
  if (params.scope) url.searchParams.set('scope', params.scope);
  return url.href;
}

/** RFC 9207: a present iss must equal the issuer; an absent one is refused when the server promised it. */
export function checkIssuer(meta: AuthServerMetadata, iss: string | undefined): void {
  if (iss === undefined) {
    if (meta.authorization_response_iss_parameter_supported) throw new CliError('AUTH_FAILED', 'Authorization response has no iss parameter');
    return;
  }
  if (iss !== meta.issuer) throw new CliError('AUTH_FAILED', 'Authorization response came from another issuer (iss mismatch)');
}

interface TokenResponse { access_token?: string; token_type?: string; expires_in?: number; refresh_token?: string; scope?: string; error?: string; error_description?: string }

async function tokenRequest(endpoint: string, form: Record<string, string>, client: { clientId: string; clientSecret?: string }, fetchImpl: typeof fetch): Promise<TokenResponse> {
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  const body = new URLSearchParams(form);
  if (client.clientSecret) headers.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`).toString('base64')}`;
  else body.set('client_id', client.clientId);
  let response: Response;
  try {
    response = await fetchImpl(endpoint, { method: 'POST', headers, body: body.toString(), redirect: 'error', signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    throw new CliError('NETWORK_ERROR', `Token endpoint unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }
  let json: TokenResponse = {};
  try { json = await response.json() as TokenResponse; } catch { /* handled below */ }
  if (!response.ok || json.error) {
    const code = json.error === 'invalid_grant' ? 'TOKEN_EXPIRED' : 'AUTH_FAILED';
    throw new CliError(code, `Token request failed: ${json.error ?? `HTTP ${response.status}`}${json.error_description ? ` - ${json.error_description}` : ''}`);
  }
  if (!json.access_token) throw new CliError('AUTH_FAILED', 'Token response has no access_token');
  if (json.token_type && json.token_type.toLowerCase() !== 'bearer') throw new CliError('AUTH_FAILED', `Unsupported token type ${json.token_type}`);
  return json;
}

function applyTokens(creds: McpCredentials, tokens: TokenResponse, now = Date.now()): McpCredentials {
  return {
    ...creds,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token ?? creds.refreshToken,
    expiresAt: tokens.expires_in ? now + tokens.expires_in * 1000 : undefined,
    scopes: tokens.scope ? tokens.scope.split(' ').filter(Boolean) : creds.scopes,
  };
}

export interface OAuthOptions {
  serverUrl: string;
  challenge: WwwAuthenticate;
  context: SetupContext;
  staticClient?: { id: string; secret?: string };
  scope?: string;
  stored?: McpCredentials | null;
  authServer?: string;
  fetchImpl?: typeof fetch;
}

/** The whole dance: discovery, registration, PKCE authorization, token exchange. */
export async function runOAuth(options: OAuthOptions): Promise<McpCredentials> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const { context, serverUrl } = options;
  const prm = await discoverProtectedResource(serverUrl, options.challenge, fetchImpl);
  const servers = options.authServer ? [options.authServer] : required(prm.authorization_servers);
  let meta: AuthServerMetadata | undefined;
  let lastError: unknown;
  for (const issuer of servers) {
    try { meta = await discoverAuthServer(issuer, serverUrl, fetchImpl); break; } catch (err) { lastError = err; }
  }
  if (!meta) throw lastError instanceof Error ? lastError : new CliError('AUTH_FAILED', 'No usable authorization server');

  const resource = canonicalResource(serverUrl);
  const storedPort = options.stored?.redirectUri ? Number(new URL(options.stored.redirectUri).port) : undefined;
  let port: number;
  if (storedPort && options.stored?.issuer === meta.issuer) {
    try { port = await findAvailablePort(); port = (await portFree(storedPort)) ? storedPort : port; } catch { port = await findAvailablePort(); }
  } else {
    port = await findAvailablePort();
  }
  const redirectUri = `http://localhost:${port}${DEFAULT_CALLBACK_PATH}`;
  const client = await chooseClient({ meta, redirectUri, staticClient: options.staticClient, stored: options.stored, context, fetchImpl });
  const scopeSet = new Set<string>([
    ...(options.scope ?? options.challenge.scope ?? (prm.scopes_supported ?? []).join(' ')).split(' ').filter(Boolean),
    ...(options.scope ? (options.stored?.scopes ?? []) : []),
  ]);
  const scope = scopeSet.size > 0 ? [...scopeSet].join(' ') : undefined;
  const pkce = createPkcePair();
  const state = randomBytes(32).toString('base64url');
  const authUrl = buildAuthorizationUrl(meta, { clientId: client.clientId, redirectUri, challenge: pkce.challenge, state, resource, scope });
  let result: Awaited<ReturnType<typeof context.oauth>>;
  try {
    result = await context.oauth({ serviceName: 'MCP server', expectedState: state, port, authorizationUrl: () => authUrl });
  } catch (err) {
    // A pasted address that is not a redirect URL is a failed sign-in, like a refused one.
    if (err instanceof CliError && err.code === 'INVALID_PARAMS') throw new CliError('AUTH_FAILED', err.message, err.suggestion);
    throw err;
  }
  // A bare pasted code carries neither state nor iss, so it cannot be checked: the whole redirect URL is required.
  if (result.state !== state) throw new CliError('AUTH_FAILED', 'The pasted value is not the full redirect URL (no matching state)', 'Copy the whole address bar contents, starting with http://');
  checkIssuer(meta, result.iss);
  const tokens = await tokenRequest(meta.token_endpoint, {
    grant_type: 'authorization_code',
    code: result.code,
    redirect_uri: redirectUri,
    code_verifier: pkce.verifier,
    resource,
  }, client, fetchImpl);
  return applyTokens({
    v: 1,
    auth: 'oauth',
    issuer: meta.issuer,
    resource,
    tokenEndpoint: meta.token_endpoint,
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    clientRegistration: client.registration,
    redirectUri,
    scopes: scope ? scope.split(' ') : undefined,
    headers: options.stored?.headers,
    allowTools: options.stored?.allowTools,
  }, tokens);
}

async function portFree(port: number): Promise<boolean> {
  try {
    const server = Bun.serve({ port, hostname: 'localhost', fetch: () => new Response('') });
    server.stop(true);
    return true;
  } catch {
    return false;
  }
}

/** Refresh grant with resource; a rotated refresh token replaces the old one. */
export async function refreshOAuth(creds: McpCredentials, fetchImpl: typeof fetch = fetch): Promise<McpCredentials> {
  if (!creds.refreshToken || !creds.tokenEndpoint || !creds.clientId) {
    throw new CliError('TOKEN_EXPIRED', 'This MCP profile cannot refresh its token', 'Run: agentio mcp profile reauth <cmd>');
  }
  const tokens = await tokenRequest(creds.tokenEndpoint, {
    grant_type: 'refresh_token',
    refresh_token: creds.refreshToken,
    ...(creds.resource ? { resource: creds.resource } : {}),
  }, { clientId: creds.clientId, clientSecret: creds.clientSecret }, fetchImpl);
  return applyTokens(creds, tokens);
}

export function hashOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
