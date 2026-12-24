import { required } from '../../src/utils/required';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withTempVault } from '../helpers/vault';
import { loadVault, lockVault, unlockVault } from '../../src/vault/vault';
import { createApiKey, listApiKeys, revokeApiKey } from '../../src/auth/api-keys';
import { createRequestHandler } from '../../src/daemon/api';
import { encodeToken } from '../../src/auth/token';

/**
 * End to end: the real hub runs in this process on a random port with a seeded
 * vault, and the CLI runs as a subprocess with only AGENTIO_TOKEN and an empty
 * HOME. No vault exists on the client side.
 */

const PASSPHRASE = 'hub-pw-12345';
withTempVault('agentio-remote-hub-', () => ({
  passphrase: PASSPHRASE,
  config: { profiles: { discourse: [{ name: 'alerts' }, { name: 'bare' }], slack: [{ name: 'ops', readOnly: true }], gdrive: [{ name: 'docs' }] } },
  credentials: {
    discourse: { alerts: { botToken: 'bot-secret', channelId: '1' } },
    slack: { ops: { type: 'webhook', webhookUrl: 'https://hooks.slack.com/x' } },
    gdrive: { docs: { accessToken: 'at', refreshToken: 'rt', expiryDate: Date.now() + 3_600_000, tokenType: 'Bearer', email: 'x@y' } },
  },
}));

let server: ReturnType<typeof Bun.serve>;
let clientHome = '';
let token = '';
let url = '';

beforeEach(async () => {
  lockVault();
  await unlockVault(PASSPHRASE);
  const handle = createRequestHandler({ version: 'test' });
  server = Bun.serve({ port: 0, fetch: (req, srv) => handle(req, srv) });
  url = `http://127.0.0.1:${server.port}`;
  token = (await createApiKey({ name: 'agent', allowedProfiles: ['discourse/alerts', 'discourse/bare', 'slack/ops'], readOnly: false }, url)).token;
  clientHome = await mkdtemp(join(tmpdir(), 'agentio-remote-client-'));
});

afterEach(async () => {
  server.stop(true);
  await rm(clientHome, { recursive: true, force: true }).catch(() => {});
});

