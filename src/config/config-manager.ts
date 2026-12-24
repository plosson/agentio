import { required } from '../utils/required';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { loadVault, updateVault } from '../vault/vault';
import { isRemoteMode, remoteDeleteMcpDefinition, remoteMcpDefinition, remoteMcpDefinitions, remoteProfiles, remoteSaveMcpDefinition } from '../auth/remote';
import { configDir } from '../vault/pointer';
import { ALL_SERVICES } from '../types/config';
import { CliError } from '../utils/errors';
import type { Config, ServiceName, ProfileEntry, ProfileValue } from '../types/config';
import type { McpServerEntry } from '../plugins/mcp/types';

const CONFIG_DIR = configDir();
const CONFIG_FILE = join(CONFIG_DIR, 'config.json'); // kept for backward-compat imports elsewhere

/**
 * Normalize a profile value to ProfileEntry format
 */
function normalizeProfile(entry: ProfileValue): ProfileEntry {
  return typeof entry === 'string' ? { name: entry } : entry;
}

/**
 * Get the profile name from a ProfileValue
 */
export function getProfileName(entry: ProfileValue): string {
  return typeof entry === 'string' ? entry : entry.name;
}

export async function ensureConfigDir(): Promise<void> {
  if (!existsSync(CONFIG_DIR)) {
    await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  }
}

export async function loadConfig(): Promise<Config> {
  const vault = await loadVault();
  return vault.config;
}

/** Atomic read-modify-write of the config; `mutate` runs under the vault write lock. */
export function updateConfig<T>(mutate: (config: Config) => T | Promise<T>): Promise<T> {
  return updateVault((vault) => mutate(vault.config));
}

/** Stored MCP definitions by command name, from the vault or, in remote mode, the ones the hub lets this key see. */
export async function mcpDefinitions(): Promise<Record<string, McpServerEntry>> {
  if (isRemoteMode()) return remoteMcpDefinitions();
  return (await loadConfig()).mcp ?? {};
}

/**
 * Change one stored MCP definition: `build` gets the current one (undefined for
 * a new name) and returns the next. In the vault this is one atomic write; in
 * remote mode the hub takes it only if no one changed it since it was read.
 */
export async function saveMcpDefinition<T>(
  cmd: string,
  build: (current: McpServerEntry | undefined) => { entry: McpServerEntry; result: T },
): Promise<T> {
  if (isRemoteMode()) {
    const current = await remoteMcpDefinition(cmd);
    const { entry, result } = build(current?.definition);
    await remoteSaveMcpDefinition(cmd, entry, current?.hash ?? null);
    return result;
  }
  return updateConfig((config) => {
    config.mcp ??= {};
    const all = config.mcp;
    const { entry, result } = build(all[cmd]);
    all[cmd] = entry;
    return result;
  });
}

/** Drop a stored MCP definition, once no profile of it is left. */
export async function removeMcpDefinition(cmd: string): Promise<void> {
  if (isRemoteMode()) return remoteDeleteMcpDefinition(cmd);
  await updateConfig((config) => {
    if (!config.mcp?.[cmd]) throw new CliError('NOT_FOUND', `No MCP command ${cmd}`);
    if ((config.profiles[cmd] ?? []).length > 0) throw new CliError('INVALID_PARAMS', `${cmd} still has profiles`, `Remove them first: agentio ${cmd} profile remove --profile <name>`);
    delete config.mcp[cmd];
  });
}

/**
 * The profiles of one service as `ProfileEntry`s, from the vault or, in remote
 * mode, from the hub's allow-listed view (whose readOnly already folds in the
 * key's flag). Every profile read below goes through here.
 */
async function profilesOf(service: ServiceName): Promise<ProfileEntry[]> {
  if (isRemoteMode()) {
    return (await remoteProfiles())
      .filter((r) => r.service === service)
      // An older or odd hub may send no description, or not a string: either way, none.
      .map((r) => ({ name: r.name, readOnly: r.readOnly || undefined, description: textOrUndefined(r.description) }));
  }
  const config = await loadConfig();
  return (config.profiles[service] || []).map(normalizeProfile);
}

const textOrUndefined = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

