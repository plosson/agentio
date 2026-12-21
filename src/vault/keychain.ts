import { configDir } from './pointer';
import type { PassphraseProvider } from './passphrase';

/** The OS keychain as the passphrase store uses it. `get` is null when there is no item; anything else that goes wrong throws. */
export interface Keychain {
  get(account: string): Promise<string | null>;
  set(account: string, value: string): Promise<void>;
  delete(account: string): Promise<void>;
}

/** Runs Apple's `security` with these arguments and, when given, this text on stdin. */
export type SecurityRun = (args: string[], stdin?: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

const SECURITY = '/usr/bin/security';
const SERVICE = 'agentio-vault';
/** `security find-generic-password` exits with this when there is no such item. */
const NOT_FOUND = 44;
/**
 * The item holds this prefix and the passphrase in base64. `security -w` prints a
 * value that is not plain ASCII as hex, which a passphrase that is itself hex could
 * not be told apart from; base64 is ASCII, so it always comes back as written.
 */
const WRAP = 'b64:';

const runSecurity: SecurityRun = async (args, stdin) => {
  const proc = Bun.spawn([SECURITY, ...args], { stdin: stdin === undefined ? 'ignore' : new TextEncoder().encode(stdin), stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { exitCode, stdout, stderr };
};

/** A word for a `security -i` command line: double-quoted, with `"` and `\` escaped. */
const quoted = (word: string) => `"${word.replace(/[\\"]/g, (c) => `\\${c}`)}"`;

/**
 * The macOS login keychain through `/usr/bin/security`, so the item trusts that tool
 * rather than whichever agentio binary wrote it: an upgraded agentio reads it without a
 * permission dialog, which an agent's headless command could not answer. The value is
 * written through `security -i` on stdin, never on a command line another process
 * could read.
 */
export function macKeychain(run: SecurityRun = runSecurity): Keychain {
  return {
    async get(account) {
      const { exitCode, stdout, stderr } = await run(['find-generic-password', '-s', SERVICE, '-a', account, '-w']);
      if (exitCode === NOT_FOUND) return null;
      if (exitCode !== 0) throw new Error(`keychain read failed (${exitCode}): ${stderr.trim()}`);
      const value = stdout.replace(/\n$/, '');
      if (!value.startsWith(WRAP)) throw new Error('keychain item was not written by agentio');
      return Buffer.from(value.slice(WRAP.length), 'base64').toString('utf-8');
    },
    async set(account, value) {
      const wrapped = WRAP + Buffer.from(value, 'utf-8').toString('base64');
      const command = `add-generic-password -U -s ${quoted(SERVICE)} -a ${quoted(account)} -w ${quoted(wrapped)}\n`;
      const { exitCode, stderr } = await run(['-i'], command);
      if (exitCode !== 0) throw new Error(`keychain write failed (${exitCode}): ${stderr.trim()}`);
    },
    async delete(account) {
      const { exitCode, stderr } = await run(['delete-generic-password', '-s', SERVICE, '-a', account]);
      if (exitCode !== 0 && exitCode !== NOT_FOUND) throw new Error(`keychain delete failed (${exitCode}): ${stderr.trim()}`);
    },
  };
}

/**
 * The keychain first, the passphrase file when the keychain cannot be used (locked
 * over SSH, say). A passphrase found only in the file is moved into the keychain and
 * the file deleted, but only once the keychain has it. Each config directory has its
 * own item, so a dev vault (AGENTIO_HOME) never replaces the installed one.
 */
export function keychainWithFileFallback(keychain: Keychain, file: PassphraseProvider): PassphraseProvider {
  const item = (account: string) => `${account}@${configDir()}`;
  return {
    async get(account) {
      const stored = await keychain.get(item(account)).catch(() => undefined);
      if (stored) return stored;
      const fromFile = await file.get(account);
      if (fromFile && stored === null) {
        try {
          await keychain.set(item(account), fromFile);
          await file.delete(account);
        } catch {
          // The keychain would not take it: the file stays, so nothing is lost.
        }
      }
      return fromFile;
    },
    async set(account, value) {
      try {
        await keychain.set(item(account), value);
      } catch {
        await file.set(account, value);
        return;
      }
      await file.delete(account);
    },
    async delete(account) {
      await keychain.delete(item(account)).catch(() => {});
      await file.delete(account);
    },
  };
}
