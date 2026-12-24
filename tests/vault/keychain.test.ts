import { required } from '../../src/utils/required';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keychainWithFileFallback, macKeychain, type Keychain, type SecurityRun } from '../../src/vault/keychain';
import { fileProvider } from '../../src/vault/passphrase';

/** A keychain in memory that can be told to fail, as a locked or missing one does. */
class FakeKeychain implements Keychain {
  items = new Map<string, string>();
  failGet = false;
  failSet = false;
  failDelete = false;
  async get(account: string) {
    if (this.failGet) throw new Error('keychain locked');
    return this.items.get(account) ?? null;
  }
  async set(account: string, value: string) {
    if (this.failSet) throw new Error('keychain locked');
    this.items.set(account, value);
  }
  async delete(account: string) {
    if (this.failDelete) throw new Error('keychain locked');
    this.items.delete(account);
  }
}

let home = '';
const savedHome = process.env.AGENTIO_HOME;
const passphraseFile = () => join(home, 'vault.passphrase');

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'agentio-keychain-'));
  process.env.AGENTIO_HOME = home;
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env.AGENTIO_HOME;
  else process.env.AGENTIO_HOME = savedHome;
  await rm(home, { recursive: true, force: true });
});

function seedFile(value: string): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(passphraseFile(), value, { mode: 0o600 });
}

describe('keychainWithFileFallback', () => {
  test('a stored passphrase goes to the keychain, and no file is written', async () => {
    const keychain = new FakeKeychain();
    await keychainWithFileFallback(keychain, fileProvider()).set('vault', 'correct horse battery staple');
    expect([...keychain.items.values()]).toEqual(['correct horse battery staple']);
    expect(existsSync(passphraseFile())).toBe(false);
  });

  test('storing it removes a passphrase file left from before', async () => {
    seedFile('old one');
    const keychain = new FakeKeychain();
    await keychainWithFileFallback(keychain, fileProvider()).set('vault', 'new one');
    expect(existsSync(passphraseFile())).toBe(false);
  });

  test('an existing passphrase file is moved into the keychain on first read, then deleted', async () => {
    seedFile('from the file');
    const keychain = new FakeKeychain();
    const provider = keychainWithFileFallback(keychain, fileProvider());
    expect(await provider.get('vault')).toBe('from the file');
    expect([...keychain.items.values()]).toEqual(['from the file']);
    expect(existsSync(passphraseFile())).toBe(false);
    expect(await provider.get('vault')).toBe('from the file');
  });

  test('if the keychain cannot take it, the file stays: the passphrase is never lost', async () => {
    seedFile('from the file');
    const keychain = new FakeKeychain();
    keychain.failSet = true;
    const provider = keychainWithFileFallback(keychain, fileProvider());
    expect(await provider.get('vault')).toBe('from the file');
    expect(readFileSync(passphraseFile(), 'utf8')).toBe('from the file');
  });

  test('a locked keychain falls back to the file, for reads and writes alike', async () => {
    const keychain = new FakeKeychain();
    keychain.failGet = true;
    keychain.failSet = true;
    const provider = keychainWithFileFallback(keychain, fileProvider());
    await provider.set('vault', 'kept in the file');
    expect(readFileSync(passphraseFile(), 'utf8')).toBe('kept in the file');
    expect(statSync(passphraseFile()).mode & 0o777).toBe(0o600);
    expect(await provider.get('vault')).toBe('kept in the file');
  });

  test('the keychain wins over a stale file', async () => {
    seedFile('stale');
    const keychain = new FakeKeychain();
    const provider = keychainWithFileFallback(keychain, fileProvider());
    await keychain.set(`vault@${home}`, 'current');
    expect(await provider.get('vault')).toBe('current');
  });

  test('delete clears both, even when the keychain refuses', async () => {
    seedFile('x');
    const keychain = new FakeKeychain();
    keychain.items.set(`vault@${home}`, 'x');
    keychain.failDelete = true;
    await keychainWithFileFallback(keychain, fileProvider()).delete('vault');
    expect(existsSync(passphraseFile())).toBe(false);
    keychain.failDelete = false;
    await keychainWithFileFallback(keychain, fileProvider()).delete('vault');
    expect(keychain.items.size).toBe(0);
  });

  test('each config directory has its own item, so a dev vault never replaces the installed one', async () => {
    const keychain = new FakeKeychain();
    await keychainWithFileFallback(keychain, fileProvider()).set('vault', 'installed');
    const other = await mkdtemp(join(tmpdir(), 'agentio-keychain-dev-'));
    process.env.AGENTIO_HOME = other;
    try {
      await keychainWithFileFallback(keychain, fileProvider()).set('vault', 'dev');
      expect(keychain.items.size).toBe(2);
      expect(await keychainWithFileFallback(keychain, fileProvider()).get('vault')).toBe('dev');
    } finally {
      process.env.AGENTIO_HOME = home;
      await rm(other, { recursive: true, force: true });
    }
    expect(await keychainWithFileFallback(keychain, fileProvider()).get('vault')).toBe('installed');
  });
});

