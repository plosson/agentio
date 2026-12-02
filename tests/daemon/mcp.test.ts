import { afterEach, describe, expect, test } from 'bun:test';
import {
  INSTALL_TOOL,
  INSTALL_TOOL_NAME,
  MCP_PROTOCOL_VERSIONS,
  mcpInstructions,
  negotiateVersion,
} from '../../src/daemon/mcp';
import { activatePluginRegistry, DEFAULT_PLUGIN_REGISTRY, SERVICE_PLUGINS } from '../../src/plugins/registry';
import { PluginRegistry } from '../../src/plugins/plugin-registry';

afterEach(() => activatePluginRegistry(DEFAULT_PLUGIN_REGISTRY));

describe('mcpInstructions', () => {
  test('names every plugin of the active registry, with its display name and description', () => {
    const text = mcpInstructions();
    for (const plugin of DEFAULT_PLUGIN_REGISTRY.plugins) {
      expect(text).toContain(`- ${plugin.id} — ${plugin.displayName}: ${plugin.description}`);
    }
  });

  test('follows the active registry, so a plugin that is not loaded is not listed', () => {
    const [first, second] = SERVICE_PLUGINS;
    activatePluginRegistry(new PluginRegistry([first]));
    const text = mcpInstructions();
    expect(text).toContain(`- ${first.id} — `);
    expect(text).not.toContain(`- ${second.id} — `);
  });

  test('tells the model to use the CLI, how to find profiles and commands, and when to install', () => {
    const text = mcpInstructions();
    expect(text).toContain('Always use the `agentio` CLI');
    expect(text).toContain('`agentio status`');
    expect(text).toContain('`agentio skill <service>`');
    expect(text).toContain('`agentio --version`');
    expect(text).toContain(`\`${INSTALL_TOOL_NAME}\``);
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
