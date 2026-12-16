import type { Command } from 'commander';
import { loadConfig, updateConfig } from '../../config/config-manager';
import { assertLocalMode } from '../../auth/remote';
import { CliError, handleError } from '../../utils/errors';
import { addExamples } from '../../utils/command-tree';
import { addProfileWithSetup } from '../profile-host';
import { setupMcp, type McpSetupOptions } from './plugin';
import { MCP_CMD_PATTERN } from './loader';

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

/** agentio mcp add|list|remove: register remote MCP servers as agentio commands. */
export function registerMcpCommands(program: Command, takenIds: () => ReadonlySet<string>): void {
  const mcp = program.command('mcp').description('Turn remote MCP servers into agentio commands');

  const add = mcp
    .command('add')
    .description('Add an MCP server as agentio <cmd>, signing in as its first (or another) profile')
    .argument('<cmd>', 'Command name, for example linear')
    .argument('[url]', 'Streamable HTTP endpoint (omit to add a profile to an existing <cmd>)')
    .option('--profile <name>', 'Profile name')
    .option('--read-only', 'Read-only profile: only tools annotated readOnlyHint (or --allow-tool) run')
    .option('--bearer <token>', 'Static bearer token instead of OAuth')
    .option('--header <name:value>', 'Extra request header (repeatable)', collect)
    .option('--allow-tool <name>', 'Treat this tool as read for a read-only profile (repeatable)', collect)
    .option('--client-id <id>', 'Pre-registered OAuth client id')
    .option('--client-secret <secret>', 'Its secret, for a confidential client')
    .option('--scope <scopes>', 'OAuth scopes to request (space separated)')
    .option('--auth-server <issuer>', 'Authorization server to use when the server lists several')
    .option('--no-browser', 'Print the sign-in URL and paste the redirect back, without opening a browser (SSH, remote boxes)')
    .action(async (cmd: string, url: string | undefined, options: Record<string, unknown>) => {
      try {
        assertLocalMode('Adding an MCP server');
        if (!MCP_CMD_PATTERN.test(cmd)) throw new CliError('INVALID_PARAMS', 'Command name must be lowercase letters, digits and dashes: ' + cmd);
        const config = await loadConfig();
        const existing = config.mcp?.[cmd];
        if (!existing && takenIds().has(cmd)) throw new CliError('INVALID_PARAMS', '"' + cmd + '" is already an agentio command', 'Pick another name');
        if (!existing && !url) throw new CliError('INVALID_PARAMS', 'A URL is needed for a new MCP command');
        if (existing && url && existing.url !== url) throw new CliError('INVALID_PARAMS', cmd + ' already points at ' + existing.url, 'Use another name, or agentio mcp remove ' + cmd + ' first');
        if (url) {
          const parsed = new URL(url);
          if (parsed.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) throw new CliError('INVALID_PARAMS', 'MCP servers must use https (http only for localhost)');
        }
        const setupOptions: McpSetupOptions = {
          url: url ?? existing!.url,
          bearer: options.bearer as string | undefined,
          header: options.header as string[] | undefined,
          allowTool: options.allowTool as string[] | undefined,
          clientId: options.clientId as string | undefined,
          clientSecret: options.clientSecret as string | undefined,
          scope: options.scope as string | undefined,
          authServer: options.authServer as string | undefined,
        };
        await addProfileWithSetup(cmd, (o, context) => setupMcp(cmd, { ...o, ...setupOptions }, context, null, existing), {
          profile: options.profile as string | undefined,
          readOnly: options.readOnly === true,
          noBrowser: options.browser === false,
        });
        console.log('Try: agentio ' + cmd + ' tools');
      } catch (error) {
        handleError(error);
      }
    });

  addExamples(add, 'Examples:\n\n  agentio mcp add linear https://mcp.linear.app/mcp\n  agentio mcp add docs https://example.com/mcp --bearer $TOKEN --read-only\n  agentio mcp add linear --profile work\n  agentio mcp add linear https://mcp.linear.app/mcp --no-browser   # SSH: open the URL on your laptop, paste the address bar back');

  const list = mcp
    .command('list')
    .description('List MCP commands')
    .option('--json', 'Output JSON')
    .action(async (options: { json?: boolean }) => {
      try {
        const config = await loadConfig();
        const rows = Object.entries(config.mcp ?? {}).map(([cmd, entry]) => ({
          cmd,
          url: entry.url,
          name: entry.displayName,
          protocol: entry.era ? entry.era.kind + ' ' + entry.era.protocolVersion : undefined,
          tools: entry.catalog.tools.length,
          profiles: (config.profiles[cmd] ?? []).length,
          fetchedAt: entry.catalog.fetchedAt,
        }));
        if (options.json) console.log(JSON.stringify(rows, null, 2));
        else if (rows.length === 0) console.log('No MCP commands. Add one: agentio mcp add <cmd> <url>');
        else for (const row of rows) console.log(row.cmd.padEnd(16) + String(row.tools).padStart(4) + ' tools  ' + row.profiles + ' profile(s)  ' + row.url);
      } catch (error) {
        handleError(error);
      }
    });

  addExamples(list, 'Examples:\n\n  agentio mcp list\n  agentio mcp list --json');

  const remove = mcp
    .command('remove')
    .description('Remove an MCP command once it has no profiles left')
    .argument('<cmd>', 'Command name')
    .action(async (cmd: string) => {
      try {
        assertLocalMode('Removing an MCP server');
        await updateConfig((config) => {
          if (!config.mcp?.[cmd]) throw new CliError('NOT_FOUND', 'No MCP command ' + cmd);
          if ((config.profiles[cmd] ?? []).length > 0) throw new CliError('INVALID_PARAMS', cmd + ' still has profiles', 'Remove them first: agentio ' + cmd + ' profile remove');
          delete config.mcp[cmd];
        });
        console.log('Removed ' + cmd);
      } catch (error) {
        handleError(error);
      }
    });
  addExamples(remove, 'Examples:\n\n  agentio mcp remove linear');
}
