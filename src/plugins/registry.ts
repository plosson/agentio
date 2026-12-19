import type { Command } from 'commander';
import chatgpt from './chatgpt';
import claude from './claude';
import confluence from './confluence';
import discourse from './discourse';
import dropbox from './dropbox';
import elastic from './elastic';
import falco from './falco';
import gcal from './google/gcal';
import gchat from './google/gchat';
import gdocs from './google/gdocs';
import gdrive from './google/gdrive';
import github from './github';
import gmail from './google/gmail';
import gsheets from './google/gsheets';
import gslides from './google/gslides';
import gscript from './google/gscript';
import gtasks from './google/gtasks';
import jev from './jev';
import jira from './jira';
import kite from './kite';
import memory from './memory';
import notes from './notes';
import metube from './metube';
import higgsfield from './higgsfield';
import pagerio from './pagerio';
import picsi from './picsi';
import recommand from './recommand';
import revolut from './revolut';
import rss from './rss';
import secrets from './secrets';
import slack from './slack';
import spotify from './spotify';
import sql from './sql';
import whatsapp from './whatsapp';
import { isLegacyServicePlugin, type RegisteredServicePlugin, type SessionPlugin } from './types';
import { PluginRegistry } from './plugin-registry';
import { registerDeclarativePlugin } from './declarative';

/** Complete ordered catalog of in-tree service plugins. */
export const SERVICE_PLUGINS = [
  chatgpt,
  claude,
  confluence,
  discourse,
  dropbox,
  elastic,
  falco,
  gcal,
  gchat,
  gdocs,
  gdrive,
  github,
  gmail,
  gsheets,
  gslides,
  gscript,
  gtasks,
  jev,
  jira,
  kite,
  memory,
  metube,
  higgsfield,
  notes,
  pagerio,
  picsi,
  recommand,
  revolut,
  rss,
  secrets,
  slack,
  spotify,
  sql,
  whatsapp,
] as const satisfies readonly RegisteredServicePlugin[];

/**
 * The canonical service order for every Agentio command tree.
 *
 * Registration remains explicit so bundled builds include every service and
 * command ordering cannot depend on filesystem traversal.
 */
export const SERVICE_REGISTRY = SERVICE_PLUGINS;

export const DEFAULT_PLUGIN_REGISTRY = new PluginRegistry(SERVICE_REGISTRY);
let basePluginRegistry = DEFAULT_PLUGIN_REGISTRY;
let activePluginRegistry = DEFAULT_PLUGIN_REGISTRY;

/** The plugins that ship with this process, built-in and external. Drops any stored ones. */
export function activatePluginRegistry(registry: PluginRegistry): void {
  basePluginRegistry = registry;
  activePluginRegistry = registry;
}

/**
 * The services whose definitions are data in the vault (MCP servers), on top
 * of the base ones. Each call replaces the previous set, so a long-lived
 * process calls it again whenever the stored definitions change. A stored
 * plugin that takes a base id or fails validation is left out, never fatal.
 */
export function setStoredPlugins(plugins: readonly RegisteredServicePlugin[]): void {
  const taken = new Set<string>();
  const valid = plugins.filter((plugin) => {
    if (taken.has(plugin.id) || storedPluginRefusal(plugin) !== null) return false;
    taken.add(plugin.id);
    return true;
  });
  activePluginRegistry = valid.length === 0 ? basePluginRegistry : new PluginRegistry([...basePluginRegistry.plugins, ...valid]);
}

/** Why `plugin` cannot be a stored plugin here: its id is a base service's, or it fails validation. Null when it can. */
export function storedPluginRefusal(plugin: RegisteredServicePlugin): string | null {
  if (basePluginRegistry.find(plugin.id)) return `"${plugin.id}" is already an agentio command`;
  try {
    new PluginRegistry([plugin]);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return null;
}

export function getPluginRegistry(): PluginRegistry {
  return activePluginRegistry;
}

export function registerServiceCommands(program: Command, registry: PluginRegistry = DEFAULT_PLUGIN_REGISTRY): void {
  for (const service of registry.plugins) {
    if (isLegacyServicePlugin(service)) service.registerCommands(program);
    else registerDeclarativePlugin(program, service);
  }
}

export function findServicePlugin(id: string): RegisteredServicePlugin | undefined {
  return activePluginRegistry.find(id);
}

/** The session capability of a registered plugin, when it has one: its profiles live in the daemon. */
export function findSessionPlugin(id: string): SessionPlugin | undefined {
  const plugin = activePluginRegistry.find(id);
  return plugin && isLegacyServicePlugin(plugin) ? plugin.session : undefined;
}