async function cli(args: string[], extraEnv: Record<string, string> = {}, stdin = '') {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), HOME: clientHome, AGENTIO_TOKEN: token, ...extraEnv };
  delete env.AGENTIO_PASSPHRASE;
  const proc = Bun.spawn(['bun', 'run', 'src/index.ts', ...args], { stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe', env });
  const exitCode = await proc.exited;
  return { exitCode, stdout: await new Response(proc.stdout).text(), stderr: await new Response(proc.stderr).text() };
}

describe('remote mode end to end', () => {
  test('usage is refused: a key must not read the hub owner usage', async () => {
    const res = await cli(['usage']);
    expect(res.exitCode).toBe(3);
    expect(res.stderr).toContain('agentio usage');
  });

  test('doctor still prints its report when the hub cannot be reached', async () => {
    const dead = encodeToken({ url: 'http://127.0.0.1:1', kid: 'kid', secret: 'secret' });
    const res = await cli(['doctor'], { AGENTIO_TOKEN: dead });
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toContain('✗ Hub');
    expect(res.stdout).not.toContain('CLI');
    expect(res.stderr).not.toContain('Error [');
  });

  test('status lists the allowed profiles without a local vault', async () => {
    const res = await cli(['status', '--no-test']);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain(`Hub: ${url}`);
    expect(res.stdout).toContain('discourse');
    expect(res.stdout).toContain('alerts');
    expect(res.stdout).toContain('ops');
    expect(res.stdout).not.toContain('docs');

    const json = await cli(['status', '--no-test', '--json']);
    const parsed = JSON.parse(json.stdout);
    expect(parsed.hub).toBe(url);
    expect(Object.keys(parsed.services).sort()).toEqual(['discourse', 'slack']);
    expect(parsed.services.slack[0].readOnly).toBe(true);
    // The hub says which profiles hold nothing; no credential fetch was needed to know.
    expect(parsed.services.discourse.find((p: { profile: string }) => p.profile === 'bare').status).toBe('no-creds');
  });

  test('profile list works; doctor reports the hub', async () => {
    const list = await cli(['profile', 'list']);
    expect(list.exitCode).toBe(0);
    expect(list.stdout).toContain('alerts');
    expect(list.stdout).toContain('ops [read-only]');

    const doctor = await cli(['doctor']);
    expect(doctor.exitCode).toBe(0);
    expect(doctor.stdout).toContain('✓ Hub');
    expect(doctor.stdout).toContain('3 profile(s)');
  });

  test('a service command resolves its profile and read-only flag through the hub', async () => {
    // slack/ops is read-only on the hub, so a write is refused before any network call.
    const res = await cli(['slack', 'send', 'hello']);
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain('PERMISSION_DENIED');
    expect(res.stderr).toContain('read-only on the vault hub');
  });

  test('owner-only commands are refused with a pointer to the hub', async () => {
    // `profile reauth` is a managed command now (reauth-json.test.ts); the bulk `reauth` stays the owner's.
    for (const args of [['vault', 'export'], ['reauth', '--all'], ['discourse', 'profile', 'update', '--profile', 'bare', '--read-only']]) {
      const res = await cli(args);
      expect(res.exitCode).toBe(3);
      expect(res.stderr).toContain('not available in remote mode');
      expect(res.stderr).toContain(url);
    }
  });

  test('a malformed token refuses an owner-only command with the token error, not a crash', async () => {
    for (const args of [['daemon', 'status'], ['vault', 'status'], ['reauth', '--all']]) {
      const res = await cli(args, { AGENTIO_TOKEN: 'agio1.xx' });
      expect(res.exitCode).toBe(3);
      expect(res.stdout).toBe('');
      expect(res.stderr).toBe('Error [CONFIG_ERROR]: Malformed AGENTIO_TOKEN\nSuggestion: Paste the token exactly as the hub showed it\n');
    }
  });

  test('vault status names the hub and whether the key may manage profiles', async () => {
    const json = await cli(['vault', 'status', '--json']);
    expect(json.exitCode).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({ v: 1, event: 'vault', mode: 'remote', hub: url, tokenSource: 'env', canManageProfiles: false });

    const text = await cli(['vault', 'status']);
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toBe(`Hub: ${url}\nToken: AGENTIO_TOKEN\nCan manage profiles: no\n`);

    const manager = (await createApiKey({ name: 'manager', allowedProfiles: ['discourse/alerts'], canManageProfiles: true }, url)).token;
    const managing = await cli(['vault', 'status', '--json'], { AGENTIO_TOKEN: manager });
    expect(JSON.parse(managing.stdout).canManageProfiles).toBe(true);
    expect((await cli(['vault', 'status'], { AGENTIO_TOKEN: manager })).stdout).toContain('Can manage profiles: yes\n');
  });

  test('vault status still answers when the hub cannot say: the right is left out, never guessed', async () => {
    // An older hub answers the listing without the field.
    const old = Bun.serve({ port: 0, fetch: () => Response.json({ profiles: [] }) });
    // A hub that refuses the key (revoked, or locked) answers with an error.
    const refusing = Bun.serve({ port: 0, fetch: () => Response.json({ error: { code: 'AUTH_FAILED', message: 'Invalid token' } }, { status: 401 }) });
    // And a hub that is not running at all.
    const gone = Bun.serve({ port: 0, fetch: () => new Response('') });
    const goneUrl = `http://127.0.0.1:${gone.port}`;
    gone.stop(true);
    try {
      for (const hubUrl of [`http://127.0.0.1:${old.port}`, `http://127.0.0.1:${refusing.port}`, goneUrl]) {
        const key = (await createApiKey({ name: 'k', allowedProfiles: '*', canManageProfiles: true }, hubUrl)).token;
        const json = await cli(['vault', 'status', '--json'], { AGENTIO_TOKEN: key });
        expect(json.exitCode).toBe(0);
        expect(JSON.parse(json.stdout)).toEqual({ v: 1, event: 'vault', mode: 'remote', hub: hubUrl, tokenSource: 'env' });
        const text = await cli(['vault', 'status'], { AGENTIO_TOKEN: key });
        expect(text.exitCode).toBe(0);
        expect(text.stdout).toBe(`Hub: ${hubUrl}\nToken: AGENTIO_TOKEN\n`);
      }
    } finally {
      old.stop(true);
      refusing.stop(true);
    }
  });

  test('vault status --json with a malformed token is a JSON error', async () => {
    const res = await cli(['vault', 'status', '--json'], { AGENTIO_TOKEN: 'agio1.xx' });
    expect(res.exitCode).toBe(3);
    expect(res.stderr).toBe('');
    expect(JSON.parse(res.stdout)).toEqual({
      v: 1,
      event: 'error',
      code: 'CONFIG_ERROR',
      message: 'Malformed AGENTIO_TOKEN',
      suggestion: 'Paste the token exactly as the hub showed it',
    });
  });

  test('a profile write is refused up front, before any prompt, without the managing right', async () => {
    const res = await cli(['sql', 'profile', 'add'], {}, 'sqlite://:memory:\n');
    expect(res.exitCode).toBe(2);
    expect(res.stderr).toContain('PERMISSION_DENIED');
    expect(res.stderr).toContain(url);
    // The gate ran before the handler, so the setup dialogue never started.
    expect(res.stderr).not.toContain('Connection URL');
  });

  test('a managing key renames and removes a profile on the hub', async () => {
    const manager = (await createApiKey({ name: 'manager', allowedProfiles: ['discourse/alerts'], canManageProfiles: true }, url)).token;

    const renamed = await cli(['profile', 'rename', 'discourse', 'alerts', 'sirens'], { AGENTIO_TOKEN: manager });
    expect(renamed.exitCode).toBe(0);
    expect(renamed.stdout).toContain('Renamed profile "alerts" to "sirens"');
    const afterRename = await loadVault();
    expect(afterRename.config.profiles.discourse).toEqual([{ name: 'sirens' }, { name: 'bare' }]);
    expect(afterRename.credentials.discourse?.sirens).toMatchObject({ botToken: 'bot-secret' });

    const removed = await cli(['profile', 'remove', 'discourse', 'sirens'], { AGENTIO_TOKEN: manager });
    expect(removed.exitCode).toBe(0);
    expect((await loadVault()).config.profiles.discourse).toEqual([{ name: 'bare' }]);
  });

  test('a managing key cannot touch a profile outside its allow-list', async () => {
    const manager = (await createApiKey({ name: 'narrow', allowedProfiles: ['discourse/alerts'], canManageProfiles: true }, url)).token;
    // Out of the key's list is refused, not silently reported as done, and nothing is written.
    for (const args of [['profile', 'remove', 'slack', 'ops'], ['profile', 'rename', 'slack', 'ops', 'mine']]) {
      const res = await cli(args, { AGENTIO_TOKEN: manager });
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr).toContain('PERMISSION_DENIED');
      expect((await loadVault()).config.profiles.slack).toEqual([{ name: 'ops', readOnly: true }]);
    }
  });

  test('a hub that predates the flag is told apart from a key that lacks it', async () => {
    // An older hub answers the listing without canManageProfiles at all.
    const bare = Bun.serve({ port: 0, fetch: () => Response.json({ profiles: [] }) });
    try {
      const res = await cli(['sql', 'profile', 'add'], {
        AGENTIO_TOKEN: (await createApiKey({ name: 'old', allowedProfiles: '*' }, `http://127.0.0.1:${bare.port}`)).token,
      }, 'sqlite://:memory:\n');
      expect(res.stderr).toContain('does not support managing profiles');
      expect(res.stderr).not.toContain('Ask the hub owner');
    } finally {
      bare.stop(true);
    }
  });

  test('profile add on the agent lands on the hub, and the key can use it at once', async () => {
    const adder = (await createApiKey({ name: 'adder', allowedProfiles: ['discourse/alerts'], canManageProfiles: true }, url)).token;
    const added = await cli(['sql', 'profile', 'add', '--profile', 'mem', '--read-only'], { AGENTIO_TOKEN: adder }, 'sqlite://:memory:\n');
    expect(added.exitCode).toBe(0);

    // The entry and its read-only flag reached the hub's vault through the PUT.
    expect((await loadVault()).config.profiles.sql).toEqual([{ name: 'mem', readOnly: true }]);

    // And the adding key may use what it just added, without a new token.
    const query = await cli(['sql', 'query', 'SELECT 1 AS one'], { AGENTIO_TOKEN: adder });
    expect(query.exitCode).toBe(0);
    expect(query.stdout).toContain('one');
  });

  test('a token outside the allow-list is refused by the hub, not the client', async () => {
    const res = await cli(['gdrive', 'list']);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toMatch(/PROFILE_NOT_FOUND|No gdrive profile/);
  });

  test('a revoked token fails with the hub\'s reason', async () => {
    for (const k of await listApiKeys()) await revokeApiKey(k.id);
    const res = await cli(['status', '--no-test']);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain('rejected this token');
  });
});

