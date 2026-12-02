import { readFile, writeFile, rename, unlink, mkdir } from 'fs/promises';
import { existsSync } from 'fs';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'crypto';
import { dirname, join } from 'path';
import { CliError } from '../utils/errors';
import { configDir, readPointer, assertTestWritable } from './pointer';

export interface StoredPasskey {
  /** Credential id, base64url. */
  id: string;
  name: string;
  /** COSE public key, base64url. */
  publicKey: string;
  counter: number;
  transports: string[];
  /** ISO timestamp. */
  createdAt: string;
  lastUsedAt: string | null;
  /** base64url, 32 bytes. */
  prfSalt: string;
  /** base64url of IV || ciphertext || tag. */
  wrapped: string;
}

export interface NotifyTarget {
  url: string;
  profile: string;
  hubUrl: string;
}

export interface PasskeyFile {
  version: 1;
  /** The vault this file belongs to (readPointer() at write time). */
  vaultPath: string;
  /** base64url, 32 bytes. */
  userHandle: string;
  passkeys: StoredPasskey[];
  notify: NotifyTarget | null;
}

const HKDF_INFO = 'agentio passkey unlock v1';
const IV_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;

/** Where the passkeys live, next to the vault pointer. */
export function passkeyStorePath(): string {
  return join(configDir(), 'passkeys.json');
}

/** 32 random bytes, base64url: a PRF salt or a WebAuthn user handle. */
export function newSalt(): string {
  return randomBytes(32).toString('base64url');
}

function wrappingKey(prfOutput: Uint8Array, prfSalt: Uint8Array): Buffer {
  return Buffer.from(hkdfSync('sha256', prfOutput, prfSalt, HKDF_INFO, KEY_LEN));
}

/** Encrypts the vault passphrase under a key derived from a passkey's PRF output. */
export function wrapPassphrase(passphrase: string, prfOutput: Uint8Array, prfSalt: Uint8Array): string {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', wrappingKey(prfOutput, prfSalt), iv);
  const ct = Buffer.concat([cipher.update(passphrase, 'utf-8'), cipher.final()]);
  return Buffer.concat([iv, ct, cipher.getAuthTag()]).toString('base64url');
}

/** Reverses wrapPassphrase. Any failure, including a GCM tag mismatch, is AUTH_FAILED. */
export function unwrapPassphrase(wrapped: string, prfOutput: Uint8Array, prfSalt: Uint8Array): string {
  const fail = () => new CliError('AUTH_FAILED', 'This passkey could not unlock the vault');
  try {
    if (prfOutput.length !== KEY_LEN || prfSalt.length !== 32) throw fail();
    if (!/^[A-Za-z0-9_-]+$/.test(wrapped)) throw fail();
    const blob = Buffer.from(wrapped, 'base64url');
    if (blob.length < IV_LEN + TAG_LEN + 1) throw fail();
    const iv = blob.subarray(0, IV_LEN);
    const tag = blob.subarray(blob.length - TAG_LEN);
    const ct = blob.subarray(IV_LEN, blob.length - TAG_LEN);
    const decipher = createDecipheriv('aes-256-gcm', wrappingKey(prfOutput, prfSalt), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf-8');
  } catch {
    throw fail();
  }
}

async function freshFile(): Promise<PasskeyFile> {
  return {
    version: 1,
    vaultPath: (await readPointer()) ?? '',
    userHandle: newSalt(),
    passkeys: [],
    notify: null,
  };
}

const isStr = (v: unknown): v is string => typeof v === 'string';

function isPasskey(v: any): v is StoredPasskey {
  return (
    !!v && typeof v === 'object' &&
    isStr(v.id) && isStr(v.name) && isStr(v.publicKey) &&
    typeof v.counter === 'number' && Number.isInteger(v.counter) && v.counter >= 0 &&
    Array.isArray(v.transports) && v.transports.every(isStr) &&
    isStr(v.createdAt) && (v.lastUsedAt === null || isStr(v.lastUsedAt)) &&
    isStr(v.prfSalt) && isStr(v.wrapped)
  );
}

function isNotify(v: any): v is NotifyTarget {
  return !!v && typeof v === 'object' && isStr(v.url) && isStr(v.profile) && isStr(v.hubUrl);
}

function isPasskeyFile(v: any): v is PasskeyFile {
  return (
    !!v && typeof v === 'object' && !Array.isArray(v) &&
    v.version === 1 && isStr(v.vaultPath) && isStr(v.userHandle) &&
    Array.isArray(v.passkeys) && v.passkeys.every(isPasskey) &&
    (v.notify === null || isNotify(v.notify))
  );
}

/**
 * Reads the store. No file, or a file written for another vault, gives a fresh
 * in-memory store (nothing is written). A file that does not parse is a
 * CONFIG_ERROR and is never overwritten here.
 */
export async function loadPasskeys(): Promise<PasskeyFile> {
  const path = passkeyStorePath();
  if (!existsSync(path)) return freshFile();
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, 'utf-8'));
  } catch {
    parsed = undefined;
  }
  if (!isPasskeyFile(parsed)) {
    throw new CliError(
      'CONFIG_ERROR',
      'passkeys.json is unreadable',
      `Fix or delete ${path}; the passphrase still unlocks the vault`,
    );
  }
  if (parsed.vaultPath !== ((await readPointer()) ?? '')) return freshFile();
  return parsed;
}

/** Writes the store atomically (temp file in the same directory, then rename), mode 0600. */
export async function savePasskeys(file: PasskeyFile): Promise<void> {
  const path = passkeyStorePath();
  assertTestWritable(path, 'passkey store');
  const dir = dirname(path);
  if (!existsSync(dir)) await mkdir(dir, { recursive: true, mode: 0o700 });
  const data: PasskeyFile = { ...file, version: 1, vaultPath: (await readPointer()) ?? '' };
  const tmp = `${path}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

/** Deletes the store if present. */
export async function clearPasskeys(): Promise<void> {
  const path = passkeyStorePath();
  assertTestWritable(path, 'passkey store');
  await unlink(path).catch((err) => {
    if (err?.code !== 'ENOENT') throw err;
  });
}

// Read-modify-write cycles are serialised within the process, as updateVault
// does: an unlock bumping a counter must not drop a passkey enrolled meanwhile.
let writeQueue: Promise<unknown> = Promise.resolve();

/** Loads the store, applies `mutate` in place and saves, all under the write lock. A throwing mutator saves nothing. */
export function updatePasskeys<T>(mutate: (file: PasskeyFile) => T | Promise<T>): Promise<T> {
  const run = writeQueue.then(async () => {
    const file = await loadPasskeys();
    const result = await mutate(file);
    await savePasskeys(file);
    return result;
  });
  writeQueue = run.catch(() => {});
  return run;
}
