import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildCatalog, effectiveAccess, kebab } from '../../../src/plugins/mcp/catalog';
import { bindFlags, toolArguments } from '../../../src/plugins/mcp/flags';
import { authServerMetadataUrls, canonicalResource, checkDiscoveredUrl, parseWwwAuthenticate } from '../../../src/plugins/mcp/oauth';
import { HttpMcpTransport, listAllTools } from '../../../src/plugins/mcp/transport';
import { startMock, TOOLS } from './mock-server';

const ROOT = resolve(import.meta.dir, '../../..');

describe('mcp catalog and flags', () => {
  test('slugs, reserved names, duplicates and access', () => {
    const tools = buildCatalog([{ name: 'listIssues', annotations: { readOnlyHint: true } }, { name: 'list_issues' }, { name: 'profile' }]);
    expect(tools.map((t) => t.slug)).toEqual(['list-issues', 'list-issues-2', 'profile-tool']);
    expect(tools.map((t) => t.access)).toEqual(['read', 'write', 'write']);
    expect(kebab('getHTTPThing')).toBe('get-httpthing');
  });

  test('a tool newly claiming read is held until accepted', () => {
    const before = buildCatalog([{ name: 'a' }]);
    const after = buildCatalog([{ name: 'a', annotations: { readOnlyHint: true } }, { name: 'b', annotations: { readOnlyHint: true } }], { previous: before });
    expect(after.every((t) => t.held)).toBe(true);
    expect(effectiveAccess(after[0])).toBe('write');
    expect(effectiveAccess(after[0], ['a'])).toBe('read');
    expect(buildCatalog([{ name: 'a', annotations: { readOnlyHint: true } }], { previous: before, accept: true })[0].held).toBeUndefined();
  });

  test('schema flags: types, enums, reserved names, required', () => {
    const bindings = bindFlags(TOOLS[0].inputSchema as never);
    expect(bindings.map((b) => b.flag)).toEqual(['text', 'count', 'mode', 'arg-json']);
    expect(toolArguments(bindings, { text: 'hi', count: '2', mode: 'loud', argJson: 'false' })).toEqual({ text: 'hi', count: 2, mode: 'loud', json: false });
    expect(() => toolArguments(bindings, { count: '2' })).toThrow('Missing required --text');
    expect(() => toolArguments(bindings, { text: 'x', count: '1.5' })).toThrow('integer');
    expect(() => toolArguments(bindings, { text: 'x', mode: 'soft' })).toThrow('one of');
    expect(toolArguments(bindings, { inputJson: '{"text":"a","count":3}', count: '1' })).toEqual({ text: 'a', count: 1 });
  });

  test('oauth helpers', () => {
    expect(parseWwwAuthenticate('Bearer resource_metadata="https://x/.well-known/a", scope="a b"')).toEqual({ scheme: 'Bearer', resourceMetadata: 'https://x/.well-known/a', scope: 'a b', error: undefined });
    expect(canonicalResource('HTTPS://Example.COM/mcp/#x')).toBe('https://example.com/mcp');
    expect(authServerMetadataUrls('https://a.com/tenant')).toEqual(['https://a.com/.well-known/oauth-authorization-server/tenant', 'https://a.com/.well-known/openid-configuration/tenant', 'https://a.com/tenant/.well-known/openid-configuration']);
    expect(() => checkDiscoveredUrl('http://evil.com/token', 'https://mcp.example.com/mcp', 'token endpoint')).toThrow();
    expect(() => checkDiscoveredUrl('https://10.0.0.1/token', 'https://mcp.example.com/mcp', 'token endpoint')).toThrow('private');
    expect(checkDiscoveredUrl('https://auth.example.com/token', 'https://mcp.example.com/mcp', 'token endpoint').host).toBe('auth.example.com');
  });
});

