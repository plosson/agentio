import { open, rename, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';

/**
 * Writes `data` to `path` so that only the owner can ever read it, and a crash
 * leaves either the old file or the new one, never a torn one. The data goes to
 * a fresh temp file beside `path`, created exclusively with mode 0600, so a
 * leftover file or a planted symlink at that name makes the write fail instead
 * of being reused or followed; it is synced to disk, then renamed over `path`,
 * which replaces whatever was there (a symlink included) without following it.
 */
export async function writePrivateFile(path: string, data: string): Promise<void> {
  const tmp = `${path}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    const handle = await open(tmp, 'wx', 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}
