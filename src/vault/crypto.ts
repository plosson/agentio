import { required } from '../utils/required';
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const SALT_LEN = 32;
const TAG_LEN = 16;
const KEY_LEN = 32;

/**
 * The current format: this text, then base64(logN r p || salt || iv || ciphertext || tag).
 * A v1 blob is bare base64, which never contains ':', so the two cannot be confused.
 * The three cost bytes are authenticated as GCM associated data.
 */
export const VAULT_PREFIX = 'agentio-vault:2:';
const IV_LEN = 12;
const HEADER_LEN = 3;

/**
 * scrypt cost for new writes: 2^17 × 8 × 128 bytes = 128 MiB and about 150 ms per
 * derivation (OWASP's minimum). A stolen file is guessed offline at that cost.
 */
const COST = { logN: 17, r: 8, p: 1 } as const;
/** Costs a file may name. A file is input: a huge one must not make us allocate gigabytes. */
const MIN_LOG_N = 14;
const MAX_LOG_N = 18;

/** agentio ≤ 3.60: bare base64(salt(32) || iv(16) || ciphertext || tag(16)) at N=2^14. */
const V1 = { ivLen: 16, cost: { logN: 14, r: 8, p: 1 } } as const;

export const CURRENT_VERSION = 1;

/** The file is not a vault this version can read: too short, or a cost it refuses. Not a wrong passphrase. */
export class VaultFormatError extends Error {}

type Cost = { logN: number; r: number; p: number };

let derivations = 0;

/** Tests: how many keys have been derived in this process, to prove what the cache saved. */
export function keyDerivations(): number {
  return derivations;
}

let inFlight = 0;
let peak = 0;

/** Tests: the most derivations that ever ran at the same time in this process. */
export function peakConcurrentDerivations(): number {
  return peak;
}

// One derivation at a time per process. Each takes 128 MiB, so ten guesses sent at
// once took a hub from 240 MiB to 1.4 GiB in the lab; queued, they cost one
// derivation's memory. The owner's own unlock waits behind at most a few of them.
let queue: Promise<unknown> = Promise.resolve();

// Key derivation runs on the thread pool so the daemon keeps serving requests
// while a vault write or unlock is in flight.
function deriveKey(passphrase: string, salt: Buffer, { logN, r, p }: Cost): Promise<Buffer> {
  const N = 2 ** logN;
  const run = queue.then(() => new Promise<Buffer>((resolve, reject) => {
    derivations += 1;
    peak = Math.max(peak, ++inFlight);
    scrypt(passphrase, salt, KEY_LEN, { N, r, p, maxmem: 2 * 128 * N * r }, (err, key) => {
      inFlight -= 1;
      if (err) reject(err);
      else resolve(key);
    });
  }));
  queue = run.catch(() => {});
  return run;
}

/**
 * The key last derived and proven, with its salt and cost, so the writes that follow
 * a read (or another write) cost no derivation: each reuses the salt with a fresh IV.
 * One entry, matched on a digest of the passphrase; only a successful decryption or an
 * encryption fills it, so a wrong guess never displaces it. Locking the vault clears it.
 */
let cached: { salt: Buffer; cost: Cost; digest: Buffer; key: Buffer } | null = null;

const digestOf = (passphrase: string) => createHash('sha256').update(passphrase).digest();
const sameCost = (a: Cost, b: Cost) => a.logN === b.logN && a.r === b.r && a.p === b.p;

function cachedKey(passphrase: string, salt: Buffer, cost: Cost): Buffer | null {
  if (!cached || !sameCost(cached.cost, cost) || !cached.salt.equals(salt)) return null;
  return timingSafeEqual(cached.digest, digestOf(passphrase)) ? cached.key : null;
}

function remember(passphrase: string, salt: Buffer, cost: Cost, key: Buffer): void {
  cached = { salt: Buffer.from(salt), cost, digest: digestOf(passphrase), key };
}

/** Forget the cached key. Called when the vault is locked. */
export function clearKeyCache(): void {
  cached?.key.fill(0);
  cached = null;
}

export async function encryptVault(plaintext: string, passphrase: string): Promise<string> {
  const reuse = cached && sameCost(cached.cost, COST) && cachedKey(passphrase, cached.salt, COST);
  const salt = reuse ? required(cached).salt : randomBytes(SALT_LEN);
  const key = reuse || (await deriveKey(passphrase, salt, COST));
  if (!reuse) remember(passphrase, salt, COST, key);

  const header = Buffer.from([COST.logN, COST.r, COST.p]);
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(header);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()]);
  return VAULT_PREFIX + Buffer.concat([header, salt, iv, ciphertext, cipher.getAuthTag()]).toString('base64');
}

export async function decryptVault(encoded: string, passphrase: string): Promise<string> {
  if (encoded.startsWith(VAULT_PREFIX)) {
    const buf = Buffer.from(encoded.slice(VAULT_PREFIX.length), 'base64');
    if (buf.length < HEADER_LEN + SALT_LEN + IV_LEN + TAG_LEN + 1) {
      throw new VaultFormatError('vault: encoded payload too short');
    }
    const header = buf.subarray(0, HEADER_LEN);
    const cost = { logN: header[0], r: header[1], p: header[2] };
    if (cost.logN < MIN_LOG_N || cost.logN > MAX_LOG_N || cost.r !== COST.r || cost.p !== COST.p) {
      throw new VaultFormatError('vault: unsupported key derivation cost');
    }
    const salt = buf.subarray(HEADER_LEN, HEADER_LEN + SALT_LEN);
    const iv = buf.subarray(HEADER_LEN + SALT_LEN, HEADER_LEN + SALT_LEN + IV_LEN);
    return open(buf.subarray(HEADER_LEN + SALT_LEN + IV_LEN), passphrase, salt, iv, cost, header);
  }

  const buf = Buffer.from(encoded, 'base64');
  if (buf.length < SALT_LEN + V1.ivLen + TAG_LEN + 1) {
    throw new VaultFormatError('vault: encoded payload too short');
  }
  const salt = buf.subarray(0, SALT_LEN);
  const iv = buf.subarray(SALT_LEN, SALT_LEN + V1.ivLen);
  return open(buf.subarray(SALT_LEN + V1.ivLen), passphrase, salt, iv, V1.cost, null);
}

/** Decrypts `sealed` (ciphertext || tag); the key is cached only once the tag proves it. */
async function open(sealed: Buffer, passphrase: string, salt: Buffer, iv: Buffer, cost: Cost, aad: Buffer | null): Promise<string> {
  const hit = cachedKey(passphrase, salt, cost);
  const key = hit ?? (await deriveKey(passphrase, salt, cost));
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(sealed.subarray(sealed.length - TAG_LEN));
  const plaintext = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG_LEN)), decipher.final()]);
  if (!hit) remember(passphrase, salt, cost, key);
  return plaintext.toString('utf-8');
}
