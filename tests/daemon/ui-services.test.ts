import { required } from '../../src/utils/required';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withTempVault } from '../helpers/vault';
import { lockVault } from '../../src/vault/vault';
import { createRequestHandler, type PeerSource } from '../../src/daemon/api';
import { clearSessions } from '../../src/daemon/session';
import { unlockLimiter, passphraseFailures } from '../../src/daemon/routes-ui';
import { activatePluginRegistry, DEFAULT_PLUGIN_REGISTRY } from '../../src/plugins/registry';
import { followStoredMcpDefinitions } from '../../src/daemon/stored-plugins';
import { classicScript, MODEL_SCRIPT } from '../../src/daemon/ui/assets';
import { mcpRefreshCommand, mcpServerAddCommand } from '../../src/daemon/ui/model';
import type { McpServerEntry, McpTool } from '../../src/plugins/mcp/types';

process.env.AGENTIO_TRUSTED_IP_HEADER = 'x-forwarded-for';

const PASSPHRASE = 'hub-passphrase-123';
const peer: PeerSource = { requestIP: () => ({ address: '10.0.0.5' }) };
const handle = createRequestHandler({ version: 'test' });
const call = (path: string, init: RequestInit = {}) => handle(new Request(`http://hub${path}`, init), peer);

async function session(): Promise<string> {
  const res = await call('/ui/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: PASSPHRASE }), headers: { 'content-type': 'application/json' } });
  return (res.headers.get('set-cookie') ?? '').split(';')[0];
}

const tool = (name: string, access: 'read' | 'write', held?: boolean): McpTool =>
  ({ name, slug: name, inputSchema: { type: 'object' }, access, ...(held ? { held: true } : {}) });

const entry = (displayName: string, tools: McpTool[]): McpServerEntry => ({
  v: 1,
  url: 'https://mcp.example/mcp',
  displayName,
  catalog: { fetchedAt: '2026-12-01T00:00:00.000Z', fromProfile: 'team', hash: 'h', tools },
});

withTempVault('agentio-ui-services-', () => ({
  passphrase: PASSPHRASE,
  config: {
    profiles: { linear: [{ name: 'team' }] },
    mcp: {
      linear: entry('Linear', [tool('search', 'read'), tool('create', 'write'), tool('archive', 'read', true)]),
      // Refused by the registry: `docs` is an agentio command.
      docs: entry('Docs', [tool('search', 'read')]),
    },
  },
  credentials: { linear: { team: { v: 1, auth: 'bearer', bearerToken: 'bt-secret' } } },
}));

let unfollow: () => void = () => {};

beforeEach(() => {
  activatePluginRegistry(DEFAULT_PLUGIN_REGISTRY);
  delete process.env.AGENTIO_PASSPHRASE;
  lockVault();
  clearSessions();
  unlockLimiter.reset();
  passphraseFailures.reset();
  unfollow = followStoredMcpDefinitions();
});

afterEach(() => {
  unfollow();
  activatePluginRegistry(DEFAULT_PLUGIN_REGISTRY);
  clearSessions();
});

describe('/ui/api/services', () => {
  test('needs a session', async () => {
    expect((await call('/ui/api/services')).status).toBe(401);
  });

  test('a locked page, first served, does not know the MCP servers yet', async () => {
    const page = await (await call('/ui')).text();
    const metadata = JSON.parse(required(/const PLUGIN_METADATA = (\{.*?\});\n/s.exec(page))[1]);
    expect(metadata.gmail).toBeDefined();
    expect(metadata.linear).toBeUndefined();
  });

  test('once unlocked, lists each MCP server with public facts and nothing secret', async () => {
    const cookie = await session();
    const res = await call('/ui/api/services', { headers: { cookie } });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain('bt-secret');
    const { services } = JSON.parse(text);
    expect(services.linear).toEqual({
      displayName: 'Linear',
      addable: true,
      session: false,
      reauth: true,
      mcp: { url: 'https://mcp.example/mcp', tools: 3, write: 2, held: ['archive'], fetchedAt: '2026-12-01T00:00:00.000Z' },
    });
  });

  test('a held tool counts as write, never as read', async () => {
    const { services } = await (await call('/ui/api/services', { headers: { cookie: await session() } })).json();
    expect(services.linear.mcp.tools - services.linear.mcp.write).toBe(1);
  });

  test('a definition the registry refused is not shown as a service, and does not rename the built-in', async () => {
    const { services } = await (await call('/ui/api/services', { headers: { cookie: await session() } })).json();
    expect(services.docs).toBeUndefined();
    expect(services.gmail.mcp).toBeUndefined();
  });

  test('a locked vault answers 503 rather than a list without the MCP servers', async () => {
    const cookie = await session();
    lockVault();
    expect((await call('/ui/api/services', { headers: { cookie } })).status).toBe(503);
  });
});

describe('MCP commands shown on the page', () => {
  test('refresh names the profile and quotes what the shell would split or run', () => {
    expect(mcpRefreshCommand('linear', 'team')).toBe('agentio linear refresh --profile team');
    expect(mcpRefreshCommand('linear', 'my team', true)).toBe("agentio linear refresh --profile 'my team' --accept-changes");
    expect(mcpRefreshCommand('linear', "x'; rm -rf ~ #")).toBe(`agentio linear refresh --profile 'x'\\''; rm -rf ~ #'`);
  });

  test('add keeps placeholders for blanks, and quotes typed values', () => {
    expect(mcpServerAddCommand('', '')).toBe('agentio mcp add <name> <url>');
    expect(mcpServerAddCommand('  ', 'https://a.example/mcp')).toBe('agentio mcp add <name> https://a.example/mcp');
    expect(mcpServerAddCommand(' linear ', '')).toBe('agentio mcp add linear <url>');
    expect(mcpServerAddCommand('linear', 'https://x.example/mcp?a=1&b=$(id)')).toBe(`agentio mcp add linear 'https://x.example/mcp?a=1&b=$(id)'`);
  });
});

describe('the page learning services after unlock', () => {
  const CORE = classicScript(readFileSync(join(import.meta.dir, '../../src/daemon/ui/app/core.js'), 'utf8'));
  function page(metadata: Record<string, unknown>) {
    const names = ['fetch', 'navigator', 'window', 'document', 'location', 'showUnlock', 'PLUGIN_METADATA', 'ICONS'];
    const factory = new Function(...names, `${MODEL_SCRIPT}\n${CORE}\nreturn { setServices, mcpOf, displayName };`);
    return factory(async () => ({}), {}, {}, { getElementById: () => ({}) }, { reload() {}, origin: 'https://hub.test' }, () => {}, metadata, {});
  }

  test('replaces what it knew: a new server appears, a removed one goes', () => {
    const metadata: Record<string, unknown> = { gmail: { displayName: 'Gmail' }, old: { displayName: 'Old', mcp: { url: 'u' } } };
    const fns = page(metadata);
    fns.setServices({ gmail: { displayName: 'Gmail' }, linear: { displayName: 'Linear', mcp: { url: 'https://mcp.example/mcp' } } });
    expect(fns.displayName('linear')).toBe('Linear');
    expect(fns.mcpOf('linear').url).toBe('https://mcp.example/mcp');
    expect(fns.mcpOf('old')).toBeUndefined();
    expect(fns.mcpOf('gmail')).toBeUndefined();
    // The page's own object, which every screen reads, is the one updated.
    expect(Object.keys(metadata).sort()).toEqual(['gmail', 'linear']);
  });
});
