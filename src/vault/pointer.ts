import { readFile, unlink, mkdir } from 'node:fs/promises';
import { writePrivateFile } from './private-file';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, dirname, isAbsolute, relative, resolve } from 'node:path';

/**
 * The directory that holds the vault, passphrase, pointer, token and caches.
 * AGENTIO_HOME replaces it outright, so a dev checkout can keep its own vault
 * away from the installed CLI's.
 */
export function configDir(): string {
  const override = process.env.AGENTIO_HOME?.trim();
  if (override) return resolve(override);
  return join(process.env.HOME || homedir(), '.config', 'agentio');
}

/**
 * Under `bun test`, files in the config directory (vault, pointer, token) may
 * only ever be written inside the OS temp directory. A test that forgets to
 * point HOME at a temp dir must fail loudly, not touch the real, synced files.
 */
export function assertTestWritable(path: string, what: string): void {
  if (process.env.NODE_ENV !== 'test') return;
  const rel = relative(tmpdir(), path);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Refusing to write a ${what} outside ${tmpdir()} during tests: ${path}`);
  }
}

export function pointerPath(): string {
  return join(configDir(), 'vault.path');
}

export async function pointerExists(): Promise<boolean> {
  return existsSync(pointerPath());
}

export async function readPointer(): Promise<string | null> {
  const path = pointerPath();
  if (!existsSync(path)) return null;
  const content = await readFile(path, 'utf-8');
  return content.trim();
}

export async function writePointer(vaultPath: string): Promise<void> {
  assertTestWritable(pointerPath(), 'vault pointer');
  const dir = dirname(pointerPath());
  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  await writePrivateFile(pointerPath(), `${vaultPath}\n`);
}

export async function deletePointer(): Promise<void> {
  const path = pointerPath();
  assertTestWritable(path, 'vault pointer');
  if (existsSync(path)) {
    await unlink(path);
  }
}
