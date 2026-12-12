import { loadConfig } from '../../config/config-manager';
import { isRemoteMode } from '../../auth/remote';
import type { AgentioPlugin } from '../../plugin-sdk';
import { createMcpPlugin } from './plugin';

/** Valid --cmd names: what a service id may be. */
export const MCP_CMD_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;

/**
 * One plugin per stored MCP server. Ids already taken are skipped, so a stored
 * entry can never shadow a built-in. Remote mode and a locked vault load none.
 */
export async function loadMcpPlugins(taken: ReadonlySet<string>): Promise<AgentioPlugin<any>[]> {
  if (process.env.AGENTIO_SAFE_MODE === '1' || isRemoteMode()) return [];
  if (!process.env.AGENTIO_PASSPHRASE && !process.env.AGENTIO_MCP_LOAD) {
    // Unlocking may prompt; only load when the vault opens without one.
  }
  let config;
  try {
    config = await loadConfig();
  } catch {
    return [];
  }
  const plugins: AgentioPlugin<any>[] = [];
  for (const [cmd, entry] of Object.entries(config.mcp ?? {})) {
    if (!MCP_CMD_PATTERN.test(cmd) || taken.has(cmd) || !entry?.catalog) continue;
    try {
      plugins.push(createMcpPlugin(cmd, entry));
    } catch {
      // A broken entry must not stop the CLI.
    }
  }
  return plugins;
}
