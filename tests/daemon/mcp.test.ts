import { afterEach, describe, expect, test } from 'bun:test';
import {
  handleMcp,
  INSTALL_TOOL,
  INSTALL_TOOL_NAME,
  MCP_MAX_BODY_BYTES,
  MCP_PROTOCOL_VERSIONS,
  MCP_INSTRUCTIONS_MAX_CHARS,
  mcpInstructions,
  negotiateVersion,
} from '../../src/daemon/mcp';
import { installGuide } from '../../src/daemon/install-guide';
import { activatePluginRegistry, DEFAULT_PLUGIN_REGISTRY, SERVICE_PLUGINS } from '../../src/plugins/registry';
import { PluginRegistry } from '../../src/plugins/plugin-registry';

afterEach(() => activatePluginRegistry(DEFAULT_PLUGIN_REGISTRY));

describe('mcpInstructions', () => {
  test('names every plugin of the active registry, with its display name', () => {
    const text = mcpInstructions();
    for (const plugin of DEFAULT_PLUGIN_REGISTRY.plugins) {
      expect(text).toContain(`- ${plugin.id} (${plugin.displayName})`);
    }
  });

  test('leaves out plugin descriptions: skill <service> describes each one', () => {
    const text = mcpInstructions();
    for (const plugin of DEFAULT_PLUGIN_REGISTRY.plugins) {
      expect(text).not.toContain(plugin.description);
    }
  });

  test('fits within what Claude Code shows, with room for more services', () => {
    expect(mcpInstructions().length).toBeLessThan(MCP_INSTRUCTIONS_MAX_CHARS / 2);
  });

  test('follows the active registry, so a plugin that is not loaded is not listed', () => {
    const [first, second] = SERVICE_PLUGINS;
    activatePluginRegistry(new PluginRegistry([first]));
    const text = mcpInstructions();
    expect(text).toContain(`- ${first.id} (`);
    expect(text).not.toContain(`- ${second.id} (`);
  });

  test('tells the model to use the CLI, how to find profiles and commands, and when to install', () => {
    const text = mcpInstructions();
    expect(text).toContain('Always use the `agentio` CLI');
    expect(text).toContain('`agentio status`');
    expect(text).toContain('`agentio skill <service>`');
    expect(text).toContain('`agentio --version`');
    expect(text).toContain(`\`${INSTALL_TOOL_NAME}\``);
  });

  test('sends a machine with agentio but no vault to the install tool, never to vault init', () => {
    const text = mcpInstructions();
    expect(text).toContain('`agentio status` says no vault is configured');
    expect(text).toContain('Do not run `agentio vault init`');
  });

  test('names no hub: the login address belongs to install_agentio, which knows the host', () => {
    // Plugin descriptions are free text and may hold URLs, so only the login line is checked.
    expect(mcpInstructions()).not.toContain('agentio login');
  });
});

describe('INSTALL_TOOL', () => {
  test('is the one tool, takes no arguments and is read-only', () => {
    expect(INSTALL_TOOL.name).toBe('install_agentio');
    expect(INSTALL_TOOL.title).toBe('Install agentio');
    expect(INSTALL_TOOL.description).toBe('How to install the agentio CLI on this machine and connect it to this hub. Call it when `agentio --version` fails.');
    expect(INSTALL_TOOL.inputSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false });
    expect(INSTALL_TOOL.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });
  });
});

describe('negotiateVersion', () => {
  test('echoes each supported version', () => {
    for (const version of MCP_PROTOCOL_VERSIONS) expect(negotiateVersion(version)).toBe(version);
  });

  test('anything else gets the newest, never the client value', () => {
    for (const requested of [undefined, null, '', '2024-11-05', '2099-01-01', ' 2025-06-18', 2025, {}, ['2025-06-18']]) {
      expect(negotiateVersion(requested)).toBe('2025-11-25');
    }
  });
});

const VERSION = '9.9.9';

function post(body: string, headers: Record<string, string> = {}, url = 'http://hub/mcp'): Promise<Response> {
  return handleMcp(new Request(url, { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } }), VERSION);
}

