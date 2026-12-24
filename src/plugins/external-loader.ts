import type { RegisteredDeclarativePlugin } from './types';
import { readdir } from 'node:fs/promises';
import { delimiter, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeclarativePlugin } from './types';

function pluginExport(module: Record<string, unknown>, source: string): RegisteredDeclarativePlugin {
  const candidate = module.default ?? module.plugin;
  if (!candidate) throw new Error(`External plugin ${source} has no default or named "plugin" export`);
  if (!isDeclarativePlugin(candidate)) {
    throw new Error(`External plugin ${source} must use the declarative Agentio plugin contract`);
  }
  return candidate;
}

async function loadFile(path: string): Promise<RegisteredDeclarativePlugin> {
  const module = await import(pathToFileURL(resolve(path)).href) as Record<string, unknown>;
  return pluginExport(module, path);
}

async function pluginFiles(path: string): Promise<string[]> {
  const absolute = resolve(path);
  const extension = extname(absolute);
  if (extension === '.js' || extension === '.mjs' || extension === '.ts') return [absolute];
  const entries = await readdir(absolute, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && /\.(?:m?js|ts)$/.test(entry.name) && !entry.name.endsWith('.d.ts'))
    .map((entry) => resolve(absolute, entry.name))
    .sort();
}

/**
 * Load explicitly trusted plugin files/directories. Nothing is scanned unless
 * AGENTIO_PLUGIN_PATHS is set. Paths use the platform PATH delimiter.
 */
export async function loadExternalPlugins(raw = process.env.AGENTIO_PLUGIN_PATHS): Promise<RegisteredDeclarativePlugin[]> {
  if (process.env.AGENTIO_SAFE_MODE === '1') return [];
  return loadPluginPaths(raw);
}

/** Load explicit paths regardless of safe mode, for the verifier command. */
export async function loadPluginPaths(raw?: string): Promise<RegisteredDeclarativePlugin[]> {
  if (!raw?.trim()) return [];
  const paths = raw.split(delimiter).map((path) => path.trim()).filter(Boolean);
  const files = (await Promise.all(paths.map(pluginFiles))).flat();
  const plugins: RegisteredDeclarativePlugin[] = [];
  for (const file of files) plugins.push(await loadFile(file));
  return plugins;
}
