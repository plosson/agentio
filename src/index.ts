#!/usr/bin/env bun
import { createProgram } from './cli';
import { loadExternalPlugins } from './plugins/external-loader';
import { DEFAULT_PLUGIN_REGISTRY } from './plugins/registry';
import { PluginRegistry } from './plugins/plugin-registry';
import { loadMcpPlugins } from './plugins/mcp/loader';
import { boldStderr, logThroughStdout } from './utils/output';

async function main(): Promise<void> {
  boldStderr();
  logThroughStdout();
  const external = await loadExternalPlugins();
  const taken = new Set([...DEFAULT_PLUGIN_REGISTRY.plugins, ...external].map((plugin) => plugin.id));
  const mcp = await loadMcpPlugins(taken);
  const registry = external.length === 0 && mcp.length === 0
    ? DEFAULT_PLUGIN_REGISTRY
    : new PluginRegistry([...DEFAULT_PLUGIN_REGISTRY.plugins, ...external, ...mcp]);
  const program = createProgram(registry);
  await program.parseAsync();
}

void main();
