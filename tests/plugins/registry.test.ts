import { describe, expect, test } from 'bun:test';
import { Command } from 'commander';
import { ALL_SERVICES } from '../../src/types/config';
import { findCredentialLifecycle } from '../../src/plugins/credential-lifecycles';
import { jiraCredentialLifecycle } from '../../src/plugins/jira/lifecycle';
import { googleCamelCredentialLifecycle, googleSnakeCredentialLifecycle } from '../../src/plugins/google/shared';
import {
  findServicePlugin,
  registerServiceCommands,
  SERVICE_PLUGINS,
  SERVICE_REGISTRY,
} from '../../src/plugins/registry';
import { isLegacyServicePlugin, type RegisteredServicePlugin } from '../../src/plugins/types';
import { PluginRegistry } from '../../src/plugins/plugin-registry';

const SERVICE_ORDER = [
  'chatgpt',
  'claude',
  'confluence',
  'discourse',
  'dropbox',
  'elastic',
  'falco',
  'gcal',
  'gchat',
  'gdocs',
  'gdrive',
  'github',
  'gmail',
  'gsheets',
  'gslides',
  'gscript',
  'gtasks',
  'jev',
  'jira',
  'kite',
  'memory',
  'metube',
  'higgsfield',
  'notes',
  'pagerio',
  'picsi',
  'recommand',
  'revolut',
  'rss',
  'secrets',
  'slack',
  'spotify',
  'sql',
  'whatsapp',
];

