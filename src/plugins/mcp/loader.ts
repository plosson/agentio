import type { RegisteredDeclarativePlugin } from '../types';
import { mcpDefinitions } from '../../config/config-manager';
import { createMcpPlugin } from './plugin';
import { MCP_CMD_PATTERN, type McpServerEntry } from './types';

/**
 * One plugin per stored MCP server, from the vault or, in remote mode, the
 * hub. Ids already taken are skipped, so a stored entry can never shadow a
 * built-in. A locked vault or an unreachable hub loads none.
 */
export async function loadMcpPlugins(taken: ReadonlySet<string>): Promise<RegisteredDeclarativePlugin[]> {
  if (process.env.AGENTIO_SAFE_MODE === '1') return [];
  try {
    return mcpPluginsFrom(await mcpDefinitions(), taken);
  } catch {
    return [];
  }
}

/** One plugin per definition; a broken one, or one whose id is taken, is skipped. */
export function mcpPluginsFrom(definitions: Readonly<Record<string, McpServerEntry>>, taken: ReadonlySet<string> = new Set()): RegisteredDeclarativePlugin[] {
  const plugins: RegisteredDeclarativePlugin[] = [];
  for (const [cmd, entry] of Object.entries(definitions)) {
    if (!MCP_CMD_PATTERN.test(cmd) || taken.has(cmd) || !entry?.catalog) continue;
    try {
      plugins.push(createMcpPlugin(cmd, entry));
    } catch {
      // A broken entry must not stop the CLI.
    }
  }
  return plugins;
}