describe('MCP servers through the hub', () => {
  let unfollow: () => void = () => {};

  beforeEach(async () => {
    const { followStoredMcpDefinitions } = await import('../../src/daemon/stored-plugins');
    const { updateConfig } = await import('../../src/config/config-manager');
    const { setCredentials } = await import('../../src/auth/token-store');
    unfollow = followStoredMcpDefinitions();
    await updateConfig((config) => {
      config.profiles.linear = [{ name: 'team' }];
      config.mcp = {
        linear: {
          v: 1,
          url: 'https://mcp.linear.example/mcp',
          displayName: 'Linear',
          catalog: { fetchedAt: '2026-12-01T00:00:00.000Z', fromProfile: 'team', hash: 'h', tools: [{ name: 'search_issues', slug: 'search-issues', inputSchema: { type: 'object' }, access: 'read' }] },
        },
      };
    });
    await setCredentials('linear', 'team', { v: 1, auth: 'bearer', bearerToken: 'bt-secret' });
  });

  afterEach(async () => {
    unfollow();
    const { activatePluginRegistry, DEFAULT_PLUGIN_REGISTRY } = await import('../../src/plugins/registry');
    activatePluginRegistry(DEFAULT_PLUGIN_REGISTRY);
  });

  test('a key that reaches a profile of the server lists it and runs its commands', async () => {
    const linearToken = (await createApiKey({ name: 'linear', allowedProfiles: ['linear/team'], readOnly: false }, url)).token;
    const list = await cli(['mcp', 'list', '--json'], { AGENTIO_TOKEN: linearToken });
    expect(list.exitCode).toBe(0);
    expect(JSON.parse(list.stdout)).toMatchObject([{ cmd: 'linear', url: 'https://mcp.linear.example/mcp', tools: 1, profiles: 1 }]);

    const tools = await cli(['linear', 'tools', '--json'], { AGENTIO_TOKEN: linearToken });
    expect(tools.exitCode).toBe(0);
    expect(JSON.parse(tools.stdout)).toMatchObject([{ name: 'search_issues', command: 'search-issues', access: 'read' }]);
  });

  test('a key that reaches none of its profiles sees no such server, and no such command', async () => {
    const list = await cli(['mcp', 'list', '--json']);
    expect(list.exitCode).toBe(0);
    expect(JSON.parse(list.stdout)).toEqual([]);
    const tools = await cli(['linear', 'tools']);
    expect(tools.exitCode).not.toBe(0);
    expect(tools.stdout).not.toContain('search-issues');
  });

  test('a key without the right to manage profiles cannot add or remove a server', async () => {
    const add = await cli(['mcp', 'add', 'other', 'https://mcp.other.example/mcp']);
    expect(add.exitCode).not.toBe(0);
    expect(add.stderr).toContain('PERMISSION_DENIED');
    const remove = await cli(['mcp', 'remove', 'linear']);
    expect(remove.exitCode).not.toBe(0);
    expect(remove.stderr).toContain('PERMISSION_DENIED');
  });

  test('a key that may manage profiles adds a server, uses it, refreshes it and removes it, all through the hub', async () => {
    const { startMock } = await import('../plugins/mcp/mock-server');
    const mock = startMock();
    try {
      const manager = (await createApiKey({ name: 'manager', allowedProfiles: ['slack/ops'], canManageProfiles: true }, url)).token;
      const as = (args: string[]) => cli(args, { AGENTIO_TOKEN: manager });

      const add = await as(['mcp', 'add', 'modern-svc', `${mock.base}/modern/mcp`, '--bearer', 'secret-token', '--profile', 'work']);
      expect(add.stderr).toContain('Stored on the vault hub');
      expect(add.exitCode).toBe(0);
      const { loadConfig } = await import('../../src/config/config-manager');
      const { getCredentials } = await import('../../src/auth/token-store');
      expect(required((await loadConfig()).mcp)['modern-svc'].url).toBe(`${mock.base}/modern/mcp`);
      expect(await getCredentials('modern-svc', 'work')).toMatchObject({ auth: 'bearer', bearerToken: 'secret-token' });

      const list = await as(['mcp', 'list', '--json']);
      expect(JSON.parse(list.stdout)).toMatchObject([{ cmd: 'modern-svc', profiles: 1 }]);
      const echo = await as(['modern-svc', 'echo-text', '--text', 'hi', '--profile', 'work']);
      expect(echo.stdout.trim()).toBe('hi');

      const second = await as(['modern-svc', 'profile', 'add', '--profile', 'other', '--bearer', 'secret-token']);
      expect(second.exitCode).toBe(0);
      const refresh = await as(['modern-svc', 'refresh', '--profile', 'work', '--json']);
      expect(refresh.exitCode).toBe(0);

      // The name is taken now, even for a key that cannot see it.
      const again = await as(['mcp', 'add', 'linear', `${mock.base}/modern/mcp`, '--bearer', 'secret-token']);
      expect(again.exitCode).not.toBe(0);
      expect(again.stderr).toContain('already taken on the hub');
      expect(required((await loadConfig()).mcp).linear.url).toBe('https://mcp.linear.example/mcp');

      const early = await as(['mcp', 'remove', 'modern-svc']);
      expect(early.exitCode).not.toBe(0);
      expect(early.stderr).toContain('still has profiles');
      for (const name of ['work', 'other']) expect((await as(['modern-svc', 'profile', 'remove', '--profile', name])).exitCode).toBe(0);
      const remove = await as(['mcp', 'remove', 'modern-svc']);
      expect(remove.exitCode).toBe(0);
      expect(required((await loadConfig()).mcp)['modern-svc']).toBeUndefined();
    } finally {
      mock.server.stop(true);
    }
  }, 60_000);
});
