import { beforeEach, describe, expect, test } from 'bun:test';
import { createCipheriv, randomBytes, scryptSync } from 'node:crypto';
import { encryptVault, decryptVault, clearKeyCache, keyDerivations, peakConcurrentDerivations, CURRENT_VERSION, VAULT_PREFIX } from '../../src/vault/crypto';

/** The bytes after the text prefix of a v2 blob. */
const body = (blob: string) => Buffer.from(blob.slice(VAULT_PREFIX.length), 'base64');
const rebuild = (bytes: Buffer) => VAULT_PREFIX + bytes.toString('base64');

/** A v1 vault exactly as agentio ≤ 3.60 wrote it, built here independently of the code under test. */
function legacyBlob(plaintext: string, passphrase: string): string {
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const key = scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()]);
  return Buffer.concat([salt, iv, ct, cipher.getAuthTag()]).toString('base64');
}

beforeEach(() => clearKeyCache());

describe('vault crypto', () => {
  test('encrypt/decrypt round-trip', async () => {
    const plaintext = JSON.stringify({ version: CURRENT_VERSION, config: { profiles: {} }, credentials: {} });
    const passphrase = 'correct horse battery staple';
    const encrypted = await encryptVault(plaintext, passphrase);
    expect(await decryptVault(encrypted, passphrase)).toBe(plaintext);
  });

  test('encryption output is non-deterministic (fresh IV every write)', async () => {
    const a = await encryptVault('hello', 'pw');
    const b = await encryptVault('hello', 'pw');
    expect(a).not.toBe(b);
    expect(body(a).subarray(35, 47).equals(body(b).subarray(35, 47))).toBe(false);
  });

  test('on-disk layout is the prefix, then base64(logN r p || salt(32) || iv(12) || ciphertext || tag(16))', async () => {
    const blob = await encryptVault('x', 'pw');
    expect(blob.startsWith('agentio-vault:2:')).toBe(true);
    const bytes = body(blob);
    expect([...bytes.subarray(0, 3)]).toEqual([17, 8, 1]);
    expect(bytes.length).toBe(3 + 32 + 12 + 1 + 16);
  });

  test('wrong passphrase throws', async () => {
    const encrypted = await encryptVault('secret', 'right');
    await expect(decryptVault(encrypted, 'wrong')).rejects.toThrow();
  });

  test('malformed input throws', async () => {
    await expect(decryptVault('not-valid-base64-!!!', 'pw')).rejects.toThrow();
    await expect(decryptVault('YWJj', 'pw')).rejects.toThrow(); // too short
    await expect(decryptVault(VAULT_PREFIX, 'pw')).rejects.toThrow();
    await expect(decryptVault(`${VAULT_PREFIX}YWJj`, 'pw')).rejects.toThrow();
  });
});

describe('vault crypto: older vaults', () => {
  test('a v1 vault still decrypts', async () => {
    expect(await decryptVault(legacyBlob('{"k":"old"}', 'pw-old'), 'pw-old')).toBe('{"k":"old"}');
  });

  test('a v1 vault with the wrong passphrase is refused', async () => {
    await expect(decryptVault(legacyBlob('{"k":"old"}', 'pw-old'), 'pw-new')).rejects.toThrow();
  });

  test('saving after reading a v1 vault writes the new format at full strength', async () => {
    await decryptVault(legacyBlob('{"k":"old"}', 'pw-old'), 'pw-old');
    const next = await encryptVault('{"k":"old"}', 'pw-old');
    expect(next.startsWith(VAULT_PREFIX)).toBe(true);
    expect(body(next)[0]).toBe(17);
  });
});

describe('vault crypto: the cost settings in the header', () => {
  test('a header changed to a cheaper or dearer cost is refused', async () => {
    const bytes = body(await encryptVault('{"k":"v"}', 'pw'));
    for (const [at, value] of [[0, 16], [0, 18], [1, 4], [2, 2]] as const) {
      const tampered = Buffer.from(bytes);
      tampered[at] = value;
      await expect(decryptVault(rebuild(tampered), 'pw')).rejects.toThrow();
    }
  });

  test('a cost that would exhaust memory is refused before any key is derived', async () => {
    const bytes = body(await encryptVault('{"k":"v"}', 'pw'));
    for (const [logN, r, p] of [[30, 8, 1], [19, 8, 1], [13, 8, 1], [17, 64, 1], [17, 8, 16], [0, 0, 0]]) {
      const tampered = Buffer.from(bytes);
      tampered[0] = logN; tampered[1] = r; tampered[2] = p;
      const before = keyDerivations();
      const started = performance.now();
      await expect(decryptVault(rebuild(tampered), 'pw')).rejects.toThrow();
      expect(keyDerivations()).toBe(before);
      expect(performance.now() - started).toBeLessThan(50);
    }
  });
});

