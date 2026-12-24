import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { chmod, writeFile } from 'node:fs/promises';
import { withTempVault } from '../helpers/vault';
import { startStubPager, type StubPager } from '../helpers/stub-pager';
import { pageIfLocked } from '../../src/daemon/boot-page';
import { passkeyStorePath, updatePasskeys } from '../../src/vault/passkey-store';
import { lockVault, unlockVault } from '../../src/vault/vault';

const PW = 'boot-page-passphrase';
const HUB = 'https://hub.example.com';
const vault = withTempVault('agentio-boot-page-', () => ({ passphrase: PW }));

/** seedVault leaves the passphrase in the environment, which counts as unlocked. */
function lock(): void {
  delete process.env.AGENTIO_PASSPHRASE;
  lockVault();
}

let pager: StubPager;
beforeEach(() => { pager = startStubPager(); });
afterEach(() => pager.stop());

const target = (port = pager.port) => ({ url: `http://127.0.0.1:${port}/p/AbCdEfGh12345678`, profile: 'phone', hubUrl: HUB });
const setTarget = (t: ReturnType<typeof target> | null) => updatePasskeys((f) => { f.notify = t; });

describe('pageIfLocked', () => {
  test('locked with a target sends exactly one page with the exact title, body and link', async () => {
    await setTarget(target());
    lock();
    expect(await pageIfLocked()).toBe('sent');
    expect(pager.hits).toHaveLength(1);
    expect(pager.hits[0].body).toMatchObject({
      title: 'agentio hub restarted',
      message: 'Tap to unlock the vault.',
      url: `${HUB}/ui`,
    });
  });

  test('unlocked sends nothing, even with a target', async () => {
    await setTarget(target());
    await unlockVault(PW);
    expect(await pageIfLocked()).toBe('unlocked');
    expect(pager.hits).toHaveLength(0);
  });

  test('locked without a target sends nothing', async () => {
    lock();
    expect(await pageIfLocked()).toBe('no-target');
    expect(pager.hits).toHaveLength(0);
  });

  test('a pager that answers 500 is reported, not thrown', async () => {
    await setTarget(target());
    lock();
    pager.status = 500;
    expect(await pageIfLocked()).toBe('failed');
  });

  test('a pager that refuses the connection is reported, not thrown', async () => {
    const dead = startStubPager();
    const port = dead.port;
    dead.stop();
    await setTarget(target(port));
    lock();
    expect(await pageIfLocked()).toBe('failed');
  });

  test('an unreadable passkeys.json is reported, not thrown, and sends nothing', async () => {
    await setTarget(target());
    await writeFile(passkeyStorePath(), '{ not json');
    lock();
    expect(await pageIfLocked()).toBe('failed');
    expect(pager.hits).toHaveLength(0);
  });

  test('an unreadable (permission-denied) passkeys.json is reported, not thrown', async () => {
    await setTarget(target());
    await chmod(passkeyStorePath(), 0o000);
    lock();
    try {
      expect(await pageIfLocked()).toBe('failed');
    } finally {
      await chmod(passkeyStorePath(), 0o600);
    }
  });

  test('a stored target with a malformed URL is reported, not thrown', async () => {
    await setTarget({ url: 'not a url', profile: 'phone', hubUrl: HUB });
    lock();
    const lines: string[] = [];
    const spy = spyOn(console, 'log').mockImplementation((line: string) => { lines.push(String(line)); });
    try {
      expect(await pageIfLocked()).toBe('failed');
    } finally {
      spy.mockRestore();
    }
    const line = lines.find((l) => l.includes(' boot-page ')) ?? '';
    expect(line).toContain('outcome=failed reason=store');
    expect(line).not.toContain('reason=pager');
  });
});