describe('service plugin registry', () => {
  test('validates external catalogs at runtime', () => {
    const valid = {
      apiVersion: 1 as const,
      id: 'acme-linear',
      displayName: 'Linear',
      description: 'Work with Linear issues',
      registerCommands: () => {},
    };
    expect(new PluginRegistry([valid]).find('acme-linear')).toBe(valid);
    expect(() => new PluginRegistry([{ ...valid, id: 'Bad Id' }])).toThrow(/Invalid service id/);
    expect(() => new PluginRegistry([{ ...valid, id: 'vault' }])).toThrow(/reserved by Agentio/);
    expect(() => new PluginRegistry([valid, valid])).toThrow(/Duplicate service id/);
    expect(() => new PluginRegistry([{ ...valid, apiVersion: 2 as 1 }])).toThrow(/Unsupported plugin API version/);
    const declarative = {
      apiVersion: 1 as const,
      id: 'acme',
      displayName: 'Acme',
      description: 'Acme service',
      commands: [{ path: 'things list', description: 'List things', examples: ['agentio acme things list'], run: async () => [] }],
    };
    expect(() => new PluginRegistry([{ ...declarative, commands: [{ ...declarative.commands[0], path: 'profile add' }] }])).toThrow(/reserved/);
    expect(() => new PluginRegistry([{ ...declarative, commands: [{ ...declarative.commands[0], path: 'Bad path' }] }])).toThrow(/invalid command path/);
  });
  test('refuses `profile add` options that are malformed or take a flag the host owns', () => {
    const profile = { setup: async () => ({ credentials: {}, suggestedProfileName: 'default' }), validate: async () => ({ valid: true }) };
    const plugin = (addOptions: Array<{ flags: string; description: string }>) => ({
      apiVersion: 1 as const,
      id: 'acme',
      displayName: 'Acme',
      description: 'Acme service',
      profile: { ...profile, addOptions },
      commands: [{ path: 'things', description: 'List things', examples: ['agentio acme things'], run: async () => [] }],
    });
    expect(new PluginRegistry([plugin([{ flags: '--token <t>', description: 'Token' }])]).find('acme')).toBeDefined();
    for (const flags of ['--profile <name>', '--read-only', '--no-browser', '-p, --profile <name>', '--json']) {
      expect(() => new PluginRegistry([plugin([{ flags, description: 'x' }])])).toThrow(/redeclares host option/);
    }
    for (const flags of ['token', '-t', '--Token <t>', '']) {
      expect(() => new PluginRegistry([plugin([{ flags, description: 'x' }])])).toThrow(/invalid option flags/);
    }
  });

  test('a repeatable option gathers every value, a plain one keeps the last', async () => {
    const { addOption } = await import('../../src/plugins/declarative');
    const command = new Command().exitOverride();
    addOption(command, { flags: '--header <h>', description: 'Header', repeatable: true });
    addOption(command, { flags: '--scope <s>', description: 'Scope' });
    command.parse(['--header', 'A: 1', '--scope', 'x', '--header', 'B: 2', '--scope', 'y'], { from: 'user' });
    expect(command.opts()).toEqual({ header: ['A: 1', 'B: 2'], scope: 'y' });
    const none = new Command().exitOverride();
    addOption(none, { flags: '--header <h>', description: 'Header', repeatable: true });
    none.parse([], { from: 'user' });
    expect(none.opts().header).toBeUndefined();
  });

  test('is the complete, ordered service catalog', () => {
    const ids: string[] = SERVICE_REGISTRY.map((service) => service.id);

    expect(ids).toEqual(SERVICE_ORDER);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual([...ALL_SERVICES, 'rss'].sort());
  });

  test('contains convention-compliant migrated plugins', () => {
    const ids: string[] = SERVICE_PLUGINS.map((plugin) => plugin.id);
    expect(ids).toEqual(SERVICE_ORDER);
    for (const plugin of SERVICE_PLUGINS) {
      expect(plugin.apiVersion).toBe(1);
      expect(plugin.displayName.length).toBeGreaterThan(0);
      expect(plugin.description.length).toBeGreaterThan(0);
    }
  });

  test('registers every service command exactly once in catalog order', () => {
    const program = new Command();
    registerServiceCommands(program);

    expect(program.commands.map((command) => command.name())).toEqual(SERVICE_ORDER);
  });

  test('every profile-backed plugin registers its own `profile add` command', () => {
    const program = new Command();
    registerServiceCommands(program);

    // The host's global `profile add <service>` dispatches to the plugin hook,
    // but each service must also surface `agentio <service> profile add`.
    // The catalog is a const tuple, so widen to the host's own erased view
    // before reaching for optional hooks.
    const plugins: readonly RegisteredServicePlugin[] = SERVICE_REGISTRY;
    const missing = plugins.filter(isLegacyServicePlugin).filter((plugin) => plugin.profile?.setup).filter((plugin) => {
      const service = program.commands.find((command) => command.name() === plugin.id);
      const profile = service?.commands.find((command) => command.name() === 'profile');
      return !profile?.commands.some((command) => command.name() === 'add');
    });

    expect(missing.map((plugin) => plugin.id)).toEqual([]);
  });

  test('exposes profile hooks only for authenticated plugins', () => {
    const slack = findServicePlugin('slack');
    const jira = findServicePlugin('jira');
    const falco = findServicePlugin('falco');
    expect(findServicePlugin('rss')?.profile).toBeUndefined();
    expect(slack && isLegacyServicePlugin(slack) && slack.profile?.createClient).toBeFunction();
    for (const id of ['gmail', 'gslides', 'jira', 'confluence', 'dropbox', 'github', 'revolut', 'falco', 'spotify']) {
      const plugin = findServicePlugin(id);
      expect(plugin?.profile?.reauthenticate).toBeFunction();
    }
    expect(jira && isLegacyServicePlugin(jira) ? jira.credentialLifecycle?.secretFields : undefined).toEqual(['refreshToken']);
    expect(falco && isLegacyServicePlugin(falco) ? falco.credentialLifecycle?.secretFields : undefined).toEqual(['refreshToken']);
    expect(findServicePlugin('missing')).toBeUndefined();
  });

  test('exposes plugin lifecycle hooks to credential management without loading commands', () => {
    const lifecycle = (id: string) => {
      const plugin = findServicePlugin(id);
      return plugin && isLegacyServicePlugin(plugin) ? plugin.credentialLifecycle : undefined;
    };
    expect(findCredentialLifecycle('gmail')).toBe(googleSnakeCredentialLifecycle);
    expect(findCredentialLifecycle('gdocs')).toBe(googleCamelCredentialLifecycle);
    expect(findCredentialLifecycle('jira')).toBe(jiraCredentialLifecycle);
    expect(findCredentialLifecycle('confluence')).toBe(lifecycle('confluence'));
    expect(findCredentialLifecycle('dropbox')).toBe(lifecycle('dropbox'));
    expect(findCredentialLifecycle('revolut')).toBe(lifecycle('revolut'));
    expect(findCredentialLifecycle('falco')).toBe(lifecycle('falco'));
    expect(findCredentialLifecycle('spotify')).toBe(lifecycle('spotify'));
    expect(findCredentialLifecycle('slack')).toBeUndefined();
  });
});
