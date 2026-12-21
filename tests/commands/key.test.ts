import { describe, expect, test } from 'bun:test';
import { withTempVault } from '../helpers/vault';
import { decodeToken } from '../../src/auth/token';

/** Subprocess tests for `agentio key`, the CLI twin of the UI's Keys card. */

const PASSPHRASE = 'key-test-pw-1234';
const vault = withTempVault('agentio-key-test-', () => ({ passphrase: PASSPHRASE, config: { profiles: { gdrive: [{ name: 'docs' }] } } }));

async function runCli(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(['bun', 'run', 'src/index.ts', ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, HOME: vault.home(), AGENTIO_PASSPHRASE: PASSPHRASE },
  });
  const exitCode = await proc.exited;
  return { exitCode, stdout: await new Response(proc.stdout).text(), stderr: await new Response(proc.stderr).text() };
}

describe('agentio key', () => {
  test('create prints the token alone on stdout; list, rotate, revoke follow', async () => {
    const created = await runCli(['key', 'create', 'ci', '--url', 'https://vault.example.com', '--profiles', 'gdrive/docs', '--read-only', '--can-manage-profiles']);
    expect(created.exitCode).toBe(0);
    const token = created.stdout.trim();
    expect(token.split('\n')).toHaveLength(1);
    const { kid, url } = decodeToken(token);
    expect(url).toBe('https://vault.example.com');
    expect(created.stderr).toContain('gdrive/docs, read-only, can manage profiles');
    expect(created.stderr).toContain('shown once');

    const listed = await runCli(['key', 'list']);
    expect(listed.stdout).toContain(`${kid}  ci  agio1.…${token.slice(-4)}  gdrive/docs, read-only, can manage profiles`);

    const withdrawn = await runCli(['key', 'update', kid, '--no-can-manage-profiles']);
    expect(withdrawn.stdout).toContain('gdrive/docs, read-only');
    expect(withdrawn.stdout).not.toContain('can add');

    const rotated = await runCli(['key', 'rotate', kid, '--url', 'https://vault.example.com']);
    expect(rotated.exitCode).toBe(0);
    const rotatedToken = rotated.stdout.trim();
    expect(decodeToken(rotatedToken).kid).toBe(kid);
    expect(rotatedToken).not.toBe(token);

    const revoked = await runCli(['key', 'revoke', kid]);
    expect(revoked.exitCode).toBe(0);
    expect((await runCli(['key', 'list'])).stdout).toContain('No API keys');
  }, 30_000);

  test('--requests-per-minute sets a limit or unlimited, and refuses junk', async () => {
    const created = await runCli(['key', 'create', 'box', '--url', 'https://vault.example.com', '--all', '--requests-per-minute', 'unlimited']);
    expect(created.exitCode).toBe(0);
    expect(created.stderr).toContain('all profiles, unlimited requests');
    const { kid } = decodeToken(created.stdout.trim());

    const limited = await runCli(['key', 'update', kid, '--requests-per-minute', '600']);
    expect(limited.stdout).toContain('all profiles, 600/min requests');
    expect((await runCli(['key', 'list'])).stdout).toContain('all profiles, 600/min requests');

    const backToDefault = await runCli(['key', 'update', kid, '--requests-per-minute', '120']);
    expect(backToDefault.stdout).toContain(`(${kid}): all profiles`);
    expect(backToDefault.stdout).not.toContain('requests');

    const zero = await runCli(['key', 'update', kid, '--requests-per-minute', '0']);
    expect(zero.stdout).toContain('unlimited requests');

    const junk = await runCli(['key', 'update', kid, '--requests-per-minute', 'fast']);
    expect(junk.exitCode).not.toBe(0);
    expect(junk.stderr).toContain('Invalid --requests-per-minute');
    const huge = await runCli(['key', 'update', kid, '--requests-per-minute', '1000000']);
    expect(huge.exitCode).not.toBe(0);
    expect(huge.stderr).toContain('requestsPerMinute must be a whole number');
  }, 30_000);

  test('create refuses a missing scope and --all with --profiles', async () => {
    const missing = await runCli(['key', 'create', 'x', '--url', 'https://h']);
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr).toContain('Choose a scope');
    const both = await runCli(['key', 'create', 'x', '--url', 'https://h', '--all', '--profiles', 'gdrive/docs']);
    expect(both.exitCode).not.toBe(0);
    expect(both.stderr).toContain('mutually exclusive');
  });
});
