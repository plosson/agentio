import { getPluginRegistry } from '../plugins/registry';

/** MCP protocol versions this endpoint speaks, newest first; the first is the fallback. */
export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;

export const INSTALL_TOOL_NAME = 'install_agentio';

/** The endpoint's one tool. It reads nothing and changes nothing: it returns the install guide. */
export const INSTALL_TOOL = {
  name: INSTALL_TOOL_NAME,
  title: 'Install agentio',
  description: 'How to install the agentio CLI on this machine and connect it to this hub. Call it when `agentio --version` fails.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
} as const;

/**
 * What the model reads at `initialize`: agentio exists, what it covers, and that the CLI does
 * the work. Built from the active plugin registry so a new service needs no edit here. Generic
 * on purpose: the endpoint is public, so nothing from the vault goes in.
 */
export function mcpInstructions(): string {
  const services = getPluginRegistry().plugins
    .map((plugin) => `- ${plugin.id} — ${plugin.displayName}: ${plugin.description}`)
    .join('\n');
  return `agentio is a command-line tool that gives you access to the user's accounts on the services below. Their credentials stay in an encrypted vault; you use them through named profiles.

Always use the \`agentio\` CLI, from a shell, to work with these services. This MCP server has no tool for them: it exists only so you know agentio is available.

- \`agentio status\` lists the profiles you may use.
- \`agentio skill <service>\` (for example \`agentio skill gmail\`) or \`agentio <service> --help\` lists a service's commands.
- If \`agentio --version\` fails, agentio is not installed on this machine: call the \`${INSTALL_TOOL_NAME}\` tool and follow its steps.

Services:
${services}
`;
}

/** The client's version when this endpoint speaks it, else the newest one it does. */
export function negotiateVersion(requested: unknown): string {
  return typeof requested === 'string' && (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
    ? requested
    : MCP_PROTOCOL_VERSIONS[0];
}
