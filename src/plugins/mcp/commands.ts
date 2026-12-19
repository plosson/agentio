import type { Command } from 'commander';
import { listProfiles, mcpDefinitions, removeMcpDefinition } from '../../config/config-manager';
import { CliError, handleError } from '../../utils/errors';
import { addExamples } from '../../utils/command-tree';
import { addProfileWithSetup } from '../profile-host';
import { MCP_SIGN_IN_OPTIONS, setupMcp, type McpSetupOptions } from './plugin';
import { addOption } from '../declarative';
import { MCP_CMD_PATTERN } from './types';
import { checkMcpUrl } from './definition';


/** agentio mcp add|list|remove: register remote MCP servers as agentio commands. */
export function registerMcpCommands(program: Command, takenIds: () => ReadonlySet<string>): void {
  const mcp = program.command('mcp').description('Turn remote MCP servers into agentio commands');

  const add = mcp
    .command('add')
    .description('Add an MCP server as the new command agentio <cmd>, signing in as its first profile')
    .argument('<cmd>', 'Command name, for example linear')
    .argument('<url>', 'Streamable HTTP endpoint')
    .option('--profile <name>', 'Profile name')
    .option('--read-only', 'Read-only profile: only tools annotated readOnlyHint (or --allow-tool) run')
    .option('--no-browser', 'Print the sign-in URL and paste the redirect back, without opening a browser (SSH, remote boxes)');
  for (const option of MCP_SIGN_IN_OPTIONS) addOption(add, option);
  add.action(async (cmd: string, url: string, options: Record<string, unknown>) => {
      try {
        if (!MCP_CMD_PATTERN.test(cmd)) throw new CliError('INVALID_PARAMS', 'Command name must be lowercase letters, digits and dashes: ' + cmd);
        // Another profile of a server already added is added like any profile: one way to do each thing.
        if ((await mcpDefinitions())[cmd]) {
          throw new CliError('INVALID_PARAMS', cmd + ' already exists', 'Add a profile to it: agentio ' + cmd + ' profile add --profile <name>');
        }
        if (takenIds().has(cmd)) throw new CliError('INVALID_PARAMS', '"' + cmd + '" is already an agentio command', 'Pick another name');
        checkMcpUrl(url);
        const { profile, readOnly, browser, ...signIn } = options;
        await addProfileWithSetup(cmd, (o, context) => setupMcp(cmd, { ...o, ...signIn, url } as McpSetupOptions, context, null), {
          profile: profile as string | undefined,
          readOnly: readOnly === true,
          noBrowser: browser === false,
        });
        console.log('Try: agentio ' + cmd + ' tools');
      } catch (error) {
        handleError(error);
      }
    });

  addExamples(add, 'Examples:\n\n  agentio mcp add linear https://mcp.linear.app/mcp\n  agentio mcp add linear https://mcp.linear.app/mcp --profile work\n  agentio mcp add wiki https://example.com/mcp --bearer $TOKEN --read-only\n  agentio mcp add linear https://mcp.linear.app/mcp --no-browser   # SSH: open the URL on your laptop, paste the address bar back\n\nAnother profile of a server already added:\n\n  agentio linear profile add --profile personal');

  const list = mcp
    .command('list')
    .description('List MCP commands')
    .option('--json', 'Output JSON')
    .action(async (options: { json?: boolean }) => {
      try {
        const definitions = await mcpDefinitions();
        const profileCounts = new Map((await listProfiles()).map(({ service, profiles }) => [service, profiles.length]));
        const rows = Object.entries(definitions).map(([cmd, entry]) => ({
          cmd,
          url: entry.url,
          name: entry.displayName,
          protocol: entry.era ? entry.era.kind + ' ' + entry.era.protocolVersion : undefined,
          tools: entry.catalog.tools.length,
          profiles: profileCounts.get(cmd) ?? 0,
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
        await removeMcpDefinition(cmd);
        console.log('Removed ' + cmd);
      } catch (error) {
        handleError(error);
      }
    });
  addExamples(remove, 'Examples:\n\n  agentio mcp remove linear');
}
