import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writePrivateFile } from '../../src/vault/private-file';

let dir = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'agentio-private-file-'));
});

afterEach(async () => {
  await chmod(dir, 0o700).catch(() => {});
  await rm(dir, { recursive: true, force: true });
});

const mode = (path: string) => statSync(path).mode & 0o777;

describe('writePrivateFile', () => {
  test('a new file is the owner\'s alone', async () => {
    const path = join(dir, 'secret');
    await writePrivateFile(path, 'data');
    expect(readFileSync(path, 'utf8')).toBe('data');
    expect(mode(path)).toBe(0o600);
  });

  test('replacing a file that others could read leaves it readable by the owner only', async () => {
    const path = join(dir, 'secret');
    writeFileSync(path, 'old');
    chmodSync(path, 0o644);
    await writePrivateFile(path, 'new');
    expect(readFileSync(path, 'utf8')).toBe('new');
    expect(mode(path)).toBe(0o600);
  });

  test('a symlink at the path is replaced, never followed: the file it pointed at is untouched', async () => {
    const victim = join(dir, 'victim');
    writeFileSync(victim, 'precious');
    const path = join(dir, 'secret');
    symlinkSync(victim, path);
    await writePrivateFile(path, 'data');
    expect(readFileSync(victim, 'utf8')).toBe('precious');
    expect(lstatSync(path).isSymbolicLink()).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe('data');
  });

  test('a leftover `<path>.tmp` from an older version is neither reused nor followed', async () => {
    const victim = join(dir, 'victim');
    writeFileSync(victim, 'precious');
    const path = join(dir, 'secret');
    symlinkSync(victim, `${path}.tmp`);
    await writePrivateFile(path, 'data');
    expect(readFileSync(victim, 'utf8')).toBe('precious');
    expect(mode(path)).toBe(0o600);
  });

  test('concurrent writes never interleave and leave no temp file behind', async () => {
    const path = join(dir, 'secret');
    const bodies = Array.from({ length: 50 }, (_, i) => `body-${i}-`.repeat(2000));
    await Promise.all(bodies.map((body) => writePrivateFile(path, body)));
    expect(bodies).toContain(readFileSync(path, 'utf8'));
    expect(readdirSync(dir)).toEqual(['secret']);
  });

  test('a write that fails keeps the old file and leaves no temp file', async () => {
    const path = join(dir, 'secret');
    await writePrivateFile(path, 'old');
    // A directory at the path makes the final rename fail after the temp file is written.
    const blocked = join(dir, 'blocked');
    await Bun.write(join(blocked, 'inside'), 'x');
    await expect(writePrivateFile(blocked, 'new')).rejects.toThrow();
    expect(readdirSync(dir).sort()).toEqual(['blocked', 'secret']);
    expect(readFileSync(path, 'utf8')).toBe('old');
  });

  test('an unwritable directory is an error, not a silent no-op', async () => {
    await chmod(dir, 0o500);
    await expect(writePrivateFile(join(dir, 'secret'), 'data')).rejects.toThrow();
    expect(existsSync(join(dir, 'secret'))).toBe(false);
  });
});
