import { Command } from 'commander';
import { registerMcpCommands } from './plugins/mcp/commands';
import { activatePluginRegistry, DEFAULT_PLUGIN_REGISTRY, getPluginRegistry, registerServiceCommands, setStoredPlugins } from './plugins/registry';
import type { PluginRegistry } from './plugins/plugin-registry';
import type { RegisteredServicePlugin } from './plugins/types';

// Agentio utilities
import { registerDocsCommand } from './commands/docs';
import { registerDaemonCommands } from './commands/daemon';
import { registerDoctorCommand } from './commands/doctor';
import { registerGitHubVaultSecretCommands } from './commands/github-vault-secrets';
import { registerKeyCommands } from './commands/key';
import { registerLoginCommands } from './commands/login';
import { registerPluginCommands } from './commands/plugin';
import { registerProfileCommands } from './commands/profile';
import { registerReauthCommand } from './commands/reauth';
import { registerSkillCommand } from './commands/skill';
import { registerStatusCommand } from './commands/status';
import { registerUpdateCommand } from './commands/update';
import { registerUsageCommand } from './commands/usage';
import { maybeAutoUpdate } from './commands/auto-update';
import { registerVaultCommands } from './commands/vault';
import { vaultExists } from './vault/vault';
import { hubTooOldToManageError, isRemoteMode, remoteCanManageProfiles, remoteCannotManageError, remoteModeError } from './auth/remote';
import { CliError, handleError } from './utils/errors';
import { enterJsonMode } from './utils/output';
import { agentioVersion } from './utils/version';
import { setUsageCommand } from './usage/context';

/** `base` holds the plugins that ship with the process; `stored` the ones defined in the vault (MCP servers). */
export function createProgram(base: PluginRegistry = DEFAULT_PLUGIN_REGISTRY, stored: readonly RegisteredServicePlugin[] = []): Command {
  activatePluginRegistry(base);
  setStoredPlugins(stored);
  const registry = getPluginRegistry();
  const program = new Command();

  function setGroup(name: string, group: string): void {
    const cmd = program.commands.find((c) => c.name() === name);
    if (cmd) cmd.helpGroup(group);
  }

  program
    .name('agentio')
    .description('CLI for LLM agents to interact with communication and tracking services')
    .version(agentioVersion());

  registerServiceCommands(program, registry);
  registerGitHubVaultSecretCommands(program);

  // Agentio utilities
  registerDocsCommand(program);
  registerDaemonCommands(program);
  registerDoctorCommand(program);
  registerKeyCommands(program);
  registerLoginCommands(program);
  registerMcpCommands(program, () => new Set([...registry.plugins.map((plugin) => plugin.id), ...program.commands.map((c) => c.name())]));
  registerPluginCommands(program);
  registerProfileCommands(program, registry);
  registerReauthCommand(program);
  registerSkillCommand(program);
  registerStatusCommand(program);
  registerUpdateCommand(program);
  registerUsageCommand(program);
  registerVaultCommands(program);

  // `setup` and `config` were folded into `vault` in 2.0. Keep hidden stubs so
  // the old names fail with a pointer to the new command rather than
  // commander's generic "unknown command" noise.
  for (const [removed, replacement] of [
    ['setup', 'agentio vault init'],
    ['config', 'agentio vault export | import | clear'],
  ]) {
    program
      .command(removed, { hidden: true })
      .allowUnknownOption()
      .allowExcessArguments()
      .action(() => {
        console.error(`Error [INVALID_PARAMS]: \`agentio ${removed}\` was removed in 2.0`);
        console.error(`Suggestion: use \`${replacement}\` (see: agentio vault --help)`);
        process.exit(1);
      });
  }

  const BYPASS_COMMANDS = new Set(['docs', 'update', 'doctor', 'vault', 'login', 'logout', 'plugin']);
  // Profile subcommands an agent may run, given a key the owner marked canManageProfiles.
  const MANAGED_PROFILE_COMMANDS = new Set(['add', 'rename', 'remove', 'reauth']);
  // Owner-only on the hub host: they touch the vault or the daemon. The top-level `reauth` is the bulk one.
  const LOCAL_ONLY_COMMANDS = new Set(['vault', 'key', 'daemon', 'reauth', 'usage', 'mcp']);
  // `mcp` subcommands that change which MCP servers the hub holds, given the same right.
  const MANAGED_MCP_COMMANDS = new Set(['add', 'remove']);

  program.hook('preAction', async (_thisCommand, actionCommand) => {
    const commandPath: string[] = [];
    for (let cmd: Command | null = actionCommand; cmd?.parent; cmd = cmd.parent) commandPath.unshift(cmd.name());
    setUsageCommand(commandPath);
    await maybeAutoUpdate(commandPath);
    enterJsonMode(actionCommand);
    const name = actionCommand.name();
    const parent = actionCommand.parent?.name();

    if (isRemoteMode()) {
      // These reach the hub as a write; refuse before any OAuth or token dance when the key may not.
      if ((parent === 'profile' && MANAGED_PROFILE_COMMANDS.has(name)) || (parent === 'mcp' && MANAGED_MCP_COMMANDS.has(name))) {
        try {
          const allowed = await remoteCanManageProfiles();
          if (allowed === undefined) throw hubTooOldToManageError();
          if (!allowed) throw remoteCannotManageError();
        } catch (err) {
          handleError(err);
        }
        return;
      }
      // `vault status` only reports, and in remote mode it names the hub; `mcp list` shows the servers the hub lets this key see.
      const reportsOnly = (parent === 'vault' && name === 'status') || (parent === 'mcp' && name === 'list');
      const localOnly =
        !reportsOnly &&
        (LOCAL_ONLY_COMMANDS.has(name) ||
          (parent && LOCAL_ONLY_COMMANDS.has(parent)) ||
          (parent === 'profile' && name !== 'list'));
      if (localOnly) {
        const full = parent && parent !== 'agentio' ? `${parent} ${name}` : name;
        // Naming the hub decodes the token, which throws when it is malformed.
        try {
          throw remoteModeError(`\`agentio ${full}\``);
        } catch (err) {
          handleError(err);
        }
      }
      return;
    }

    // Top-level bypass commands OR any subcommand of a bypass command.
    if (BYPASS_COMMANDS.has(name) || (parent && BYPASS_COMMANDS.has(parent))) {
      return;
    }
    // Probing the daemon reads nothing from the vault.
    if (parent === 'daemon' && name === 'status') {
      return;
    }

    let exists: boolean;
    try {
      exists = await vaultExists();
    } catch (err) {
      handleError(err);
    }
    if (!exists) {
      handleError(new CliError('VAULT_NOT_CONFIGURED', 'No vault configured', 'Run: agentio vault init'));
    }
  });

  // Setup
  for (const n of ['vault', 'login', 'logout', 'status', 'doctor', 'update']) setGroup(n, 'Setup');

  // Services
  for (const { id } of registry.plugins) setGroup(id, 'Services');

  // Advanced
  for (const n of ['daemon', 'key', 'plugin', 'profile', 'usage']) setGroup(n, 'Advanced');

  // Show help (exit 0) when no command is provided
  program.action(() => {
    program.help();
  });

  program.addHelpText(
    'after',
    '\nFor agent/LLM usage: run `agentio skill <service>` to dump a full SKILL.md, or `agentio docs` for the machine-readable command index.\n',
  );

  // agentio's own options (only --version) count only before the command, so
  // a command can have a --version of its own: kite canvas image --version 3.
  // Set last, on the program alone: the commands made above do not inherit it,
  // so their options still work before or after their subcommands.
  program.enablePositionalOptions();

  return program;
}