describe('macKeychain', () => {
  type Call = { args: string[]; stdin?: string };
  function recorder(answer: (call: Call) => { exitCode: number; stdout?: string; stderr?: string }) {
    const calls: Call[] = [];
    const run: SecurityRun = async (args, stdin) => {
      const call = { args, stdin };
      calls.push(call);
      return { stdout: '', stderr: '', ...answer(call) };
    };
    return { calls, run };
  }
  const tricky = 'quo"te back\\slash $HOME ünïcødé 🔑\nnewline';

  test('the passphrase never appears in a command line: it goes in on stdin', async () => {
    const { calls, run } = recorder(() => ({ exitCode: 0 }));
    await macKeychain(run).set('vault@/Users/x/.config/agentio', tricky);
    for (const call of calls) {
      expect(call.args.join(' ')).not.toContain('quo"te');
      expect(call.args.join(' ')).not.toContain(Buffer.from(tricky).toString('base64'));
    }
    expect(calls.some((c) => c.stdin?.includes('add-generic-password'))).toBe(true);
  });

  test('any passphrase survives the round trip, however `security` prints it', async () => {
    let stored = '';
    const { run } = recorder((call) => {
      if (call.stdin) {
        stored = required(/-w "([^"]*)"/.exec(call.stdin))[1];
        return { exitCode: 0 };
      }
      return { exitCode: 0, stdout: `${stored}\n` };
    });
    const keychain = macKeychain(run);
    await keychain.set('vault@/x', tricky);
    expect(await keychain.get('vault@/x')).toBe(tricky);
  });

  test('a passphrase that is itself hex comes back as written, not decoded', async () => {
    let stored = '';
    const { run } = recorder((call) => {
      if (call.stdin) {
        stored = required(/-w "([^"]*)"/.exec(call.stdin))[1];
        return { exitCode: 0 };
      }
      return { exitCode: 0, stdout: `${stored}\n` };
    });
    const keychain = macKeychain(run);
    await keychain.set('vault@/x', 'deadbeefdeadbeefdeadbeef');
    expect(await keychain.get('vault@/x')).toBe('deadbeefdeadbeefdeadbeef');
  });

  test('a missing item is null; any other failure throws, so the caller can fall back', async () => {
    expect(await macKeychain(recorder(() => ({ exitCode: 44 })).run).get('vault@/x')).toBeNull();
    await expect(macKeychain(recorder(() => ({ exitCode: 36, stderr: 'User interaction is not allowed.' })).run).get('vault@/x')).rejects.toThrow();
    await expect(macKeychain(recorder(() => ({ exitCode: 1 })).run).set('vault@/x', 'v')).rejects.toThrow();
  });

  test('an account path with quotes or backslashes is quoted for `security -i`', async () => {
    const { calls, run } = recorder(() => ({ exitCode: 0 }));
    await macKeychain(run).set('vault@/Users/o"brien\\x', 'value-value-value');
    expect(calls[0].stdin).toContain('-a "vault@/Users/o\\"brien\\\\x"');
  });

  test('an item written by something else (not base64-wrapped) is refused rather than misread', async () => {
    const { run } = recorder(() => ({ exitCode: 0, stdout: 'raw-value\n' }));
    await expect(macKeychain(run).get('vault@/x')).rejects.toThrow();
  });
});