function rpc(message: unknown, headers: Record<string, string> = {}, url?: string): Promise<Response> {
  return post(JSON.stringify(message), headers, url);
}

async function rpcError(res: Response): Promise<{ id: unknown; code: number }> {
  const body = await res.json() as { jsonrpc: string; id: unknown; error: { code: number; message: string } };
  expect(body.jsonrpc).toBe('2.0');
  expect(typeof body.error.message).toBe('string');
  return { id: body.id, code: body.error.code };
}

describe('handleMcp: before the body', () => {
  test('a host that is not a plain host name is refused', async () => {
    for (const host of ['hub_under', 'a!b', '[::1]:7890']) {
      const res = await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, {}, `http://${host}/mcp`);
      expect(res.status).toBe(400);
      expect(await res.text()).toBe('Bad host\n');
    }
  });

  test('an Origin that is not the hub is refused, whatever the body', async () => {
    for (const origin of ['http://evil.example', 'https://hub', 'http://hub:8080', 'null', '']) {
      const res = await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { origin });
      expect(res.status).toBe(403);
    }
  });

  test('the hub\'s own Origin is accepted, and so is none', async () => {
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'http://hub' })).status).toBe(200);
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(200);
    const proxied = await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, { origin: 'https://hub', 'x-forwarded-proto': 'https' });
    expect(proxied.status).toBe(200);
  });

  test('only POST: no stream, no session to delete', async () => {
    for (const method of ['GET', 'DELETE', 'PUT', 'PATCH', 'OPTIONS']) {
      const res = await handleMcp(new Request('http://hub/mcp', { method }), VERSION);
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('POST');
      expect(await res.text()).toBe('');
    }
  });

  test('a body over the cap is refused before parsing, announced or not', async () => {
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(MCP_MAX_BODY_BYTES) } });
    const announced = await post('{}', { 'content-length': String(MCP_MAX_BODY_BYTES + 1) });
    expect(announced.status).toBe(413);
    const unannounced = await post(big);
    expect(unannounced.status).toBe(413);
    expect(await rpcError(unannounced)).toEqual({ id: null, code: -32600 });
  });
});

describe('handleMcp: malformed bodies', () => {
  test('not JSON, empty included, is a parse error with id null', async () => {
    for (const body of ['', 'not json', '{"jsonrpc":"2.0",', '\u0000']) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(await rpcError(res)).toEqual({ id: null, code: -32700 });
    }
  });

  test('a batch is refused', async () => {
    const res = await rpc([{ jsonrpc: '2.0', id: 1, method: 'ping' }]);
    expect(res.status).toBe(400);
    expect(await rpcError(res)).toEqual({ id: null, code: -32600 });
  });

  test('JSON that is not a JSON-RPC 2.0 message is refused, echoing a usable id', async () => {
    const cases: [unknown, unknown][] = [
      [null, null],
      [42, null],
      ['ping', null],
      [{ id: 3, method: 'ping' }, 3],
      [{ jsonrpc: '1.0', id: 'a', method: 'ping' }, 'a'],
      [{ jsonrpc: '2.0', id: 4 }, 4],
      [{ jsonrpc: '2.0', id: 5, method: 7 }, 5],
      [{ jsonrpc: '2.0', id: 6, method: 'ping', params: 'x' }, 6],
      [{ jsonrpc: '2.0', id: 7, method: 'ping', params: [1] }, 7],
      [{ jsonrpc: '2.0', id: 8, method: 'ping', params: null }, 8],
      [{ jsonrpc: '2.0', id: null, method: 'ping' }, null],
      [{ jsonrpc: '2.0', id: { a: 1 }, method: 'ping' }, null],
      [{ jsonrpc: '2.0', id: true, method: 'ping' }, null],
    ];
    for (const [message, id] of cases) {
      const res = await rpc(message);
      expect(res.status).toBe(400);
      expect(await rpcError(res)).toEqual({ id, code: -32600 });
    }
  });
});

