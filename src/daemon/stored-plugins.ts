import { onVaultContents } from '../vault/vault';
import { setStoredPlugins } from '../plugins/registry';
import { mcpPluginsFrom } from '../plugins/mcp/loader';

/**
 * Keep the registry's MCP plugins in step with the vault, from the unlock on,
 * through every add, refresh or remove, including those made by another
 * process. The hub starts locked, so without this it would never know them:
 * no refresh for their tokens, no name for them in the admin UI. Returns the
 * unsubscribe.
 */
export function followStoredMcpDefinitions(): () => void {
  let last: string | undefined;
  return onVaultContents((contents) => {
    const definitions = contents.config.mcp ?? {};
    const seen = JSON.stringify(definitions);
    if (seen === last) return;
    last = seen;
    setStoredPlugins(mcpPluginsFrom(definitions));
  });
}
