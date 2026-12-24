import { required } from '../../src/utils/required';
import { describe, it, expect } from 'bun:test';
import { readFile, writeFile, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createCipheriv, createDecipheriv, hkdfSync } from 'node:crypto';
import { withTempVault } from '../helpers/vault';
import {
  passkeyStorePath,
  loadPasskeys,
  savePasskeys,
  clearPasskeys,
  wrapPassphrase,
  unwrapPassphrase,
  newSalt,
  type StoredPasskey,
} from '../../src/vault/passkey-store';
import { resetVault } from '../../src/vault/vault';
import { CliError } from '../../src/utils/errors';

withTempVault('agentio-passkey-store-', () => ({}));

const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const fromB64u = (s: string) => new Uint8Array(Buffer.from(s, 'base64url'));
const prf = () => new Uint8Array(32).fill(7);
const salt = () => new Uint8Array(32).fill(9);

function expectAuthFailed(fn: () => unknown) {
  let err: unknown;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(CliError);
  expect((err as CliError).code).toBe('AUTH_FAILED');
}

function sample(): StoredPasskey {
  return {
    id: 'abc', name: 'Mac', publicKey: 'pk', counter: 0, transports: ['internal'],
    createdAt: new Date().toISOString(), lastUsedAt: null, prfSalt: newSalt(),
    wrapped: wrapPassphrase('p', prf(), salt()),
  };
}

/** HKDF output for PRF bytes 0..31 and salt bytes 255..224, computed independently (Python hmac). */
const KAT_KEY_HEX = 'fdb87c8c81d59905dabe54b3caa3a4aa9b2a3796724446e3072d9093fd70bf39';
/** "known-answer passphrase ✓" under that key with IV 0x42 × 12: IV || ciphertext || tag. */
const KAT_BLOB = 'QkJCQkJCQkJCQkJCz7YFoiRF9I_40njH88gGtCJwVDcAxz2d2CNyepwNIA3CgQHQCo_EFKd3Rw';

describe('wrapPassphrase', () => {
  it('known answer: HKDF-SHA256(prf, salt, "agentio passkey unlock v1", 32), IV(12) || AES-256-GCM || tag(16)', () => {
    const prfOut = Uint8Array.from({ length: 32 }, (_, i) => i);
    const prfSalt = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);
    const key = Buffer.from(hkdfSync('sha256', prfOut, prfSalt, 'agentio passkey unlock v1', 32));
    const pass = 'known-answer passphrase ✓';
    const plain = Buffer.from(pass, 'utf-8');

    // What wrapPassphrase writes opens by hand with that key and layout.
    const blob = Buffer.from(wrapPassphrase(pass, prfOut, prfSalt), 'base64url');
    expect(blob.length).toBe(12 + plain.length + 16);
    const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
    decipher.setAuthTag(blob.subarray(blob.length - 16));
    expect(Buffer.concat([decipher.update(blob.subarray(12, blob.length - 16)), decipher.final()]).toString('utf-8')).toBe(pass);

    // And a blob made by hand, with a fixed IV, is what unwrapPassphrase reads.
    const iv = Buffer.alloc(12, 0x42);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
    const handmade = Buffer.concat([iv, ct, cipher.getAuthTag()]).toString('base64url');
    expect(unwrapPassphrase(handmade, prfOut, prfSalt)).toBe(pass);
    // Pinned bytes: any change to the derivation or the cipher changes them.
    expect(key.toString('hex')).toBe(KAT_KEY_HEX);
    expect(handmade).toBe(KAT_BLOB);
  });

  it('round-trips unicode and quotes', () => {
    const pass = 'pässwörd "q" \'s\' 🔑\n';
    expect(unwrapPassphrase(wrapPassphrase(pass, prf(), salt()), prf(), salt())).toBe(pass);
  });

  it('differs between two wraps (random IV)', () => {
    expect(wrapPassphrase('x', prf(), salt())).not.toBe(wrapPassphrase('x', prf(), salt()));
  });

  it('refuses another PRF output or salt', () => {
    const w = wrapPassphrase('secret', prf(), salt());
    expectAuthFailed(() => unwrapPassphrase(w, new Uint8Array(32).fill(8), salt()));
    expectAuthFailed(() => unwrapPassphrase(w, prf(), new Uint8Array(32).fill(1)));
  });

  it('refuses a flipped bit in IV, ciphertext or tag', () => {
    const raw = fromB64u(wrapPassphrase('secret', prf(), salt()));
    for (const i of [0, 12, raw.length - 1]) {
      const copy = new Uint8Array(raw);
      copy[i] ^= 1;
      expectAuthFailed(() => unwrapPassphrase(b64u(copy), prf(), salt()));
    }
  });

  it('refuses truncated, empty, short-key and non-base64url input', () => {
    const w = wrapPassphrase('secret', prf(), salt());
    expectAuthFailed(() => unwrapPassphrase(w.slice(0, 20), prf(), salt()));
    expectAuthFailed(() => unwrapPassphrase('', prf(), salt()));
    expectAuthFailed(() => unwrapPassphrase(b64u(new Uint8Array(28)), prf(), salt()));
    expectAuthFailed(() => unwrapPassphrase(w, new Uint8Array(31), salt()));
    expectAuthFailed(() => unwrapPassphrase(w, prf(), new Uint8Array(31)));
    expectAuthFailed(() => unwrapPassphrase('!!! not base64url ???', prf(), salt()));
  });

  it('newSalt is 32 random bytes', () => {
    expect(fromB64u(newSalt()).length).toBe(32);
    expect(newSalt()).not.toBe(newSalt());
  });
});

