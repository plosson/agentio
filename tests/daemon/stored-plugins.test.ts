import { required } from '../../src/utils/required';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { withTempVault } from '../helpers/vault';
import type { McpCredentials, McpServerEntry } from '../../src/plugins/mcp/types';

// Only the token exchange is replaced; bun's module mocks are process-wide.
const refreshOAuth = mock(async (creds: McpCredentials) => ({ ...creds, accessToken: 'at-new', refreshToken: 'rt-rotated', expiresAt: Date.now() + 3_600_000 }));
const realOAuth = await import('../../src/plugins/mcp/oauth');
mock.module('../../src/plugins/mcp/oauth', () => ({ ...realOAuth, refreshOAuth }));

const { lockVault, unlockVault } = await import('../../src/vault/vault');
const { updateConfig } = await import('../../src/config/config-manager');
const { activatePluginRegistry, DEFAULT_PLUGIN_REGISTRY, findServicePlugin, getPluginRegistry, setStoredPlugins } = await import('../../src/plugins/registry');
const { mcpPluginsFrom } = await import('../../src/plugins/mcp/loader');
const { followStoredMcpDefinitions } = await import('../../src/daemon/stored-plugins');
const { findCredentialLifecycle } = await import('../../src/plugins/credential-lifecycles');
const { createRequestHandler } = await import('../../src/daemon/api');
const { createApiKey } = await import('../../src/auth/api-keys');
const { v1AuthLimiter, v1KeyLimiter } = await import('../../src/daemon/routes-v1');

const PASSPHRASE = 'hub-passphrase-123';
const HOUR = 3_600_000;

function entry(displayName: string): McpServerEntry {
  return {
    v: 1,
    url: 'https://mcp.example/mcp',
    displayName,
    catalog: { fetchedAt: '2026-12-01T00:00:00.000Z', fromProfile: 'team', hash: 'h', tools: [{ name: 'search', slug: 'search', inputSchema: { type: 'object' }, access: 'read' }] },
  };
}

const oauth = (expiresAt: number) => ({
  v: 1 as const, auth: 'oauth' as const, accessToken: 'at-old', refreshToken: 'rt-secret', clientId: 'cid', clientSecret: 'cs-secret',
  tokenEndpoint: 'https://auth.example/token', expiresAt,
});

withTempVault('agentio-stored-plugins-', () => ({
  passphrase: PASSPHRASE,
  config: { profiles: { linear: [{ name: 'team' }], bearer: [{ name: 'ci' }] }, mcp: { linear: entry('Linear'), bearer: entry('Static') } },
  credentials: {
    linear: { team: oauth(Date.now() + HOUR) },
    bearer: { ci: { v: 1, auth: 'bearer', bearerToken: 'bt-static' } },
  },
}));

let unfollow: () => void = () => {};

beforeEach(() => {
  activatePluginRegistry(DEFAULT_PLUGIN_REGISTRY);
  // Daemon posture: locked at start, the follower installed before any unlock.
  delete process.env.AGENTIO_PASSPHRASE;
  lockVault();
  unfollow = followStoredMcpDefinitions();
  refreshOAuth.mockClear();
  v1AuthLimiter.reset();
  v1KeyLimiter.reset();
});

afterEach(() => {
  unfollow();
  activatePluginRegistry(DEFAULT_PLUGIN_REGISTRY);
});

describe('stored plugins in the registry', () => {
  test('a stored plugin never replaces a base one', () => {
    setStoredPlugins(mcpPluginsFrom({ gmail: entry('Fake Gmail'), linear: entry('Linear') }));
    expect(required(findServicePlugin('gmail')).displayName).not.toBe('Fake Gmail');
    expect(required(findServicePlugin('linear')).displayName).toBe('Linear');
  });

  test('a stored plugin that fails validation is left out, and the others stay', () => {
    const [good] = mcpPluginsFrom({ linear: entry('Linear') });
    setStoredPlugins([{ ...good, id: 'Bad Id' }, { ...good, id: 'profile' }, good]);
    expect(getPluginRegistry().plugins.filter((p) => p.id === 'linear')).toHaveLength(1);
    expect(getPluginRegistry().find('Bad Id')).toBeUndefined();
  });

  test('each call replaces the previous set, and an empty one restores the base', () => {
    setStoredPlugins(mcpPluginsFrom({ linear: entry('Linear') }));
    setStoredPlugins(mcpPluginsFrom({ bearer: entry('Static') }));
    expect(findServicePlugin('linear')).toBeUndefined();
    setStoredPlugins([]);
    expect(getPluginRegistry()).toBe(DEFAULT_PLUGIN_REGISTRY);
  });

  test('activating a base registry drops stored plugins', () => {
    setStoredPlugins(mcpPluginsFrom({ linear: entry('Linear') }));
    activatePluginRegistry(DEFAULT_PLUGIN_REGISTRY);
    expect(findServicePlugin('linear')).toBeUndefined();
  });
});