describe('vault crypto: one derivation at a time', () => {
  test('guesses sent at once are derived one after another, so memory stays at one derivation\'s worth', async () => {
    const blob = await encryptVault('{"k":"v"}', 'pw');
    const results = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => decryptVault(blob, `guess-${i}`)));
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    expect(peakConcurrentDerivations()).toBe(1);
  }, 30_000);

  test('a derivation that fails does not block the ones queued after it', async () => {
    const blob = await encryptVault('{"k":"v"}', 'pw');
    clearKeyCache();
    const [bad, good] = await Promise.allSettled([decryptVault(blob, 'wrong'), decryptVault(blob, 'pw')]);
    expect(bad.status).toBe('rejected');
    expect(good).toEqual({ status: 'fulfilled', value: '{"k":"v"}' });
  }, 30_000);
});

describe('vault crypto: the derived key is cached for writes, and only that', () => {
  test('writes with the same passphrase derive once, keep the salt, and change the IV', async () => {
    const before = keyDerivations();
    const a = body(await encryptVault('one', 'pw'));
    const b = body(await encryptVault('two', 'pw'));
    expect(keyDerivations() - before).toBe(1);
    expect(a.subarray(3, 35).equals(b.subarray(3, 35))).toBe(true);
    expect(a.subarray(35, 47).equals(b.subarray(35, 47))).toBe(false);
  });

  test('reading seeds the cache, so the write that follows derives nothing', async () => {
    const blob = await encryptVault('one', 'pw');
    clearKeyCache();
    await decryptVault(blob, 'pw');
    const before = keyDerivations();
    await encryptVault('two', 'pw');
    expect(keyDerivations()).toBe(before);
  });

  test('another passphrase never reuses the key or the salt', async () => {
    const a = body(await encryptVault('one', 'pw-a'));
    const before = keyDerivations();
    const b = body(await encryptVault('one', 'pw-b'));
    expect(keyDerivations() - before).toBe(1);
    expect(a.subarray(3, 35).equals(b.subarray(3, 35))).toBe(false);
    await expect(decryptVault(rebuild(b), 'pw-a')).rejects.toThrow();
  });

  test('a wrong passphrase does not displace the cached key', async () => {
    const blob = await encryptVault('one', 'pw');
    await expect(decryptVault(blob, 'guess')).rejects.toThrow();
    const before = keyDerivations();
    await encryptVault('two', 'pw');
    expect(keyDerivations()).toBe(before);
  });

  test('clearKeyCache forgets it: the next write derives a new key under a new salt', async () => {
    const a = body(await encryptVault('one', 'pw'));
    clearKeyCache();
    const before = keyDerivations();
    const b = body(await encryptVault('two', 'pw'));
    expect(keyDerivations() - before).toBe(1);
    expect(a.subarray(3, 35).equals(b.subarray(3, 35))).toBe(false);
  });
});

describe('vault crypto: a changed file never decrypts', () => {
  test('a flipped bit anywhere (salt, IV, ciphertext, tag) is refused', async () => {
    const good = body(await encryptVault('{"credentials":{"s":{"p":{"k":"SECRET"}}}}', 'pw'));
    const results = await Promise.all(Array.from({ length: good.length }, async (_, byte) => {
      const tampered = Buffer.from(good);
      tampered[byte] ^= 1 << (byte % 8);
      return decryptVault(rebuild(tampered), 'pw').then(() => `byte ${byte} decrypted`, () => null);
    }));
    expect(results.filter(Boolean)).toEqual([]);
  }, 30_000);

  test('every truncation is refused, and none returns any plaintext', async () => {
    const good = body(await encryptVault('{"k":"SECRET"}', 'pw'));
    const results = await Promise.all(Array.from({ length: good.length }, (_, len) =>
      decryptVault(rebuild(good.subarray(0, len)), 'pw').then(() => `length ${len} decrypted`, () => null)));
    expect(results.filter(Boolean)).toEqual([]);
  }, 30_000);

  test('a ciphertext moved under another salt or IV is refused', async () => {
    const a = body(await encryptVault('{"k":"A"}', 'pw-a'));
    const b = body(await encryptVault('{"k":"B"}', 'pw-b'));
    const spliced = Buffer.concat([b.subarray(0, 47), a.subarray(47)]);
    await expect(decryptVault(rebuild(spliced), 'pw-a')).rejects.toThrow();
    await expect(decryptVault(rebuild(spliced), 'pw-b')).rejects.toThrow();
  });

  test('a v1 vault with a flipped bit anywhere is refused', async () => {
    const good = Buffer.from(legacyBlob('{"k":"SECRET"}', 'pw'), 'base64');
    const results = await Promise.all(Array.from({ length: good.length }, async (_, byte) => {
      const tampered = Buffer.from(good);
      tampered[byte] ^= 1 << (byte % 8);
      return decryptVault(tampered.toString('base64'), 'pw').then(() => `byte ${byte} decrypted`, () => null);
    }));
    expect(results.filter(Boolean)).toEqual([]);
  });
});
