import type { OAuth2Client } from 'google-auth-library';
import { pluginCachePath, readPluginCache, writePluginCache } from '../../../config/plugin-cache';

interface DirectoryEntry {
  displayName: string;
  email?: string;
}

interface DirectoryFile {
  fetchedAt: string;
  syncToken?: string;
  users: Record<string, DirectoryEntry>;
}

const TTL_MS = 24 * 60 * 60 * 1000;
const READ_MASK = 'names,emailAddresses';
const SOURCE = 'DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE';

export function directoryPath(email: string): string {
  return pluginCachePath('gchat', email.toLowerCase(), 'directory');
}

export class GChatDirectory {
  private path: string;
  private readonly scope: string;
  private data: DirectoryFile | null = null;
  private loaded = false;

  constructor(email: string) {
    this.scope = email.toLowerCase();
    this.path = directoryPath(email);
  }

  lookup(userId: string): DirectoryEntry | undefined {
    return this.data?.users[userId];
  }

  lookupByEmail(email: string): { userId: string; entry: DirectoryEntry } | undefined {
    if (!this.data) return undefined;
    const target = email.toLowerCase();
    for (const [userId, entry] of Object.entries(this.data.users)) {
      if (entry.email?.toLowerCase() === target) return { userId, entry };
    }
    return undefined;
  }

  size(): number {
    return this.data ? Object.keys(this.data.users).length : 0;
  }

  fetchedAt(): string | undefined {
    return this.data?.fetchedAt;
  }

  filePath(): string {
    return this.path;
  }

  async ensureFresh(auth: OAuth2Client, options: { force?: boolean } = {}): Promise<void> {
    await this.load();

    if (options.force) {
      await this.fetchFull(auth);
      return;
    }

    if (!this.data) {
      await this.fetchFull(auth);
      return;
    }

    const ageMs = Date.now() - new Date(this.data.fetchedAt).getTime();
    if (ageMs < TTL_MS) return;

    if (this.data.syncToken) {
      try {
        await this.fetchIncremental(auth, this.data.syncToken);
        return;
      } catch {
        // syncToken expired or rejected; fall through to full fetch
      }
    }
    await this.fetchFull(auth);
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    this.data = await readPluginCache<DirectoryFile>('gchat', this.scope, 'directory');
  }

  private async save(): Promise<void> {
    if (!this.data) return;
    await writePluginCache('gchat', this.scope, 'directory', this.data);
  }

  private async fetchFull(auth: OAuth2Client): Promise<void> {
    const token = await auth.getAccessToken();
    if (!token.token) return;

    const users: Record<string, DirectoryEntry> = {};
    let pageToken: string | undefined;
    let syncToken: string | undefined;

    do {
      const params = new URLSearchParams({
        readMask: READ_MASK,
        sources: SOURCE,
        pageSize: '1000',
        requestSyncToken: 'true',
      });
      if (pageToken) params.set('pageToken', pageToken);

      const res = await fetch(
        `https://people.googleapis.com/v1/people:listDirectoryPeople?${params}`,
        { headers: { Authorization: `Bearer ${token.token}` } }
      );
      if (!res.ok) {
        throw new Error(`listDirectoryPeople failed: ${res.status} ${await res.text()}`);
      }
      const data = await res.json() as PeoplePage;

      for (const person of data.people ?? []) {
        ingest(users, person);
      }
      pageToken = data.nextPageToken;
      syncToken = data.nextSyncToken || syncToken;
    } while (pageToken);

    this.data = {
      fetchedAt: new Date().toISOString(),
      syncToken,
      users,
    };
    await this.save();
  }

  private async fetchIncremental(auth: OAuth2Client, syncToken: string): Promise<void> {
    if (!this.data) throw new Error('no base data');
    const token = await auth.getAccessToken();
    if (!token.token) throw new Error('no token');

    const users = { ...this.data.users };
    let pageToken: string | undefined;
    let nextSyncToken: string | undefined;

    do {
      const params = new URLSearchParams({
        readMask: READ_MASK,
        sources: SOURCE,
        pageSize: '1000',
        syncToken,
        requestSyncToken: 'true',
      });
      if (pageToken) params.set('pageToken', pageToken);

      const res = await fetch(
        `https://people.googleapis.com/v1/people:listDirectoryPeople?${params}`,
        { headers: { Authorization: `Bearer ${token.token}` } }
      );
      if (!res.ok) {
        throw new Error(`incremental sync failed: ${res.status}`);
      }
      const data = await res.json() as PeoplePage;

      for (const person of data.people ?? []) {
        const userId = personToUserId(person.resourceName);
        if (!userId) continue;
        if (person.metadata?.deleted) {
          delete users[userId];
        } else {
          ingest(users, person);
        }
      }
      pageToken = data.nextPageToken;
      nextSyncToken = data.nextSyncToken || nextSyncToken;
    } while (pageToken);

    this.data = {
      fetchedAt: new Date().toISOString(),
      syncToken: nextSyncToken || syncToken,
      users,
    };
    await this.save();
  }
}

function personToUserId(resourceName: string | undefined): string | undefined {
  if (!resourceName) return undefined;
  const id = resourceName.replace(/^people\//, '');
  return id ? `users/${id}` : undefined;
}

export interface Person {
  resourceName?: string;
  metadata?: { deleted?: boolean };
  names?: { displayName?: string }[];
  emailAddresses?: { value?: string }[];
}

interface PeoplePage {
  people?: Person[];
  nextPageToken?: string;
  nextSyncToken?: string;
}

function ingest(users: Record<string, DirectoryEntry>, person: Person): void {
  const userId = personToUserId(person.resourceName);
  if (!userId) return;
  const displayName = person.names?.[0]?.displayName;
  const email = person.emailAddresses?.[0]?.value;
  if (!displayName && !email) return;
  users[userId] = { displayName: displayName || email || userId, email };
}
