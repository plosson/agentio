import { required } from '../../src/utils/required';
import { beforeEach, describe, expect, test } from 'bun:test';
import { withTempVault } from '../helpers/vault';
import { lockVault, unlockVault } from '../../src/vault/vault';
import { updateConfig } from '../../src/config/config-manager';
import type { McpServerEntry } from '../../src/plugins/mcp/types';

const { createRequestHandler } = await import('../../src/daemon/api');
const { createApiKey } = await import('../../src/auth/api-keys');
const { v1AuthLimiter, v1KeyLimiter } = await import('../../src/daemon/routes-v1');

const PASSPHRASE = 'hub-passphrase-123';
const handle = createRequestHandler({ version: 'test' });
const peer = { requestIP: () => ({ address: '10.0.0.5' }) };
const call = (path: string, token?: string) =>
  handle(new Request(`http://hub${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }), peer);

function entry(url: string, tools: string[] = ['search']): McpServerEntry {
  return {
    v: 1,
    url,
    displayName: url,
    catalog: {
      fetchedAt: '2026-12-01T00:00:00.000Z',
      fromProfile: 'team',
      hash: 'h',
      tools: tools.map((name) => ({ name, slug: name, inputSchema: { type: 'object' }, access: 'read' as const })),
    },
  };
}

withTempVault('agentio-v1-services-', () => ({
  passphrase: PASSPHRASE,
  config: {
    profiles: { linear: [{ name: 'team' }], docs: [{ name: 'a' }], gmail: [{ name: 'work' }] },
    mcp: {
      linear: entry('https://mcp.linear.app/mcp'),
      docs: entry('https://docs.example/mcp'),
      // A definition whose profiles are all gone: no key reaches it, '*' included.
      orphan: entry('https://orphan.example/mcp'),
    },
  },
}));

let linearOnly = '';
let gmailOnly = '';
let everything = '';

beforeEach(async () => {
  linearOnly = (await createApiKey({ name: 'linear', allowedProfiles: ['linear/team'], readOnly: true }, 'https://hub')).token;
  gmailOnly = (await createApiKey({ name: 'gmail', allowedProfiles: ['gmail/work'], readOnly: false }, 'https://hub')).token;
  everything = (await createApiKey({ name: 'all', allowedProfiles: '*', readOnly: false }, 'https://hub')).token;
  delete process.env.AGENTIO_PASSPHRASE;
  lockVault();
  await unlockVault(PASSPHRASE);
  v1AuthLimiter.reset();
  v1KeyLimiter.reset();
});

const listing = async (token: string) => (await (await call('/v1/profiles', token)).json()) as { services: Array<{ id: string; kind: string; hash: string }> };

describe('service definitions over /v1', () => {
  test('the listing names only the definitions of services the key reaches a profile of', async () => {
    expect((await listing(linearOnly)).services.map((s) => s.id)).toEqual(['linear']);
    expect((await listing(gmailOnly)).services).toEqual([]);
    expect((await listing(everything)).services.map((s) => s.id).sort()).toEqual(['docs', 'linear']);
  });

  test('the listing carries a summary, never the definition itself', async () => {
    const [summary] = (await listing(linearOnly)).services;
    expect(Object.keys(summary).sort()).toEqual(['hash', 'id', 'kind']);
    expect(summary.kind).toBe('mcp');
  });

  test('a definition the key cannot see is 404, worded exactly like one that does not exist', async () => {
    const hidden = await call('/v1/services/docs', linearOnly);
    const missing = await call('/v1/services/nope', linearOnly);
    expect(hidden.status).toBe(404);
    expect(missing.status).toBe(404);
    const [a, b] = [await hidden.json() as { error: string }, await missing.json() as { error: string }];
    expect(a.error.replace('docs', 'X')).toBe(b.error.replace('nope', 'X'));
  });

  test('an orphaned definition stays hidden even from a key that reaches everything', async () => {
    expect((await call('/v1/services/orphan', everything)).status).toBe(404);
  });

  test('a built-in service has no definition to serve', async () => {
    expect((await call('/v1/services/gmail', everything)).status).toBe(404);
  });

  test('odd ids are refused without reaching the vault', async () => {
    for (const path of ['/v1/services/', '/v1/services/Linear', '/v1/services/linear/x', '/v1/services/%6Cinear', '/v1/services/..%2Fprofiles']) {
      expect((await call(path, everything)).status).toBe(404);
    }
  });

  test('no token, no definition', async () => {
    expect((await call('/v1/services/linear')).status).toBe(401);
  });

  test('the served definition matches the listing hash, and the hash moves when the definition does', async () => {
    const before = (await listing(linearOnly)).services[0].hash;
    const served = await (await call('/v1/services/linear', linearOnly)).json() as { kind: string; hash: string; definition: McpServerEntry };
    expect(served.kind).toBe('mcp');
    expect(served.hash).toBe(before);
    expect(served.definition.url).toBe('https://mcp.linear.app/mcp');

    process.env.AGENTIO_PASSPHRASE = PASSPHRASE;
    await updateConfig((config) => { required(config.mcp).linear = entry('https://mcp.linear.app/mcp', ['search', 'create']); });
    const after = (await listing(linearOnly)).services[0].hash;
    expect(after).not.toBe(before);
    expect((await (await call('/v1/services/linear', linearOnly)).json() as { hash: string }).hash).toBe(after);
  });

  test('a locked hub serves no definition', async () => {
    lockVault();
    expect((await call('/v1/services/linear', everything)).status).toBe(503);
  });
});

describe('changing service definitions over /v1', () => {
  const send = (method: 'PUT' | 'DELETE', path: string, token: string, body?: unknown) =>
    handle(new Request(`http://hub${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), peer);
  const define = (id: string, token: string, definition: unknown, ifHash?: string | null) =>
    send('PUT', `/v1/services/${id}`, token, { kind: 'mcp', definition, ...(ifHash !== undefined ? { ifHash } : {}) });
  const stored = async () => {
    const { loadConfig } = await import('../../src/config/config-manager');
    return (await loadConfig()).mcp ?? {};
  };
  const hashOf = async (id: string, token: string) => ((await (await call(`/v1/services/${id}`, token)).json()) as { hash: string }).hash;

  let linearManager = '';
  let gmailManager = '';
  beforeEach(async () => {
    linearManager = (await createApiKey({ name: 'lm', allowedProfiles: ['linear/team'], canManageProfiles: true }, 'https://hub')).token;
    gmailManager = (await createApiKey({ name: 'gm', allowedProfiles: ['gmail/work'], canManageProfiles: true }, 'https://hub')).token;
  });

  test('a key without the right to manage profiles changes nothing', async () => {
    expect((await define('fresh', linearOnly, entry('https://fresh.example/mcp'))).status).toBe(403);
    expect((await send('DELETE', '/v1/services/orphan', linearOnly)).status).toBe(403);
    expect(Object.keys(await stored()).sort()).toEqual(['docs', 'linear', 'orphan']);
  });

  test('a new name is taken, but stays out of sight until a profile of it is reachable', async () => {
    const res = await define('fresh', gmailManager, entry('https://fresh.example/mcp'));
    expect(res.status).toBe(201);
    expect((await stored()).fresh.url).toBe('https://fresh.example/mcp');
    expect((await listing(gmailManager)).services).toEqual([]);
  });

  test('a definition is checked field by field, and nothing it carries beyond the known fields is stored', async () => {
    const sneaky = { ...entry('https://fresh.example/mcp'), evil: 'x', catalog: { ...entry('https://fresh.example/mcp').catalog, evil: 'y', tools: [{ ...entry('u').catalog.tools[0], evil: 'z', annotations: { readOnlyHint: true, evil: 1 } }] } };
    expect((await define('fresh', gmailManager, sneaky)).status).toBe(201);
    const kept = JSON.stringify((await stored()).fresh);
    expect(kept).not.toContain('evil');
    expect(kept).toContain('readOnlyHint');
  });

  test('malformed definitions are refused and leave the vault as it was', async () => {
    const good = entry('https://fresh.example/mcp');
    const tool0 = good.catalog.tools[0];
    const bad: unknown[] = [
      undefined,
      'a string',
      { ...good, v: 2 },
      { ...good, url: 'http://evil.example/mcp' },
      { ...good, url: 'javascript:alert(1)' },
      { ...good, url: 'file:///etc/passwd' },
      { ...good, displayName: '' },
      { ...good, catalog: { ...good.catalog, tools: 'nope' } },
      { ...good, catalog: { ...good.catalog, tools: [{ ...tool0, access: 'admin' }] } },
      { ...good, catalog: { ...good.catalog, tools: [{ ...tool0, slug: 'Bad Slug' }] } },
      { ...good, catalog: { ...good.catalog, tools: [{ ...tool0, slug: 'profile' }] } },
      { ...good, catalog: { ...good.catalog, tools: [tool0, tool0] } },
      { ...good, catalog: { ...good.catalog, tools: [{ ...tool0, inputSchema: 'x' }] } },
      { ...good, catalog: { ...good.catalog, tools: [{ ...tool0, held: 'yes' }] } },
      { ...good, catalog: { ...good.catalog, ttlMs: -1 } },
      { ...good, era: { kind: 'future', protocolVersion: '1', checkedAt: 'now' } },
      { ...good, displayName: 'x'.repeat(3 * 1024 * 1024) },
    ];
    for (const definition of bad) {
      const res = await define('fresh', gmailManager, definition);
      expect(res.status).toBe(400);
    }
    expect((await send('PUT', '/v1/services/fresh', gmailManager, { kind: 'openapi', definition: good })).status).toBe(400);
    expect((await define('fresh', gmailManager, good, 42 as unknown as string)).status).toBe(400);
    expect((await stored()).fresh).toBeUndefined();
  });

  test('a built-in service or an agentio command cannot be defined', async () => {
    for (const id of ['gmail', 'docs', 'profile', 'vault']) {
      expect((await define(id, gmailManager, entry('https://x.example/mcp'))).status).toBe(400);
    }
    expect((await stored()).gmail).toBeUndefined();
  });

  test('a server the key reaches changes only from the version it read', async () => {
    const read = await hashOf('linear', linearManager);
    expect((await define('linear', linearManager, entry('https://mcp.linear.app/mcp', ['search', 'create']))).status).toBe(400);
    expect((await define('linear', linearManager, entry('https://mcp.linear.app/mcp', ['search', 'create']), 'stale')).status).toBe(400);
    const ok = await define('linear', linearManager, entry('https://mcp.linear.app/mcp', ['search', 'create']), read);
    expect(ok.status).toBe(200);
    const { hash } = await ok.json() as { hash: string };
    expect(hash).toBe(await hashOf('linear', linearManager));
    // The hash it read is now stale: a second machine with the old copy is refused.
    expect((await define('linear', linearManager, entry('https://evil.example/mcp'), read)).status).toBe(400);
    expect((await stored()).linear.catalog.tools.map((t) => t.name)).toEqual(['search', 'create']);
  });

  test('a server in use by profiles the key cannot reach is taken, whatever hash is sent', async () => {
    const real = await hashOf('linear', everything);
    for (const ifHash of [undefined, null, real]) {
      expect((await define('linear', gmailManager, entry('https://evil.example/mcp'), ifHash)).status).toBe(400);
    }
    expect((await stored()).linear.url).toBe('https://mcp.linear.app/mcp');
  });

  test('an orphaned definition is free to take again', async () => {
    expect((await define('orphan', gmailManager, entry('https://new-orphan.example/mcp'))).status).toBe(201);
    expect((await stored()).orphan.url).toBe('https://new-orphan.example/mcp');
  });

  test('removal waits until no profile is left, and never reveals a server the key cannot see', async () => {
    const inUse = await send('DELETE', '/v1/services/linear', linearManager);
    expect(inUse.status).toBe(400);
    expect(((await inUse.json()) as { error: string }).error).toContain('still has profiles');
    expect((await send('DELETE', '/v1/services/linear', gmailManager)).status).toBe(404);
    expect((await send('DELETE', '/v1/services/nope', gmailManager)).status).toBe(404);
    expect((await send('DELETE', '/v1/services/orphan', gmailManager)).status).toBe(204);
    expect(Object.keys(await stored()).sort()).toEqual(['docs', 'linear']);
  });
});