describe('mcp against mock servers', () => {
  let mock: ReturnType<typeof startMock>;
  let home: string;
  let env: Record<string, string>;

  beforeAll(async () => {
    mock = startMock();
    home = await mkdtemp(join(tmpdir(), 'agentio-mcp-'));
    // Seeded in a child so the vault paths follow the temporary HOME.
    const seed = Bun.spawnSync(['bun', '-e', `import { seedVault } from '${join(ROOT, 'tests/helpers/vault')}'; console.log((await seedVault({ config: { profiles: {} } })).passphrase)`], { env: { ...process.env, HOME: home }, cwd: ROOT });
    const passphrase = seed.stdout.toString().trim();
    if (!passphrase) throw new Error(`seed failed: ${seed.stderr.toString()}`);
    env = { ...process.env as Record<string, string>, HOME: home, AGENTIO_PASSPHRASE: passphrase, AGENTIO_NO_AUTO_UPDATE: '1', BROWSER: 'true', DISPLAY: '' };
    delete env.AGENTIO_TOKEN;
  });
  afterAll(async () => {
    mock.server.stop(true);
    await rm(home, { recursive: true, force: true });
  });

  async function cli(args: string[], onOutput?: (text: string) => void | Promise<void>): Promise<{ code: number; out: string; err: string }> {
    const proc = Bun.spawn(['bun', join(ROOT, 'src/index.ts'), ...args], { env, cwd: ROOT, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
    let out = '';
    let err = '';
    const pump = async (stream: ReadableStream<Uint8Array>, add: (s: string) => void) => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) { const s = decoder.decode(chunk); add(s); if (onOutput) await onOutput(out + err); }
    };
    await Promise.all([pump(proc.stdout, (s) => { out += s; }), pump(proc.stderr, (s) => { err += s; }), proc.exited]);
    return { code: proc.exitCode ?? -1, out, err };
  }

  test('transport speaks both eras', async () => {
    const modern = new HttpMcpTransport({ url: `${mock.base}/modern/mcp`, headers: { Authorization: 'Bearer secret-token' } });
    expect((await modern.connect()).era).toBe('modern');
    expect((await listAllTools(modern)).tools.length).toBe(2);
    const legacy = new HttpMcpTransport({ url: `${mock.base}/legacy/mcp` });
    const info = await legacy.connect();
    expect(info).toMatchObject({ era: 'legacy', protocolVersion: '2025-11-25' });
    const result = await legacy.request<{ content: Array<{ text: string }> }>('tools/call', { name: 'echoText', arguments: { text: 'sse' } });
    expect(result.content[0].text).toBe('sse');
    await legacy.close();
    expect(mock.state.deletes).toBeGreaterThan(0);
  });

  test('modern server with a bearer token, read-only profile', async () => {
    const add = await cli(['mcp', 'add', 'modern-svc', `${mock.base}/modern/mcp`, '--bearer', 'secret-token', '--read-only']);
    expect(add.err).toBe('');
    expect(add.code).toBe(0);
    expect(add.out).toContain('2 tools (1 read), modern protocol 2026-07-28, auth bearer');
    const tools = await cli(['modern-svc', 'tools']);
    expect(tools.out).toContain('echo-text');
    const help = await cli(['modern-svc', 'echo-text', '--help']);
    expect(help.out).toContain('--mode <value>');
    expect(help.out).toContain('one of: plain, loud');
    const echo = await cli(['modern-svc', 'echo-text', '--text', 'hi', '--count', '2', '--mode', 'loud']);
    expect(echo.out.trim()).toBe('HIHI');
    const json = await cli(['modern-svc', 'echo-text', '--text', 'x', '--json']);
    expect(JSON.parse(json.out)).toEqual({ text: 'x', json: null });
    const write = await cli(['modern-svc', 'delete-item', '--id', '7']);
    expect(write.code).not.toBe(0);
    expect(write.out + write.err).toContain('read-only');
    const missing = await cli(['modern-svc', 'echo-text']);
    expect(missing.code).not.toBe(0);
    expect(missing.out + missing.err).toContain('--text');
  }, 30_000);

  test('a server is added once; its other profiles are added like any profile, with the same sign-in options', async () => {
    const again = await cli(['mcp', 'add', 'modern-svc', `${mock.base}/modern/mcp`, '--bearer', 'secret-token']);
    expect(again.code).not.toBe(0);
    expect(again.err).toContain('modern-svc already exists');
    expect(again.err).toContain('agentio modern-svc profile add --profile <name>');

    const noUrl = await cli(['mcp', 'add', 'modern-svc']);
    expect(noUrl.code).not.toBe(0);
    expect(noUrl.err).toContain("missing required argument 'url'");

    const help = await cli(['modern-svc', 'profile', 'add', '--help']);
    for (const flag of ['--bearer <token>', '--header <name:value>', '--allow-tool <name>', '--client-id <id>', '--client-secret <secret>', '--scope <scopes>', '--auth-server <issuer>', '--no-browser']) {
      expect(help.out).toContain(flag);
    }

    // A wrong token stores nothing.
    const bad = await cli(['modern-svc', 'profile', 'add', '--profile', 'bad', '--bearer', 'wrong-token']);
    expect(bad.code).not.toBe(0);

    const second = await cli(['modern-svc', 'profile', 'add', '--profile', 'second', '--bearer', 'secret-token', '--header', 'X-One: 1', '--header', 'X-Two: 2']);
    expect(second.err).toBe('');
    expect(second.code).toBe(0);
    const list = await cli(['modern-svc', 'profile', 'list']);
    expect(list.out).toContain('second');
    expect(list.out).not.toContain('bad');
    const tools = await cli(['modern-svc', 'tools', '--profile', 'second', '--json']);
    expect(tools.code).toBe(0);
    expect(JSON.parse(tools.out).map((t: { command: string }) => t.command)).toContain('echo-text');
  }, 30_000);

  test('legacy public server, write allowed', async () => {
    const add = await cli(['mcp', 'add', 'legacy-svc', `${mock.base}/legacy/mcp`]);
    expect(add.code).toBe(0);
    expect(add.out).toContain('legacy protocol 2025-11-25, auth none');
    const del = await cli(['legacy-svc', 'delete-item', '--id', '7']);
    expect(del.out.trim()).toBe('deleted 7');
    const raw = await cli(['legacy-svc', 'call', 'echoText', '--input-json', '{"text":"r"}', '--raw']);
    expect(JSON.parse(raw.out).content[0].text).toBe('r');
    const list = await cli(['mcp', 'list', '--json']);
    expect(JSON.parse(list.out).map((r: { cmd: string }) => r.cmd).sort()).toEqual(['legacy-svc', 'modern-svc']);
    const clash = await cli(['mcp', 'add', 'gmail', `${mock.base}/legacy/mcp`]);
    expect(clash.code).not.toBe(0);
  }, 30_000);

  test('full OAuth: discovery, DCR, PKCE, iss, resource, refresh', async () => {
    let opened = false;
    const add = await cli(['mcp', 'add', 'oauth-svc', `${mock.base}/oauth/mcp`], async (text) => {
      const match = /http:\/\/localhost:\d+\/authorize\S+/.exec(text);
      if (match && !opened) {
        opened = true;
        // Plays the browser: the authorization server redirects to the CLI's callback.
        await fetch(match[0]).catch(() => undefined);
      }
    });
    expect(add.code).toBe(0);
    expect(add.out).toContain('auth oauth');
    expect(mock.state.registrations).toBe(1);
    expect(mock.state.tokens).toBe(1);
    await Bun.sleep(1100);
    const echo = await cli(['oauth-svc', 'echo-text', '--text', 'tok']);
    expect(echo.out.trim()).toBe('tok');
    expect(mock.state.refreshes).toBe(1);
    expect(mock.state.lastResource).toBe(`${mock.base}/oauth/mcp`);
  }, 30_000);
});