/** Stable built-in ordering followed by external/stored plugin ids. */
async function configuredServiceIds(): Promise<ServiceName[]> {
  if (isRemoteMode()) {
    const ids = new Set((await remoteProfiles()).map((profile) => profile.service));
    return [...ALL_SERVICES.filter((service) => ids.delete(service)), ...[...ids].sort()];
  }
  const ids = new Set(Object.keys((await loadConfig()).profiles));
  return [...ALL_SERVICES.filter((service) => ids.delete(service)), ...[...ids].sort()];
}

export async function getProfile(
  service: ServiceName,
  profileName: string
): Promise<string | null> {
  return (await resolveProfile(service, profileName)).profile;
}

export type ResolveProfileResult =
  | { profile: string; readOnly?: boolean }
  | { profile: null; error: 'none' }
  | { profile: null; error: 'multiple'; names: string[] };

/**
 * Resolve profile name for a service.
 * - If profileName is provided, validates it exists
 * - If not provided and exactly 1 profile exists, returns that profile
 * - Returns null if no profiles exist or if multiple profiles exist without explicit selection
 * - Also returns the readOnly status of the resolved profile
 */
export async function resolveProfile(
  service: ServiceName,
  profileName?: string
): Promise<ResolveProfileResult> {
  const serviceProfiles = await profilesOf(service);

  if (profileName) {
    // Explicit profile requested - validate it exists
    const entry = serviceProfiles.find((p) => p.name === profileName);
    return entry ? { profile: entry.name, readOnly: entry.readOnly } : { profile: null, error: 'none' };
  }

  // No profile specified - check if we can auto-select
  if (serviceProfiles.length === 0) return { profile: null, error: 'none' };
  if (serviceProfiles.length === 1) {
    return { profile: serviceProfiles[0].name, readOnly: serviceProfiles[0].readOnly };
  }

  // Multiple profiles exist - user must specify
  return { profile: null, error: 'multiple', names: serviceProfiles.map((p) => p.name) };
}

export interface SetProfileOptions {
  readOnly?: boolean;
  /** Absent leaves an existing description alone; empty clears it. */
  description?: string;
}

/** Long enough for a sentence or two, short enough to keep a profile list scannable. */
export const MAX_DESCRIPTION_LENGTH = 300;

/**
 * A description as stored: trimmed, and undefined when empty. One line, so
 * each profile stays one row in a list; checked here for every writer.
 */
export function normalizeDescription(description: string): string | undefined {
  const trimmed = description.trim();
  if (/(?=\p{ASCII})\p{Cc}/u.test(trimmed)) {
    throw new CliError('INVALID_PARAMS', 'A profile description must be a single line', 'Remove line breaks and tabs');
  }
  if (trimmed.length > MAX_DESCRIPTION_LENGTH) {
    throw new CliError('INVALID_PARAMS', `A profile description is limited to ${MAX_DESCRIPTION_LENGTH} characters (got ${trimmed.length})`,
      'Shorten it');
  }
  return trimmed || undefined;
}

/** Index of the profile in its service's list, whatever form the entry takes; -1 when absent. */
export function findProfileIndex(config: Config, service: ServiceName, profileName: string): number {
  return config.profiles[service]?.findIndex((p) => getProfileName(p) === profileName) ?? -1;
}

export function hasProfile(config: Config, service: ServiceName, profileName: string): boolean {
  return findProfileIndex(config, service, profileName) !== -1;
}

/** The stored shape of a profile entry. The one place it is built. */
export function profileEntry(name: string, options?: SetProfileOptions): ProfileEntry {
  const description = options?.description === undefined ? undefined : normalizeDescription(options.description);
  return { name, ...(options?.readOnly ? { readOnly: true } : {}), ...(description ? { description } : {}) };
}

/** The options an existing entry carries, whatever form it is stored in. */
export function optionsOf(entry: ProfileValue): SetProfileOptions {
  const { readOnly, description } = normalizeProfile(entry);
  return { readOnly, description };
}

/**
 * `entry` with its read-only flag set, changing nothing else: an entry whose
 * flag already agrees stays in the form it is stored in (a bare string, an
 * explicit `readOnly: false`, keys agentio does not model).
 */
function withReadOnly(entry: ProfileValue, readOnly: boolean): ProfileValue {
  if ((normalizeProfile(entry).readOnly === true) === readOnly) return entry;
  const changed = { ...normalizeProfile(entry) };
  if (readOnly) changed.readOnly = true;
  else delete changed.readOnly;
  return changed;
}

