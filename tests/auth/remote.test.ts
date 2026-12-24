import { required } from '../../src/utils/required';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { encodeToken } from '../../src/auth/token';
import { clearRemoteToken, dispositionFileName, hub, isRemoteMode, NO_STORED_CREDENTIALS, remoteDeleteProfile, remoteProfiles, remoteSaveProfile, remoteToken, resetRemoteCache, saveRemoteToken, tokenFilePath } from '../../src/auth/remote';
import { CliError } from '../../src/utils/errors';
import { getCredentials, setCredentials } from '../../src/auth/token-store';
import { isProfileReadOnly, listProfileRefs, loadConfig, resolveProfile } from '../../src/config/config-manager';
import { enforceWriteAccess } from '../../src/utils/read-only';
import { getFreshCredentials } from '../../src/auth/refresh';
import { resetUsageContext, setUsageCommand } from '../../src/usage/context';
import { USAGE_HEADERS } from '../../src/usage/event';

/**
 * The client side of remote mode against a scripted hub. The real hub is
 * exercised in-process by routes-v1.test.ts and end to end, with the CLI as a
 * subprocess, by commands/remote-mode.test.ts; this file covers the mapping
 * from hub responses to what the local code sees.
 */

type Scripted = { status: number; body: unknown };
let script: Record<string, Scripted> = {};
let hits: string[] = [];
let headersSeen: Headers[] = [];
let bodies: Record<string, Record<string, unknown>> = {};
let server: ReturnType<typeof Bun.serve>;
let url = '';
// Remote mode falls back to ~/.config/agentio/token, so the real HOME must stay out of reach.
let home = '';
let savedHome: string | undefined;

const PROFILES = [
  { service: 'gdrive', name: 'docs', readOnly: false, hasCredentials: true },
  { service: 'gmail', name: 'work', readOnly: true, hasCredentials: true, description: 'Work mail' },
  { service: 'gmail', name: 'home', readOnly: false, hasCredentials: false },
];