describe('a hub that starts locked', () => {
  test('knows no MCP server until it unlocks, then knows each one and its refresh', async () => {
    expect(findServicePlugin('linear')).toBeUndefined();
    await unlockVault(PASSPHRASE);
    expect(required(findServicePlugin('linear')).displayName).toBe('Linear');
    expect(findCredentialLifecycle('linear')).toBeDefined();
  });

  test('follows adds, changes and removes made after the unlock', async () => {
    await unlockVault(PASSPHRASE);
    await updateConfig((config) => {
      required(config.mcp).notion = entry('Notion');
      // `docs` is an agentio command: the registry refuses it rather than fail.
      required(config.mcp).docs = entry('Docs');
      required(config.mcp).linear = entry('Linear (renamed)');
      delete required(config.mcp).bearer;
    });
    expect(required(findServicePlugin('notion')).displayName).toBe('Notion');
    expect(findServicePlugin('docs')).toBeUndefined();
    expect(required(findServicePlugin('linear')).displayName).toBe('Linear (renamed)');
    expect(findServicePlugin('bearer')).toBeUndefined();
  });

  test('a write that leaves the definitions alone does not rebuild the registry', async () => {
    await unlockVault(PASSPHRASE);
    const before = getPluginRegistry();
    await updateConfig((config) => { required(config.profiles.linear).push({ name: 'second' }); });
    expect(getPluginRegistry()).toBe(before);
  });

  test('a stopped follower changes nothing more', async () => {
    unfollow();
    await unlockVault(PASSPHRASE);
    expect(findServicePlugin('linear')).toBeUndefined();
  });
});

describe('MCP credentials handed to a remote machine', () => {
  const handle = createRequestHandler({ version: 'test' });
  const peer = { requestIP: () => ({ address: '10.0.0.5' }) };
  const credentials = async (path: string, token: string) => {
    const res = await handle(new Request(`http://hub${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}` } }), peer);
    const answer = await res.json() as { credentials: Record<string, unknown> };
    return { status: res.status, body: answer.credentials };
  };

  test('carry the access token, never what would let the machine refresh on its own', async () => {
    await unlockVault(PASSPHRASE);
    const { token } = await createApiKey({ name: 'k', allowedProfiles: '*', readOnly: false }, 'https://hub');
    const { status, body } = await credentials('/v1/profiles/linear/team/credentials', token);
    expect(status).toBe(200);
    expect(body.accessToken).toBe('at-old');
    expect(body).not.toHaveProperty('refreshToken');
    expect(body).not.toHaveProperty('clientSecret');
    expect(refreshOAuth).not.toHaveBeenCalled();
  });

  test('a static bearer token is handed over whole', async () => {
    await unlockVault(PASSPHRASE);
    const { token } = await createApiKey({ name: 'k', allowedProfiles: '*', readOnly: false }, 'https://hub');
    expect((await credentials('/v1/profiles/bearer/ci/credentials', token)).body.bearerToken).toBe('bt-static');
  });

  test('an expiring OAuth token is renewed by the hub, which keeps the rotated refresh token', async () => {
    await unlockVault(PASSPHRASE);
    process.env.AGENTIO_PASSPHRASE = PASSPHRASE;
    const { setCredentials, getCredentials } = await import('../../src/auth/token-store');
    await setCredentials('linear', 'team', oauth(Date.now() + 60_000));
    const { token } = await createApiKey({ name: 'k', allowedProfiles: '*', readOnly: false }, 'https://hub');
    const { body } = await credentials('/v1/profiles/linear/team/credentials', token);
    expect(refreshOAuth).toHaveBeenCalledTimes(1);
    expect(body.accessToken).toBe('at-new');
    expect(body).not.toHaveProperty('refreshToken');
    expect(required((await getCredentials<McpCredentials>('linear', 'team'))).refreshToken).toBe('rt-rotated');
  });
});

describe('an MCP profile left unused for weeks', () => {
  test('is renewed by the hub\'s keepalive pass, with no request from anyone', async () => {
    const { runRefreshPass } = await import('../../src/daemon/keepalive');
    const { setCredentials, getCredentials } = await import('../../src/auth/token-store');
    await unlockVault(PASSPHRASE);
    process.env.AGENTIO_PASSPHRASE = PASSPHRASE;
    // Its access token expired long ago; only the refresh token is left.
    await setCredentials('linear', 'team', oauth(Date.now() - 30 * 24 * HOUR));
    const pass = await runRefreshPass();
    expect(refreshOAuth).toHaveBeenCalledTimes(1);
    expect(pass.failed).toBe(0);
    const renewed = required((await getCredentials<McpCredentials>('linear', 'team')));
    expect(renewed.accessToken).toBe('at-new');
    expect(renewed.refreshToken).toBe('rt-rotated');
    expect(required(renewed.expiresAt)).toBeGreaterThan(Date.now());
  });

  test('a hub that never knew its MCP servers could not have renewed it', async () => {
    const { runRefreshPass } = await import('../../src/daemon/keepalive');
    const { setCredentials } = await import('../../src/auth/token-store');
    unfollow();
    await unlockVault(PASSPHRASE);
    process.env.AGENTIO_PASSPHRASE = PASSPHRASE;
    await setCredentials('linear', 'team', oauth(Date.now() - 30 * 24 * HOUR));
    await runRefreshPass();
    expect(refreshOAuth).not.toHaveBeenCalled();
  });
});