describe('passkey store', () => {
  it('returns an empty store and writes nothing when no file exists', async () => {
    const f = await loadPasskeys();
    expect(f.version).toBe(1);
    expect(f.passkeys).toEqual([]);
    expect(f.notify).toBeNull();
    expect(fromB64u(f.userHandle).length).toBe(32);
    expect(existsSync(passkeyStorePath())).toBe(false);
  });

  it('round-trips, mode 0600, no temp file left', async () => {
    const f = await loadPasskeys();
    f.passkeys.push(sample());
    f.notify = { url: 'https://p', profile: 'pg', hubUrl: 'https://hub' };
    await savePasskeys(f);
    const back = await loadPasskeys();
    expect(back.passkeys).toEqual(f.passkeys);
    expect(back.userHandle).toBe(f.userHandle);
    expect(back.notify).toEqual(f.notify);
    expect(((await stat(passkeyStorePath())).mode & 0o777)).toBe(0o600);
    const names = await readdir(dirname(passkeyStorePath()));
    expect(names.filter((n) => n.includes('.tmp-'))).toEqual([]);
  });

  const valid = () => ({
    version: 1, vaultPath: '', userHandle: newSalt(), passkeys: [] as unknown[], notify: null,
  });
  const bad: Record<string, () => string> = {
    truncated: () => '{"version":1,"passk',
    array: () => '[]',
    'null': () => 'null',
    'version 2': () => JSON.stringify({ ...valid(), version: 2 }),
    'passkeys not array': () => JSON.stringify({ ...valid(), passkeys: {} }),
    'counter string': () => JSON.stringify({ ...valid(), passkeys: [{ ...sample(), counter: '1' }] }),
    'transports not array': () => JSON.stringify({ ...valid(), passkeys: [{ ...sample(), transports: 'x' }] }),
    'notify wrong type': () => JSON.stringify({ ...valid(), notify: 'x' }),
  };
  for (const [name, content] of Object.entries(bad)) {
    it(`reports CONFIG_ERROR and leaves the file alone: ${name}`, async () => {
      const path = passkeyStorePath();
      // vaultPath must match the current vault so validation is reached for every case
      const text = content();
      await writeFile(path, text);
      let err: unknown;
      try {
        await loadPasskeys();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).code).toBe('CONFIG_ERROR');
      expect((err as CliError).message).toBe('passkeys.json is unreadable');
      expect(await readFile(path, 'utf-8')).toBe(text);
    });
  }

  it('treats a file for another vault as absent until saved', async () => {
    const f = await loadPasskeys();
    f.passkeys.push(sample());
    await savePasskeys(f);
    const raw = JSON.parse(await readFile(passkeyStorePath(), 'utf-8'));
    raw.vaultPath = '/somewhere/else/vault.enc';
    await writeFile(passkeyStorePath(), JSON.stringify(raw));
    const fresh = await loadPasskeys();
    expect(fresh.passkeys).toEqual([]);
    expect(fresh.userHandle).not.toBe(f.userHandle);
    await savePasskeys(fresh);
    const saved = JSON.parse(await readFile(passkeyStorePath(), 'utf-8'));
    expect(saved.vaultPath).toBe(join(required(process.env.HOME), '.config', 'agentio', 'vault.enc'));
    expect(saved.vaultPath).not.toBe('/somewhere/else/vault.enc');
  });

  it('clearPasskeys deletes the file, twice is fine', async () => {
    await savePasskeys(await loadPasskeys());
    expect(existsSync(passkeyStorePath())).toBe(true);
    await clearPasskeys();
    await clearPasskeys();
    expect(existsSync(passkeyStorePath())).toBe(false);
  });

  it('resetVault removes passkeys.json', async () => {
    await savePasskeys(await loadPasskeys());
    await resetVault();
    expect(existsSync(passkeyStorePath())).toBe(false);
  });
});