describe('handleMcp: notifications and client responses', () => {
  test('a notification gets 202 and no body, whatever its method', async () => {
    for (const method of ['notifications/initialized', 'notifications/cancelled', 'tools/list', 'initialize', 'nope']) {
      const res = await rpc({ jsonrpc: '2.0', method });
      expect(res.status).toBe(202);
      expect(await res.text()).toBe('');
    }
  });

  test('a JSON-RPC response sent by the client gets 202 and no body', async () => {
    for (const message of [{ jsonrpc: '2.0', id: 1, result: {} }, { jsonrpc: '2.0', id: 1, error: { code: 1, message: 'x' } }]) {
      const res = await rpc(message);
      expect(res.status).toBe(202);
      expect(await res.text()).toBe('');
    }
  });
});

describe('handleMcp: requests', () => {
  test('initialize returns the negotiated version, the tools capability, agentio and the instructions', async () => {
    const res = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: {
          name: 'agentio',
          version: VERSION,
          icons: [
            { src: 'http://hub/ui/icon.png', mimeType: 'image/png', sizes: ['256x256'] },
            { src: 'http://hub/ui/icon.svg', mimeType: 'image/svg+xml', sizes: ['any'] },
          ],
        },
        instructions: mcpInstructions(),
      },
    });
  });

  test('the icons are on the hub the client called, https behind the TLS proxy', async () => {
    const body = await (await rpc(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { 'x-forwarded-proto': 'https' },
      'http://agentio.example:7890/mcp',
    )).json() as { result: { serverInfo: { icons: { src: string }[] } } };
    expect(body.result.serverInfo.icons.map((i) => i.src)).toEqual([
      'https://agentio.example:7890/ui/icon.png',
      'https://agentio.example:7890/ui/icon.svg',
    ]);
  });

  test('initialize with an unknown or missing version gets the newest', async () => {
    for (const params of [{ protocolVersion: '2024-11-05' }, {}, undefined]) {
      const message = params === undefined ? { jsonrpc: '2.0', id: 1, method: 'initialize' } : { jsonrpc: '2.0', id: 1, method: 'initialize', params };
      const body = await (await rpc(message)).json() as { result: { protocolVersion: string } };
      expect(body.result.protocolVersion).toBe('2025-11-25');
    }
  });

  test('the id comes back exactly: 0, a string, a float', async () => {
    for (const id of [0, '', 'abc', 1.5, -1]) {
      const body = await (await rpc({ jsonrpc: '2.0', id, method: 'ping' })).json() as { jsonrpc: string; id: unknown; result: unknown };
      expect(body).toEqual({ jsonrpc: '2.0', id, result: {} });
    }
  });

  test('tools/list lists install_agentio only', async () => {
    const body = await (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json() as { result: unknown };
    expect(body.result).toEqual({ tools: [INSTALL_TOOL] });
  });

  test('tools/call install_agentio returns this hub\'s install guide, and ignores arguments', async () => {
    const plain = await (await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'install_agentio' } })).json() as { result: unknown };
    expect(plain.result).toEqual({ content: [{ type: 'text', text: installGuide('http://hub') }] });

    const proxied = await (await rpc(
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'install_agentio', arguments: { anything: 1 } } },
      { 'x-forwarded-proto': 'https' },
      'http://other.example:7890/mcp',
    )).json() as { result: { content: { text: string }[] } };
    expect(proxied.result.content[0].text).toBe(installGuide('https://other.example:7890'));
  });

  test('tools/call with any other name, no name or no params is invalid params, never a crash', async () => {
    const cases = [
      { params: { name: 'install' } },
      { params: { name: 'INSTALL_AGENTIO' } },
      { params: { name: 42 } },
      { params: { name: { toString: 1 } } },
      { params: {} },
      {},
    ];
    for (const extra of cases) {
      const res = await rpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', ...extra });
      expect(res.status).toBe(200);
      expect(await rpcError(res)).toEqual({ id: 9, code: -32602 });
    }
  });

  test('an unknown method is method not found', async () => {
    for (const method of ['resources/list', 'prompts/list', 'tools/List', '']) {
      const res = await rpc({ jsonrpc: '2.0', id: 'x', method });
      expect(res.status).toBe(200);
      expect(await rpcError(res)).toEqual({ id: 'x', code: -32601 });
    }
  });
});