describe('pageIfLocked failure reason', () => {
  let lines: string[];
  let spy: ReturnType<typeof spyOn>;
  beforeEach(() => {
    lines = [];
    spy = spyOn(console, 'log').mockImplementation((line: string) => { lines.push(String(line)); });
  });
  afterEach(() => spy.mockRestore());

  const bootLine = () => lines.filter((l) => l.includes(' boot-page '))[0] ?? '';
  const noSecrets = (port: number) => {
    for (const l of lines) {
      expect(l).not.toContain(`127.0.0.1:${port}`);
      expect(l).not.toContain('AbCdEfGh12345678');
      expect(l).not.toContain('/p/');
    }
  };

  test('a garbage passkeys.json is reason=store with the CliError code', async () => {
    await setTarget(target());
    await writeFile(passkeyStorePath(), '{ not json');
    lock();
    expect(await pageIfLocked()).toBe('failed');
    expect(bootLine()).toContain('outcome=failed reason=store code=CONFIG_ERROR');
    expect(bootLine()).not.toContain('unreadable');
    noSecrets(pager.port);
  });

  test('a pager that answers 500 is reason=pager with the CliError code', async () => {
    await setTarget(target());
    lock();
    pager.status = 500;
    await pageIfLocked();
    expect(bootLine()).toContain('outcome=failed reason=pager code=API_ERROR');
    noSecrets(pager.port);
  });

  test('a pager that answers 404 is reason=pager with its code', async () => {
    await setTarget(target());
    lock();
    pager.status = 404;
    await pageIfLocked();
    expect(bootLine()).toContain('reason=pager code=NOT_FOUND');
    noSecrets(pager.port);
  });

  test('a refused port is reason=network', async () => {
    const dead = startStubPager();
    const port = dead.port;
    dead.stop();
    await setTarget(target(port));
    lock();
    await pageIfLocked();
    expect(bootLine()).toContain('outcome=failed reason=network code=NETWORK_ERROR');
    noSecrets(port);
  });

  test('a success logs no reason', async () => {
    await setTarget(target());
    lock();
    await pageIfLocked();
    expect(bootLine()).toContain('outcome=sent');
    expect(bootLine()).not.toContain('reason=');
  });
});

describe('daemon boot', () => {
  const clean = { AGENTIO_DAEMON_HOST: '127.0.0.1', AGENTIO_DAEMON_PORT: '0' };

  function boot(env: Record<string, string>) {
    return Bun.spawn(['bun', 'run', 'src/index.ts', 'daemon', 'start', '--json'], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...vault.env(), ...clean, ...env },
    });
  }

  async function listening(proc: ReturnType<typeof boot>): Promise<Record<string, unknown>> {
    const reader = proc.stdout.getReader();
    let text = '';
    while (!text.includes('\n')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += new TextDecoder().decode(chunk.value);
    }
    return JSON.parse(text.split('\n')[0]);
  }

  async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (cond()) return true;
      await Bun.sleep(50);
    }
    return cond();
  }

  test('with AGENTIO_PASSPHRASE the daemon boots unlocked and the pager gets no request', async () => {
    await setTarget(target());
    const proc = boot({ AGENTIO_PASSPHRASE: PW });
    try {
      expect((await listening(proc)).locked).toBe(false);
      await Bun.sleep(1000);
      expect(pager.hits).toHaveLength(0);
    } finally {
      proc.kill('SIGKILL');
      await proc.exited;
    }
  }, 30_000);

  test('without it the daemon boots locked and pages the owner once', async () => {
    await setTarget(target());
    const proc = boot({ AGENTIO_PASSPHRASE: '' });
    try {
      expect((await listening(proc)).locked).toBe(true);
      expect(await waitFor(() => pager.hits.length > 0, 10_000)).toBe(true);
      await Bun.sleep(500);
      expect(pager.hits).toHaveLength(1);
      expect(pager.hits[0].body.title).toBe('agentio hub restarted');
    } finally {
      proc.kill('SIGKILL');
      await proc.exited;
    }
  }, 30_000);

  test('a dead pager does not stop a locked daemon from starting', async () => {
    const dead = startStubPager();
    const port = dead.port;
    dead.stop();
    await setTarget(target(port));
    const proc = boot({ AGENTIO_PASSPHRASE: '' });
    try {
      expect((await listening(proc)).locked).toBe(true);
    } finally {
      proc.kill('SIGKILL');
      await proc.exited;
    }
  }, 30_000);
});