/**
 * `entry` with its description set, or cleared when `description` normalizes
 * to nothing, changing nothing else. A bare string stays one when there is
 * nothing to add.
 */
function withDescription(entry: ProfileValue, description: string): ProfileValue {
  const normalized = normalizeDescription(description);
  if (normalizeProfile(entry).description === normalized) return entry;
  const changed = { ...normalizeProfile(entry) };
  if (normalized) changed.description = normalized;
  else delete changed.description;
  return changed;
}

/**
 * Add or replace a profile entry in `config`, in place. A new entry is built
 * afresh; an existing one keeps its stored form, its read-only flag follows
 * `options`, and its description changes only when `options` states one.
 */
export function putProfileEntry(
  config: Config,
  service: ServiceName,
  profileName: string,
  options?: SetProfileOptions
): void {
  const existingIndex = findProfileIndex(config, service, profileName);
  config.profiles[service] ??= [];
  const serviceProfiles = config.profiles[service];
  if (existingIndex === -1) serviceProfiles.push(profileEntry(profileName, options));
  else {
    let entry = withReadOnly(serviceProfiles[existingIndex], !!options?.readOnly);
    if (options?.description !== undefined) entry = withDescription(entry, options.description);
    serviceProfiles[existingIndex] = entry;
  }
}

/** The entry at `index`, renamed in place, keeping every other field it carries. */
export function renameProfileEntry(config: Config, service: ServiceName, index: number, to: string): void {
  const entry = required(config.profiles[service])[index];
  required(config.profiles[service])[index] = typeof entry === 'string' ? to : { ...entry, name: to };
}

/** The `service/name` form a key's allow-list holds. */
export const profileRef = (service: string, name: string): string => `${service}/${name}`;

/**
 * True when `name` is something every plain object already has (`__proto__`,
 * `constructor`, `toString`, ...). Profiles, credentials and MCP servers are kept
 * in plain objects keyed by name, so such a name would read or replace the object's
 * own machinery instead of an entry; it is refused wherever a name comes in.
 */
export function isInheritedName(name: string): boolean {
  return name in Object.prototype;
}

/** A configured profile, flattened. */
export interface ProfileRef {
  service: ServiceName;
  name: string;
  readOnly?: boolean;
  description?: string;
}

/** Every configured profile, in ALL_SERVICES order. */
export async function listProfileRefs(): Promise<ProfileRef[]> {
  return (await listProfiles()).flatMap(({ service, profiles }) =>
    profiles.map((p) => ({ service, name: p.name, readOnly: p.readOnly, description: p.description })),
  );
}

export async function listProfiles(service?: ServiceName): Promise<{
  service: ServiceName;
  profiles: ProfileEntry[];
}[]> {
  const services = service ? [service] : await configuredServiceIds();
  return Promise.all(services.map(async (svc) => ({ service: svc, profiles: await profilesOf(svc) })));
}

/**
 * Check if a profile is read-only
 */
export async function isProfileReadOnly(
  service: ServiceName,
  profileName: string
): Promise<boolean> {
  return (await profilesOf(service)).find((p) => p.name === profileName)?.readOnly === true;
}

/**
 * Change what an existing profile's entry says about it, in one vault write:
 * its read-only flag, its description (an empty string clears it), or both.
 * Whatever `changes` leaves out stays as it is. False when no such profile
 * exists. An invalid description is refused before the vault is touched.
 */
export async function updateProfileEntry(
  service: ServiceName,
  profileName: string,
  changes: SetProfileOptions
): Promise<boolean> {
  if (changes.description !== undefined) normalizeDescription(changes.description);
  return updateConfig((config) => {
    const index = findProfileIndex(config, service, profileName);
    if (index === -1) return false;
    const serviceProfiles = required(config.profiles[service]);
    let entry = serviceProfiles[index];
    if (changes.readOnly !== undefined) entry = withReadOnly(entry, changes.readOnly);
    if (changes.description !== undefined) entry = withDescription(entry, changes.description);
    serviceProfiles[index] = entry;
    return true;
  });
}

/** Set the read-only status of a profile; false when it does not exist. */
export function setProfileReadOnly(service: ServiceName, profileName: string, readOnly: boolean): Promise<boolean> {
  return updateProfileEntry(service, profileName, { readOnly });
}

export { CONFIG_DIR, CONFIG_FILE };