beforeAll(async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  savedHome = process.env.HOME;
  home = await mkdtemp(`${tmpdir()}/agentio-remote-test-`);
  process.env.HOME = home;
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      headersSeen.push(req.headers);
      const key = `${req.method} ${new URL(req.url).pathname}`;
      hits.push(key);
      const text = await req.text();
      if (text) bodies[key] = JSON.parse(text);
      if (!req.headers.get('authorization')?.startsWith('Bearer agio1.')) {
        return new Response(JSON.stringify({ error: 'no bearer', code: 'AUTH_FAILED' }), { status: 401 });
      }
      const hit = script[key] ?? { status: 404, body: { error: 'unscripted', code: 'PROFILE_NOT_FOUND' } };
      return new Response(JSON.stringify(hit.body), { status: hit.status, headers: { 'content-type': 'application/json' } });
    },
  });
  url = `http://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  server.stop(true);
  process.env.HOME = savedHome;
  const { rm } = await import('node:fs/promises');
  await rm(home, { recursive: true, force: true });
});

beforeEach(() => {
  hits = [];
  headersSeen = [];
  bodies = {};
  resetUsageContext();
  script = { 'GET /v1/profiles': { status: 200, body: { profiles: PROFILES } } };
  process.env.AGENTIO_TOKEN = encodeToken({ url, kid: 'kid', secret: 'secret' });
  resetRemoteCache();
});

afterEach(() => {
  delete process.env.AGENTIO_TOKEN;
  resetRemoteCache();
});

describe('a hub that does not know the service', () => {
  test('explains the version mismatch instead of passing on a bare "Not found"', async () => {
    // A hub predating a service has no route for it, so its router falls
    // through to the generic 404. Relaying that verbatim told the user nothing
    // — not that remote mode was in play, nor which hub, nor what was wrong.
    script['PUT /v1/profiles/falco/acme'] = { status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } };

    const error = (await remoteSaveProfile('falco' as never, 'acme', { token: 'x' }, {}).catch((e) => e)) as CliError;

    expect(error).toBeInstanceOf(CliError);
    expect(error.code).toBe('CONFIG_ERROR');
    expect(error.message).toContain('does not know the service "falco"');
    expect(error.message).toContain(url);
    expect(error.suggestion).toContain('older agentio');
  });

  test('leaves a 404 on other methods alone, so a missing profile stays a missing profile', async () => {
    // remoteDeleteProfile reads a 404 as "already gone"; re-coding it would
    // turn an idempotent delete into a hard failure.
    script['DELETE /v1/profiles/gmail/gone'] = { status: 404, body: { error: 'Not found', code: 'PROFILE_NOT_FOUND' } };

    expect(await remoteDeleteProfile('gmail', 'gone')).toBe('absent');
  });

  test('keeps a real hub refusal on a PUT rather than blaming the hub version', async () => {
    script['PUT /v1/profiles/gmail/work'] = {
      status: 403,
      body: { error: 'this key may not manage profiles', code: 'PERMISSION_DENIED' },
    };

    const error = (await remoteSaveProfile('gmail', 'work', { token: 'x' }, {}).catch((e) => e)) as CliError;

    expect(error.code).toBe('PERMISSION_DENIED');
    expect(error.message).toContain('may not manage profiles');
  });
});

describe('remote mode', () => {
  test('falls back to the token file, and the env var wins over it', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { statSync } = await import('node:fs');
    const home = await mkdtemp(`${tmpdir()}/agentio-token-test-`);
    const savedHome = process.env.HOME;
    process.env.HOME = home;
    delete process.env.AGENTIO_TOKEN;
    resetRemoteCache();
    try {
      expect(isRemoteMode()).toBe(false);
      const fileToken = encodeToken({ url: 'https://file.example', kid: 'f', secret: 's' });
      const path = await saveRemoteToken(fileToken);
      expect(path).toBe(tokenFilePath());
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(isRemoteMode()).toBe(true);
      expect(remoteToken()).toBe(fileToken);
      expect(hub().url).toBe('https://file.example');

      process.env.AGENTIO_TOKEN = encodeToken({ url: 'https://env.example', kid: 'e', secret: 's' });
      resetRemoteCache();
      expect(hub().url).toBe('https://env.example');
      delete process.env.AGENTIO_TOKEN;
      resetRemoteCache();

      expect(await clearRemoteToken()).toBe(true);
      expect(await clearRemoteToken()).toBe(false);
      expect(isRemoteMode()).toBe(false);
    } finally {
      process.env.HOME = savedHome;
      resetRemoteCache();
      await rm(home, { recursive: true, force: true });
    }
  });

  test('a description the hub sends that is not a non-empty string is dropped', async () => {
    script['GET /v1/profiles'] = { status: 200, body: { profiles: [
      { service: 'gmail', name: 'a', readOnly: false, hasCredentials: true, description: 42 },
      { service: 'gmail', name: 'b', readOnly: false, hasCredentials: true, description: '' },
      { service: 'gmail', name: 'c', readOnly: false, hasCredentials: true, description: { text: 'x' } },
    ] } };
    resetRemoteCache();
    const refs = await listProfileRefs();
    expect(refs.map((r) => r.description)).toEqual([undefined, undefined, undefined]);
  });

  test('is on exactly when AGENTIO_TOKEN is set', () => {
    expect(isRemoteMode()).toBe(true);
    delete process.env.AGENTIO_TOKEN;
    expect(isRemoteMode()).toBe(false);
  });

  test('profile reads come from the hub, once per process, and carry the effective read-only flag', async () => {
    expect(await listProfileRefs()).toEqual([
      { service: 'gdrive', name: 'docs' },
      { service: 'gmail', name: 'work', readOnly: true, description: 'Work mail' },
      { service: 'gmail', name: 'home' },
    ]);
    expect(await resolveProfile('gdrive')).toEqual({ profile: 'docs', readOnly: undefined });
    expect(await resolveProfile('gmail')).toEqual({ profile: null, error: 'multiple', names: ['work', 'home'] });
    expect(await resolveProfile('gmail', 'work')).toEqual({ profile: 'work', readOnly: true });
    expect(await resolveProfile('slack')).toEqual({ profile: null, error: 'none' });
    expect(await isProfileReadOnly('gmail', 'work')).toBe(true);
    await expect(enforceWriteAccess('gmail', 'work', 'send')).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      suggestion: expect.stringContaining('vault hub'),
    });
    expect(hits.filter((h) => h.startsWith('GET /v1/profiles'))).toHaveLength(1);
  });

  test('credentials are one POST per profile; nothing stored is null, an unknown profile is not', async () => {
    script['POST /v1/profiles/gdrive/docs/credentials'] = { status: 200, body: { credentials: { accessToken: 'at' } } };
    script['POST /v1/profiles/gmail/home/credentials'] = { status: 404, body: { error: 'No credentials stored', code: 'NOT_FOUND' } };
    expect(await getCredentials<{ accessToken: string }>('gdrive', 'docs')).toEqual({ accessToken: 'at' });
    expect(await getCredentials('gmail', 'home')).toBeNull();
    await expect(getCredentials('slack', 'nope')).rejects.toMatchObject({ code: 'PROFILE_NOT_FOUND' });
  });

  describe('credentials the hub holds but cannot hand out', () => {
    const NOT_INSTALLED = { status: 404, body: { error: 'Plugin "kite" is not installed on this hub', code: 'NOT_FOUND', suggestion: 'Update the hub to an agentio version that includes this plugin' } };

    test('a command that needs them gets the hub\'s reason, not "run profile add"', async () => {
      script['POST /v1/profiles/gmail/work/credentials'] = NOT_INSTALLED;
      const error = (await getFreshCredentials('gmail', 'work').catch((e) => e)) as CliError;
      expect(error).toBeInstanceOf(CliError);
      expect(error.code).toBe('NOT_FOUND');
      expect(error.message).toContain(url);
      expect(error.message).toContain('is not installed on this hub');
      expect(error.suggestion).toBe('Update the hub to an agentio version that includes this plugin');
      expect(`${error.message} ${error.suggestion}`).not.toContain('profile add');
    });

    test('a session\'s credentials that never leave the daemon are explained the same way', async () => {
      script['POST /v1/profiles/gmail/work/credentials'] = { status: 404, body: { error: 'whatsapp credentials never leave the daemon', code: 'NOT_FOUND' } };
      await expect(getFreshCredentials('gmail', 'work')).rejects.toMatchObject({ code: 'NOT_FOUND', message: expect.stringContaining('never leave the daemon') });
    });

    test('nothing stored is still "run profile add"', async () => {
      script['POST /v1/profiles/gmail/home/credentials'] = { status: 404, body: { error: `${NO_STORED_CREDENTIALS} for gmail/home`, code: 'NOT_FOUND' } };
      await expect(getFreshCredentials('gmail', 'home')).rejects.toMatchObject({
        code: 'AUTH_FAILED',
        suggestion: expect.stringContaining('agentio gmail profile add'),
      });
    });

    test('the wording must lead the message; mentioning it later is not "nothing stored"', async () => {
      script['POST /v1/profiles/gmail/work/credentials'] = { status: 404, body: { error: `Plugin broken: ${NO_STORED_CREDENTIALS} is not the reason`, code: 'NOT_FOUND' } };
      await expect(getFreshCredentials('gmail', 'work')).rejects.toMatchObject({ code: 'NOT_FOUND', message: expect.stringContaining('Plugin broken') });
    });

    test('a lenient read, such as profile list, still answers null and does not fail', async () => {
      script['POST /v1/profiles/gmail/work/credentials'] = NOT_INSTALLED;
      expect(await getCredentials('gmail', 'work')).toBeNull();
    });

    test('other errors are unchanged by strict reads', async () => {
      script['POST /v1/profiles/gmail/work/credentials'] = { status: 403, body: { error: 'This token is not allowed to use gmail/work', code: 'PERMISSION_DENIED' } };
      await expect(getCredentials('gmail', 'work', { strict: true })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      await expect(getCredentials('slack', 'nope', { strict: true })).rejects.toMatchObject({ code: 'PROFILE_NOT_FOUND' });
    });
  });

  test('the hub\'s own code and suggestion survive the hop', async () => {
    script['POST /v1/profiles/gmail/work/credentials'] = { status: 400, body: { error: 'bad', code: 'INVALID_PARAMS', suggestion: 'fix it' } };
    await expect(getCredentials('gmail', 'work')).rejects.toMatchObject({ code: 'INVALID_PARAMS', message: 'bad', suggestion: 'fix it' });
  });

  test.each([
    [401, { error: 'Invalid or missing token', code: 'AUTH_FAILED' }, 'AUTH_FAILED', /rejected this token/],
    [403, { error: 'This token is not allowed to use gmail/work', code: 'PERMISSION_DENIED' }, 'PERMISSION_DENIED', /not allowed/],
    [409, { error: 'Token refresh failed', code: 'TOKEN_EXPIRED' }, 'TOKEN_EXPIRED', /Re-authentication is needed on the vault host/],
    [429, { error: 'Too many attempts', code: 'RATE_LIMITED' }, 'RATE_LIMITED', /Too many/],
    [503, { error: 'Vault is locked on the hub', code: 'VAULT_LOCKED' }, 'CONFIG_ERROR', /locked on the hub/],
    [500, { error: 'boom' }, 'API_ERROR', /boom/],
    [502, {}, 'API_ERROR', /HTTP 502/],
  ])('hub status %i becomes %s', async (status, body, code, message) => {
    script['POST /v1/profiles/gmail/work/credentials'] = { status, body };
    await expect(getCredentials('gmail', 'work')).rejects.toMatchObject({ code, message: expect.stringMatching(message) });
  });

  test('an unreachable hub is NETWORK_ERROR naming the hub', async () => {
    process.env.AGENTIO_TOKEN = encodeToken({ url: 'http://127.0.0.1:1', kid: 'kid', secret: 's' });
    resetRemoteCache();
    await expect(remoteProfiles()).rejects.toMatchObject({ code: 'NETWORK_ERROR', message: expect.stringContaining('127.0.0.1:1') });
  });

  test('a malformed token fails before any request', async () => {
    process.env.AGENTIO_TOKEN = 'not-a-token';
    resetRemoteCache();
    await expect(getCredentials('gdrive', 'docs')).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    expect(hits).toHaveLength(0);
  });

  test('writes and raw config reads are refused with a pointer to the hub', async () => {
    await expect(setCredentials('gdrive', 'docs', {})).rejects.toMatchObject({
      code: 'CONFIG_ERROR', suggestion: expect.stringContaining(url),
    });
    await expect(loadConfig()).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    expect(hits).toHaveLength(0);
  });
});

describe('usage headers', () => {
  test('a credential request names the command, host and version, never the arguments', async () => {
    script['POST /v1/profiles/gmail/work/credentials'] = { status: 200, body: { credentials: { access_token: 'x' } } };
    setUsageCommand(['gmail', 'send']);
    await getCredentials('gmail', 'work');
    const sent = required(headersSeen.at(-1));
    expect(sent.get(USAGE_HEADERS.command)).toBe('gmail send');
    expect(sent.get(USAGE_HEADERS.host)).toBeTruthy();
    expect(sent.get(USAGE_HEADERS.version)).toMatch(/^\d+\.\d+\.\d+/);
  });

  test('outside a command the command header is left out, not sent empty', async () => {
    script['POST /v1/profiles/gmail/work/credentials'] = { status: 200, body: { credentials: { access_token: 'x' } } };
    await getCredentials('gmail', 'work');
    expect(required(headersSeen.at(-1)).has(USAGE_HEADERS.command)).toBe(false);
  });

  test('the listing request carries no usage headers', async () => {
    await remoteProfiles();
    expect(required(headersSeen.at(-1)).has(USAGE_HEADERS.host)).toBe(false);
  });
});

describe('file names from a hub', () => {
  test('the encoded form is preferred, the plain one is read too, and none is undefined', () => {
    expect(dispositionFileName(`attachment; filename*=UTF-8''%C3%A9t%C3%A9%202026.jpg`)).toBe('été 2026.jpg');
    expect(dispositionFileName('attachment; filename="photo.jpg"')).toBe('photo.jpg');
    expect(dispositionFileName(`attachment; filename*=UTF-8''%E0%A4%A; filename="plain.bin"`)).toBe('plain.bin');
    expect(dispositionFileName('attachment')).toBeUndefined();
    expect(dispositionFileName(null)).toBeUndefined();
  });
});

describe('MCP definitions from a hub', () => {
  const definition = (tools: string[]) => ({
    v: 1,
    url: 'https://mcp.example/mcp',
    displayName: 'Example',
    catalog: {
      fetchedAt: '2026-12-01T00:00:00.000Z',
      fromProfile: 'team',
      hash: 'h',
      tools: tools.map((name) => ({ name, slug: name, inputSchema: { type: 'object' }, access: 'read' })),
    },
  });
  const listingWith = (services: unknown) => ({ status: 200, body: { profiles: PROFILES, services } });
  const served = (hash: string, tools: string[]) => ({ status: 200, body: { kind: 'mcp', hash, definition: definition(tools) } });
  const fetches = () => hits.filter((h) => h.startsWith('GET /v1/services/'));
  /** A new CLI process: the listing is fetched again, the disk copy stays. */
  const nextRun = () => { hits = []; resetRemoteCache(); };

  beforeEach(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(`${home}/.config/agentio/cache`, { recursive: true, force: true });
  });

  test('a hub older than definitions yields none, and is not asked for any', async () => {
    const { remoteMcpDefinitions } = await import('../../src/auth/remote');
    expect(await remoteMcpDefinitions()).toEqual({});
    expect(fetches()).toEqual([]);
  });

  test('each definition is fetched once, then read from the local copy while the hash holds', async () => {
    const { remoteMcpDefinitions } = await import('../../src/auth/remote');
    script['GET /v1/profiles'] = listingWith([{ id: 'linear', kind: 'mcp', hash: 'h1' }]);
    script['GET /v1/services/linear'] = served('h1', ['search']);
    expect(Object.keys(await remoteMcpDefinitions())).toEqual(['linear']);
    expect(fetches()).toEqual(['GET /v1/services/linear']);

    nextRun();
    script['GET /v1/services/linear'] = { status: 500, body: { error: 'must not be asked' } };
    expect((await remoteMcpDefinitions()).linear.catalog.tools.map((t) => t.name)).toEqual(['search']);
    expect(fetches()).toEqual([]);
  });

  test('a new hash means a new tool list, fetched again', async () => {
    const { remoteMcpDefinitions } = await import('../../src/auth/remote');
    script['GET /v1/profiles'] = listingWith([{ id: 'linear', kind: 'mcp', hash: 'h1' }]);
    script['GET /v1/services/linear'] = served('h1', ['search']);
    await remoteMcpDefinitions();

    nextRun();
    script['GET /v1/profiles'] = listingWith([{ id: 'linear', kind: 'mcp', hash: 'h2' }]);
    script['GET /v1/services/linear'] = served('h2', ['search', 'create']);
    expect((await remoteMcpDefinitions()).linear.catalog.tools.map((t) => t.name)).toEqual(['search', 'create']);
    expect(fetches()).toEqual(['GET /v1/services/linear']);
  });

  test('a corrupt local copy is fetched again, not trusted', async () => {
    const { remoteMcpDefinitions } = await import('../../src/auth/remote');
    const { pluginCachePath } = await import('../../src/config/plugin-cache');
    const { mkdir, writeFile } = await import('node:fs/promises');
    const { dirname } = await import('node:path');
    const path = pluginCachePath('mcp', url, 'linear');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '{"hash":"h1"');
    script['GET /v1/profiles'] = listingWith([{ id: 'linear', kind: 'mcp', hash: 'h1' }]);
    script['GET /v1/services/linear'] = served('h1', ['search']);
    expect(Object.keys(await remoteMcpDefinitions())).toEqual(['linear']);
    expect(fetches()).toEqual(['GET /v1/services/linear']);
  });

  test('a copy with the right hash but no definition is fetched again', async () => {
    const { remoteMcpDefinitions } = await import('../../src/auth/remote');
    const { writePluginCache } = await import('../../src/config/plugin-cache');
    await writePluginCache('mcp', url, 'linear', { kind: 'mcp', hash: 'h1' });
    script['GET /v1/profiles'] = listingWith([{ id: 'linear', kind: 'mcp', hash: 'h1' }]);
    script['GET /v1/services/linear'] = served('h1', ['search']);
    expect(Object.keys(await remoteMcpDefinitions())).toEqual(['linear']);
    expect(fetches()).toEqual(['GET /v1/services/linear']);
  });

  test('a failed fetch falls back to the previous copy, and fails only when there is none', async () => {
    const { remoteMcpDefinitions } = await import('../../src/auth/remote');
    script['GET /v1/profiles'] = listingWith([{ id: 'linear', kind: 'mcp', hash: 'h1' }]);
    script['GET /v1/services/linear'] = { status: 500, body: { error: 'boom', code: 'API_ERROR' } };
    await expect(remoteMcpDefinitions()).rejects.toThrow('boom');

    nextRun();
    script['GET /v1/services/linear'] = served('h1', ['search']);
    await remoteMcpDefinitions();

    nextRun();
    script['GET /v1/profiles'] = listingWith([{ id: 'linear', kind: 'mcp', hash: 'h2' }]);
    script['GET /v1/services/linear'] = { status: 500, body: { error: 'boom', code: 'API_ERROR' } };
    expect((await remoteMcpDefinitions()).linear.catalog.tools.map((t) => t.name)).toEqual(['search']);
  });

  test('ids that are not command names, and kinds this CLI does not know, are skipped before any fetch', async () => {
    const { remoteMcpDefinitions } = await import('../../src/auth/remote');
    script['GET /v1/profiles'] = listingWith([
      { id: '../../evil', kind: 'mcp', hash: 'x' },
      { id: 'Upper', kind: 'mcp', hash: 'x' },
      { id: 'future', kind: 'openapi', hash: 'x' },
    ]);
    expect(await remoteMcpDefinitions()).toEqual({});
    expect(fetches()).toEqual([]);
  });

  test('the CLI loads remote definitions as commands, never over a built-in', async () => {
    const { loadMcpPlugins } = await import('../../src/plugins/mcp/loader');
    script['GET /v1/profiles'] = listingWith([{ id: 'linear', kind: 'mcp', hash: 'h1' }, { id: 'gmail', kind: 'mcp', hash: 'h1' }]);
    script['GET /v1/services/linear'] = served('h1', ['search']);
    script['GET /v1/services/gmail'] = served('h1', ['search']);
    expect((await loadMcpPlugins(new Set(['gmail']))).map((p) => p.id)).toEqual(['linear']);
  });

  test('an unreachable or refusing hub leaves the CLI usable, with no MCP commands', async () => {
    const { loadMcpPlugins } = await import('../../src/plugins/mcp/loader');
    script['GET /v1/profiles'] = { status: 401, body: { error: 'revoked', code: 'AUTH_FAILED' } };
    expect(await loadMcpPlugins(new Set())).toEqual([]);
    nextRun();
    process.env.AGENTIO_TOKEN = encodeToken({ url: 'http://127.0.0.1:1', kid: 'kid', secret: 'secret' });
    resetRemoteCache();
    expect(await loadMcpPlugins(new Set())).toEqual([]);
  });
});

describe('changing MCP definitions on a hub', () => {
  const definition = (tools: string[]) => ({
    v: 1 as const,
    url: 'https://mcp.example/mcp',
    displayName: 'Example',
    catalog: { fetchedAt: '2026-12-01T00:00:00.000Z', fromProfile: 'team', hash: 'h', tools: tools.map((name) => ({ name, slug: name, inputSchema: { type: 'object' }, access: 'read' as const })) },
  });

  beforeEach(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(`${home}/.config/agentio/cache`, { recursive: true, force: true });
  });

  test('a new name is sent as new; a known one with the hash it was read at', async () => {
    const { saveMcpDefinition } = await import('../../src/config/config-manager');
    script['GET /v1/services/fresh'] = { status: 404, body: { error: 'No service definition', code: 'NOT_FOUND' } };
    script['PUT /v1/services/fresh'] = { status: 201, body: { hash: 'n1' } };
    let seen: unknown = 'unset';
    await saveMcpDefinition('fresh', (current) => { seen = current; return { entry: definition(['a']), result: null }; });
    expect(seen).toBeUndefined();
    expect(bodies['PUT /v1/services/fresh']).toMatchObject({ kind: 'mcp', ifHash: null, definition: { url: 'https://mcp.example/mcp' } });

    script['GET /v1/services/linear'] = { status: 200, body: { kind: 'mcp', hash: 'h1', definition: definition(['a']) } };
    script['PUT /v1/services/linear'] = { status: 200, body: { hash: 'h2' } };
    await saveMcpDefinition('linear', (current) => { seen = current; return { entry: definition(['a', 'b']), result: null }; });
    expect((seen as { catalog: { tools: unknown[] } }).catalog.tools).toHaveLength(1);
    expect(bodies['PUT /v1/services/linear'].ifHash).toBe('h1');
  });

  test('after a save, the local copy is already current: the next run fetches nothing', async () => {
    const { saveMcpDefinition } = await import('../../src/config/config-manager');
    const { remoteMcpDefinitions } = await import('../../src/auth/remote');
    script['GET /v1/services/linear'] = { status: 200, body: { kind: 'mcp', hash: 'h1', definition: definition(['a']) } };
    script['PUT /v1/services/linear'] = { status: 200, body: { hash: 'h2' } };
    await saveMcpDefinition('linear', () => ({ entry: definition(['a', 'b']), result: null }));

    hits = [];
    resetRemoteCache();
    script['GET /v1/profiles'] = { status: 200, body: { profiles: PROFILES, services: [{ id: 'linear', kind: 'mcp', hash: 'h2' }] } };
    expect((await remoteMcpDefinitions()).linear.catalog.tools.map((t) => t.name)).toEqual(['a', 'b']);
    expect(hits.filter((h) => h.startsWith('GET /v1/services/'))).toEqual([]);
  });

  test('a refused save keeps the hub\'s reason and leaves the local copy alone', async () => {
    const { saveMcpDefinition } = await import('../../src/config/config-manager');
    const { readPluginCache } = await import('../../src/config/plugin-cache');
    script['GET /v1/services/linear'] = { status: 200, body: { kind: 'mcp', hash: 'h1', definition: definition(['a']) } };
    script['PUT /v1/services/linear'] = { status: 400, body: { error: 'linear changed on the hub since it was read', code: 'INVALID_PARAMS', suggestion: 'Run the command again' } };
    const error = await saveMcpDefinition('linear', () => ({ entry: definition(['x']), result: null })).catch((e) => e) as CliError;
    expect(error.code).toBe('INVALID_PARAMS');
    expect(error.message).toContain('changed on the hub');
    expect(await readPluginCache('mcp', url, 'linear')).toBeNull();
  });

  test('a hub older than remote changes says so, instead of a bare "Not found"', async () => {
    const { saveMcpDefinition, removeMcpDefinition } = await import('../../src/config/config-manager');
    script['GET /v1/services/fresh'] = { status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } };
    script['PUT /v1/services/fresh'] = { status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } };
    const error = await saveMcpDefinition('fresh', () => ({ entry: definition(['a']), result: null })).catch((e) => e) as CliError;
    expect(error.code).toBe('CONFIG_ERROR');
    expect(error.message).toContain('cannot change MCP servers from another machine');

    script['DELETE /v1/services/fresh'] = { status: 404, body: { error: 'Not found', code: 'NOT_FOUND' } };
    expect(((await removeMcpDefinition('fresh').catch((e) => e)) as CliError).code).toBe('CONFIG_ERROR');
    // A current hub that has no such server keeps its own answer.
    script['DELETE /v1/services/fresh'] = { status: 404, body: { error: 'No service definition "fresh"', code: 'NOT_FOUND' } };
    expect(((await removeMcpDefinition('fresh').catch((e) => e)) as CliError).code).toBe('NOT_FOUND');
  });
});
