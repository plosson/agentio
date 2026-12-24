import { loadVault, updateVault } from '../vault/vault';
import { isRemoteMode, remoteCredentials, type CredentialReadOptions } from './remote';
import type { StoredCredentials } from '../types/tokens';
import type { ServiceName } from '../types/config';
import { recordLocalUse } from '../usage/client';

/** A profile's credentials. Locally they are read as stored; a hub refreshes them unless `refresh: false`. */
export async function getCredentials<T = Record<string, unknown>>(
  service: ServiceName,
  profile: string,
  options: CredentialReadOptions = {},
): Promise<T | null> {
  if (isRemoteMode()) return remoteCredentials<T>(service, profile, options);
  const { credentials } = await loadVault();
  const found = (credentials[service]?.[profile] as T) || null;
  await recordLocalUse(service, profile, found !== null);
  return found;
}

/** Add or replace a profile's credentials in `store`, in place. */
export function putCredentials(store: StoredCredentials, service: ServiceName, profile: string, data: object): void {
  store[service] ??= {};
  store[service][profile] = data as Record<string, unknown>;
}

export async function setCredentials(
  service: ServiceName,
  profile: string,
  data: object
): Promise<void> {
  await updateVault(({ credentials }) => putCredentials(credentials, service, profile, data));
}

/** Whether an already-loaded store holds anything for a profile. */
export function hasStored(store: StoredCredentials, service: ServiceName, profile: string): boolean {
  return !!store[service]?.[profile];
}

export async function getAllCredentials(): Promise<StoredCredentials> {
  return (await loadVault()).credentials;
}

export async function setAllCredentials(credentials: StoredCredentials): Promise<void> {
  await updateVault((vault) => { vault.credentials = credentials; });
}
