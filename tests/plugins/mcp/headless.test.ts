import { required } from '../../../src/utils/required';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { startMock } from './mock-server';

const ROOT = resolve(import.meta.dir, '../../..');
const AUTHORIZE = /http:\/\/localhost:\d+\/authorize\S+/;

describe('mcp headless sign-in (--no-browser)', () => {
  let mock: ReturnType<typeof startMock>;
  let home: string;
  let marker: string;
  let env: Record<string, string>;

  beforeAll(async () => {
    mock = startMock();
    home = await mkdtemp(join(tmpdir(), 'agentio-mcp-headless-'));
    const seed = Bun.spawnSync(['bun', '-e', `import { seedVault } from '${join(ROOT, 'tests/helpers/vault')}'; console.log((await seedVault({ config: { profiles: {} } })).passphrase)`], { env: { ...process.env, HOME: home }, cwd: ROOT });
    const passphrase = seed.stdout.toString().trim();
    if (!passphrase) throw new Error(`seed failed: ${seed.stderr.toString()}`);
    // A browser opener that records being called: --no-browser must never call it.
    const bin = join(home, 'bin');
    marker = join(home, 'browser-opened');
    mkdirSync(bin);
    for (const name of ['xdg-open', 'open']) {
      writeFileSync(join(bin, name), `#!/bin/sh\necho "$1" > ${marker}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    env = { ...process.env as Record<string, string>, HOME: home, AGENTIO_PASSPHRASE: passphrase, AGENTIO_NO_AUTO_UPDATE: '1', PATH: bin + delimiter + process.env.PATH };
    delete env.AGENTIO_TOKEN;
  });
  afterAll(async () => {
    mock.server.stop(true);
    await rm(home, { recursive: true, force: true });
  });

  type Act = (authorizeUrl: string, proc: ReturnType<typeof spawn>) => Promise<void>;
  const spawn = (args: string[]) => Bun.spawn(['bun', join(ROOT, 'src/index.ts'), ...args], { env, cwd: ROOT, stdout: 'pipe', stderr: 'pipe', stdin: 'pipe' });

  /** Runs the CLI; once it prints the authorize URL, \`act\` plays the user. */
  async function run(args: string[], act?: Act): Promise<{ code: number; out: string; err: string }> {
    const proc = spawn(args);
    // Commands that read stdin for JSON must see it end; only a sign-in keeps it open for a paste.
    if (!act) await proc.stdin.end();
    let out = '';
    let err = '';
    let acted = false;
    const pump = async (stream: ReadableStream<Uint8Array>, add: (s: string) => void) => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) {
        add(decoder.decode(chunk));
        const match = AUTHORIZE.exec(err);
        if (match && act && !acted) { acted = true; await act(match[0], proc); }
      }
    };
    await Promise.all([pump(proc.stdout, (s) => { out += s; }), pump(proc.stderr, (s) => { err += s; }), proc.exited]);
    return { code: proc.exitCode ?? -1, out, err };
  }

  /** The browser's redirect, without following it: where it would have sent the user. */
  async function redirectOf(authorizeUrl: string): Promise<URL> {
    const res = await fetch(authorizeUrl, { redirect: 'manual' });
    return new URL(required(res.headers.get('location')));
  }

  const paste = (edit?: (url: URL) => string): Act => async (authorizeUrl, proc) => {
    const url = await redirectOf(authorizeUrl);
    proc.stdin.write(`${edit ? edit(url) : url.href}\n`);
    await proc.stdin.end();
  };
  const hitCallback: Act = async (authorizeUrl) => { await fetch(authorizeUrl).catch(() => undefined); };

  async function vaultHas(cmd: string): Promise<boolean> {
    const list = await run(['mcp', 'list', '--json']);
    const profiles = await run(['profile', 'list']);
    return JSON.parse(list.out).some((r: { cmd: string }) => r.cmd === cmd) || profiles.out.includes(`${cmd}:`);
  }

  test('--no-browser prints the URL, never opens a browser, and a pasted redirect completes the sign-in', async () => {
    const add = await run(['mcp', 'add', 'hs-paste', `${mock.base}/oauth/mcp`, '--no-browser'], paste());
    expect(add.code).toBe(0);
    expect(add.err).toContain('Open this URL in a browser on any machine');
    expect(add.err).toMatch(AUTHORIZE);
    expect(add.err).not.toContain('Opening browser');
    expect(existsSync(marker)).toBe(false);
    expect(add.out).toContain('auth oauth');
    expect(await vaultHas('hs-paste')).toBe(true);
    // The saved token expires after a second; the call refreshes it with the stored refresh token.
    await Bun.sleep(1100);
    const before = mock.state.refreshes;
    const echo = await run(['hs-paste', 'echo-text', '--text', 'tok']);
    expect(echo.out.trim()).toBe('tok');
    expect(mock.state.refreshes).toBe(before + 1);
  }, 60_000);

  test('--no-browser still takes the direct callback when the browser can reach this host', async () => {
    const add = await run(['mcp', 'add', 'hs-callback', `${mock.base}/oauth/mcp`, '--no-browser'], hitCallback);
    expect(add.code).toBe(0);
    expect(add.err).toContain('Open this URL in a browser on any machine');
    expect(existsSync(marker)).toBe(false);
    expect(await vaultHas('hs-callback')).toBe(true);
  }, 60_000);

  test('control: without --no-browser the opener is called', async () => {
    const add = await run(['mcp', 'add', 'hs-control', `${mock.base}/oauth/mcp`], hitCallback);
    expect(add.code).toBe(0);
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
  }, 60_000);

  test('agentio hs-paste profile add --no-browser adds a second profile by paste', async () => {
    const add = await run(['hs-paste', 'profile', 'add', '--profile', 'second', '--no-browser'], paste());
    expect(add.code).toBe(0);
    expect(add.err).toContain('Open this URL in a browser on any machine');
    expect(existsSync(marker)).toBe(false);
    const list = await run(['profile', 'list', 'hs-paste']);
    expect(list.out).toContain('second');
  }, 60_000);

  test('agentio profile reauth --no-browser signs in again by paste', async () => {
    const tokens = mock.state.tokens;
    const reauth = await run(['profile', 'reauth', 'hs-paste', 'default', '--no-browser'], paste());
    expect(reauth.code).toBe(0);
    expect(reauth.err).toContain('Open this URL in a browser on any machine');
    expect(existsSync(marker)).toBe(false);
    expect(mock.state.tokens).toBe(tokens + 1);
    await Bun.sleep(1100);
    const echo = await run(['hs-paste', 'echo-text', '--text', 'again', '--profile', 'default']);
    expect(echo.out.trim()).toBe('again');
  }, 60_000);

  const failures: Array<[string, Act, string]> = [
    ['a mismatched state', paste((u) => { u.searchParams.set('state', 'forged'); return u.href; }), 'state'],
    ['a mismatched iss', paste((u) => { u.searchParams.set('iss', 'https://evil.example'); return u.href; }), 'iss'],
    ['access_denied', paste((u) => { const e = new URL(u.origin + u.pathname); e.searchParams.set('error', 'access_denied'); e.searchParams.set('state', required(u.searchParams.get('state'))); return e.href; }), 'access_denied'],
    ['a malformed pasted URL', paste(() => 'http://'), ''],
    ['a bare pasted code', paste((u) => required(u.searchParams.get('code'))), 'full redirect URL'],
  ];
  for (const [label, act, needle] of failures) {
    test(`sign-in with ${label} is AUTH_FAILED and saves nothing`, async () => {
      const cmd = `hs-bad-${label.replace(/[^a-z]+/g, '-').replace(/-$/, '')}`;
      const add = await run(['mcp', 'add', cmd.slice(0, 31), `${mock.base}/oauth/mcp`, '--no-browser'], act);
      expect(add.code).not.toBe(0);
      expect(add.out + add.err).toContain('AUTH_FAILED');
      if (needle) expect(add.out + add.err).toContain(needle);
      expect(await vaultHas(cmd.slice(0, 31))).toBe(false);
    }, 60_000);
  }

  test('a failed reauth keeps the profile as it was', async () => {
    const reauth = await run(['profile', 'reauth', 'hs-paste', 'default', '--no-browser'], paste((u) => { u.searchParams.set('state', 'forged'); return u.href; }));
    expect(reauth.code).not.toBe(0);
    expect(reauth.out + reauth.err).toContain('AUTH_FAILED');
    const echo = await run(['hs-paste', 'echo-text', '--text', 'still', '--profile', 'default']);
    expect(echo.out.trim()).toBe('still');
  }, 60_000);
});
