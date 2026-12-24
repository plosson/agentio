import { afterEach, beforeEach, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setProfileReadOnly } from '../../../src/config/config-manager';
import { encodeToken } from '../../../src/auth/token';
import { runCli } from '../../helpers/cli';
import { withTempVault } from '../../helpers/vault';
import { ARTIFACT_HTML, ARTIFACT_INFO, ARTIFACT_TOKEN, FakeArtifacts } from './fake-artifacts';

const vault = withTempVault('agentio-claude-artifacts-', () => ({
  config: { profiles: { claude: [{ name: 'main' }] } } as never,
  credentials: { claude: { main: { token: ARTIFACT_TOKEN, kind: 'oauth' } } } as never,
}));
let fake: FakeArtifacts;
beforeEach(() => { fake = new FakeArtifacts(); });
afterEach(() => fake.stop());

const cli = (args: string[], stdin: string[] = []) => runCli(['claude', 'artifacts', ...args], {
  ...vault.env(),
  AGENTIO_NO_AUTO_UPDATE: '1',
  BUN_OPTIONS: `--preload=${join(import.meta.dir, 'stub-artifacts-preload.ts')}`,
  STUB_CLAUDE_ARTIFACTS_URL: fake.url,
}, stdin);

test('the existing resolver selects the sole profile for list and search; --all follows cursors', async () => {
  const list = await cli(['list', '--json']);
  expect(list.exitCode).toBe(0);
  expect(JSON.parse(list.stdout)).toMatchObject({ v: 1, artifacts: [ARTIFACT_INFO], next_cursor: 'next-page' });
  const search = await cli(['search', 'infra', '--all', '--limit', '10', '--json']);
  expect(search.exitCode).toBe(0);
  expect(JSON.parse(search.stdout).artifacts).toHaveLength(2);
  expect(fake.log.slice(1).map((r) => r.arguments)).toEqual([
    { paged: true, limit: 10, query: 'infra' }, { paged: true, limit: 10, query: 'infra', cursor: 'next-page' },
  ]);
  expect(list.stdout + search.stdout + list.stderr + search.stderr).not.toContain(ARTIFACT_TOKEN);
});

test('text list shows ownership, sharing, type, update time and pinning, and tolerates odd fields', async () => {
  fake.listed = [
    { slug: 'a-mine', title: 'Mine', version: '1', rel: 'mine', updated_at: '2026-12-15T17:25:59Z', kind: 'web page, not a Doc', pinned: true, description: 'Infra notes', url: 'https://claude.ai/artifact/A' },
    { slug: 'b-shared', title: '<untrusted-document-x1>Shared</untrusted-document-x1>', version: '2', rel: 'shared', shared_with_you: 'with the whole organization', type_title: 'Slides' },
    { slug: 'c-odd', title: 'Odd', version: '3', rel: 42, updated_at: 'not a date', shared_with_you: { nested: true }, pinned: 'yes', type_title: '' },
    { slug: 'd-bare', title: 'Bare', version: '4' },
  ];
  const list = await cli(['list']);
  expect(list.exitCode).toBe(0);
  const out = list.stdout;
  expect(out).toContain('Mine\n  mine · web page · updated 2026-12-15 17:25 UTC · pinned\n  Infra notes\n  a-mine\n  https://claude.ai/artifact/A\n');
  expect(out).toContain('Shared\n  shared with the whole organization · Slides\n  b-shared\n');
  expect(out).not.toContain('untrusted-document');
  // Malformed values are dropped, never printed raw or as "Invalid Date".
  expect(out).toContain('Odd\n  c-odd\n');
  expect(out).toContain('Bare\n  d-bare\n');
  expect(out).not.toMatch(/Invalid Date|not a date|\[object Object\]|42|undefined/);
});

test('get pipes the entire original document above 64 KiB, without a new trailing newline', async () => {
  const got = await cli(['get', ARTIFACT_INFO.slug]);
  expect(got.exitCode).toBe(0);
  expect(got.stdout).toBe(ARTIFACT_HTML);
  const json = await cli(['get', ARTIFACT_INFO.slug, '--json']);
  expect(JSON.parse(json.stdout)).toMatchObject({ html: ARTIFACT_HTML, bytes: Buffer.byteLength(ARTIFACT_HTML) });
});

test('fetch saves exact bytes, reports a checksum and refuses an existing output', async () => {
  const output = join(vault.home(), 'downloads', 'artifact.html');
  const saved = await cli(['fetch', ARTIFACT_INFO.slug, '--output', output, '--json']);
  expect(saved.exitCode).toBe(0);
  expect(await readFile(output, 'utf8')).toBe(ARTIFACT_HTML);
  expect(JSON.parse(saved.stdout)).toMatchObject({ slug: ARTIFACT_INFO.slug, path: output, bytes: Buffer.byteLength(ARTIFACT_HTML), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  await writeFile(output, 'keep this');
  const refused = await cli(['fetch', ARTIFACT_INFO.slug, '--output', output, '--json']);
  expect(refused.exitCode).toBe(1);
  expect(JSON.parse(refused.stdout).code).toBe('INVALID_PARAMS');
  expect(await readFile(output, 'utf8')).toBe('keep this');
});

test('delete checks the title before the destructive call', async () => {
  const refused = await cli(['delete', ARTIFACT_INFO.slug, '--confirm-title', 'wrong', '--json']);
  expect(refused.exitCode).toBe(1);
  expect(fake.log.map((r) => r.name)).toEqual(['get_artifact']);
  const deleted = await cli(['delete', ARTIFACT_INFO.slug, '--confirm-title', ARTIFACT_INFO.title, '--json']);
  expect(deleted.exitCode).toBe(0);
  expect(JSON.parse(deleted.stdout)).toMatchObject({ deleted: true, slug: ARTIFACT_INFO.slug });
  expect(fake.log.at(-1)).toEqual({ name: 'delete_artifact', arguments: { slug: ARTIFACT_INFO.slug, artifact_title: ARTIFACT_INFO.title } });
});

test('read-only profiles refuse delete before any artifact request, but can read', async () => {
  await setProfileReadOnly('claude', 'main', true);
  const refused = await cli(['delete', ARTIFACT_INFO.slug, '--confirm-title', ARTIFACT_INFO.title, '--json']);
  expect(refused.exitCode).toBe(2);
  expect(JSON.parse(refused.stdout).code).toBe('PERMISSION_DENIED');
  expect(fake.log).toHaveLength(0);
  expect((await cli(['info', ARTIFACT_INFO.slug, '--json'])).exitCode).toBe(0);
});

test('invalid limits and missing profiles fail without artifact calls', async () => {
  expect((await cli(['list', '--limit', 'NaN', '--json'])).exitCode).toBe(1);
  const missing = await cli(['get', ARTIFACT_INFO.slug, '--profile', 'missing', '--json']);
  expect(missing.exitCode).toBe(3);
  expect(fake.log).toHaveLength(0);
});

test('upstream tool discovery is available without invoking a tool', async () => {
  const result = await cli(['tools', '--json']);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout).tools.map((t: { name: string }) => t.name)).toEqual(['read_artifact', 'delete_artifact', 'publish_version', 'edit_version']);
  expect(fake.log).toHaveLength(0);
});

test('a hub token wins over the local vault and the hub\'s read-only grant blocks deletion', async () => {
  const hits: string[] = [];
  const hub = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
    const path = new URL(req.url).pathname;
    hits.push(`${req.method} ${path}`);
    if (path === '/v1/profiles') return Response.json({ profiles: [{ service: 'claude', name: 'hub-account', readOnly: true, hasCredentials: true }] });
    if (path === '/v1/profiles/claude/hub-account/credentials') return Response.json({ credentials: { token: ARTIFACT_TOKEN, kind: 'oauth' } });
    return Response.json({ code: 'NOT_FOUND', error: 'Unknown test route' }, { status: 404 });
  } });
  try {
    const url = `http://127.0.0.1:${hub.port}`;
    const env = {
      ...vault.env(), AGENTIO_NO_AUTO_UPDATE: '1',
      AGENTIO_TOKEN: encodeToken({ url, kid: 'test-key', secret: 'test-hub-secret' }),
      BUN_OPTIONS: `--preload=${join(import.meta.dir, 'stub-artifacts-preload.ts')}`,
      STUB_CLAUDE_ARTIFACTS_URL: fake.url, STUB_CLAUDE_HUB_URL: url,
    };
    const denied = await runCli(['claude', 'artifacts', 'delete', ARTIFACT_INFO.slug, '--confirm-title', ARTIFACT_INFO.title, '--json'], env);
    expect(denied.exitCode).toBe(2);
    expect(JSON.parse(denied.stdout).code).toBe('PERMISSION_DENIED');
    expect(hits).toContain('POST /v1/profiles/claude/hub-account/credentials');
    expect(fake.log).toHaveLength(0);
    const file = join(vault.home(), 'report.html');
    const editsFile = join(vault.home(), 'edits.json');
    await writeFile(file, ARTIFACT_HTML);
    await writeFile(editsFile, JSON.stringify([{ old_text: '</p>', new_text: '</p><footer>Edited</footer>' }]));
    for (const args of [
      ['create', '--title', 'Report', '--file', file],
      ['update', ARTIFACT_INFO.slug, '--file', file, '--base-version', 'v1'],
      ['edit', ARTIFACT_INFO.slug, '--edits', editsFile, '--base-version', 'v1'],
    ]) {
      const refused = await runCli(['claude', 'artifacts', ...args, '--json'], env);
      expect(refused.exitCode).toBe(2);
      expect(JSON.parse(refused.stdout).code).toBe('PERMISSION_DENIED');
    }
    expect(fake.log).toHaveLength(0);
    const read = await runCli(['claude', 'artifacts', 'get', ARTIFACT_INFO.slug], env);
    expect(read.exitCode).toBe(0);
    expect(read.stdout).toBe(ARTIFACT_HTML);
    expect(read.stdout + read.stderr + denied.stdout + denied.stderr).not.toContain(ARTIFACT_TOKEN);
  } finally { hub.stop(true); }
});

test('create publishes a private HTML artifact through normal profile discovery and can read it back', async () => {
  const file = join(vault.home(), 'report.html');
  await writeFile(file, ARTIFACT_HTML);
  const created = await cli(['create', '--title', 'Infra plan', '--file', file, '--label', 'First draft', '--json']);
  expect(created.exitCode).toBe(0);
  const info = JSON.parse(created.stdout);
  expect(info).toMatchObject({ v: 1, title: 'Infra plan', read: 'owner', url: expect.stringContaining('https://claude.ai/') });
  expect(fake.log).toEqual([{ name: 'publish_version', arguments: { content: ARTIFACT_HTML, title: 'Infra plan', icon: 'document', label: 'First draft' } }]);
  const read = await cli(['get', info.slug]);
  expect(read.stdout).toBe(ARTIFACT_HTML);
  expect(created.stdout + created.stderr).not.toContain(ARTIFACT_TOKEN);
});

test('create accepts explicit stdin and preserves every supplied character', async () => {
  const created = await cli(['create', '--title', 'Piped', '--file', '-', '--json'], [ARTIFACT_HTML]);
  expect(created.exitCode).toBe(0);
  expect(fake.html).toBe(`${ARTIFACT_HTML}\n`);
  expect(fake.log).toHaveLength(1);
});

test('update publishes the supplied version and full HTML, then get returns the new version', async () => {
  const file = join(vault.home(), 'revised.html');
  const html = '<!doctype html>\n<title>Infra plan</title>\n<p>New 🐢 plan</p>';
  await writeFile(file, html);
  const updated = await cli(['update', ARTIFACT_INFO.slug, '--file', file, '--base-version', 'v1', '--json']);
  expect(updated.exitCode).toBe(0);
  expect(JSON.parse(updated.stdout)).toMatchObject({ version: 'v2', read: 'users', title: 'Infra plan' });
  expect(fake.log[1]).toEqual({ name: 'publish_version', arguments: { slug: ARTIFACT_INFO.slug, base_version: 'v1', shared_live: 'users', content: html } });
  expect((await cli(['get', ARTIFACT_INFO.slug])).stdout).toBe(html);
});

test('a stale update fails before publishing and preserves the existing document', async () => {
  const file = join(vault.home(), 'revised.html');
  await writeFile(file, '<!doctype html><p>Replacement</p>');
  const refused = await cli(['update', ARTIFACT_INFO.slug, '--file', file, '--base-version', 'stale', '--json']);
  expect(refused.exitCode).toBe(5);
  expect(JSON.parse(refused.stdout).message).toContain('has changed');
  expect(fake.html).toBe(ARTIFACT_HTML);
  expect(fake.log.map((r) => r.name)).toEqual(['get_artifact']);
});

test('edits are atomic: a failed replacement leaves every earlier replacement unpublished', async () => {
  const editsFile = join(vault.home(), 'edits.json');
  await writeFile(editsFile, JSON.stringify([{ old_text: '</p>', new_text: '</p><footer>Edited</footer>' }]));
  const changed = await cli(['edit', ARTIFACT_INFO.slug, '--edits', editsFile, '--base-version', 'v1', '--json']);
  expect(changed.exitCode).toBe(0);
  expect(JSON.parse(changed.stdout).version).toBe('v2');
  const before = fake.html;
  expect(before).toEndWith('<footer>Edited</footer>');
  await writeFile(editsFile, JSON.stringify([{ old_text: '<footer>Edited</footer>', new_text: '' }, { old_text: 'never present', new_text: 'x' }]));
  const refused = await cli(['edit', ARTIFACT_INFO.slug, '--edits', editsFile, '--base-version', 'v2', '--json']);
  expect(refused.exitCode).toBe(5);
  expect(fake.html).toBe(before);
  expect(fake.info.version).toBe('v2');
});

test('invalid inputs fail without publishing or fetching artifact metadata', async () => {
  const file = join(vault.home(), 'invalid.html');
  const editsFile = join(vault.home(), 'bad-edits.json');
  await writeFile(file, 'a plain text fragment');
  await writeFile(editsFile, '{broken JSON');
  expect((await cli(['create', '--title', 'Report', '--file', file, '--json'])).exitCode).toBe(1);
  expect((await cli(['edit', ARTIFACT_INFO.slug, '--edits', editsFile, '--base-version', 'v1', '--json'])).exitCode).toBe(1);
  await writeFile(file, Buffer.from([0xff, 0xfe, 0xfd]));
  const invalid = await cli(['create', '--title', 'Report', '--file', file, '--json']);
  expect(JSON.parse(invalid.stdout).message).toContain('valid UTF-8');
  expect((await cli(['create', '--title', 'Report', '--file', join(vault.home(), 'missing.html'), '--json'])).exitCode).toBe(1);
  expect(fake.log).toHaveLength(0);
});

test('read-only vault profiles cannot create, update or edit', async () => {
  await setProfileReadOnly('claude', 'main', true);
  const file = join(vault.home(), 'report.html');
  const editsFile = join(vault.home(), 'edits.json');
  await writeFile(file, ARTIFACT_HTML);
  await writeFile(editsFile, JSON.stringify([{ old_text: '</p>', new_text: '</p>\n' }]));
  for (const args of [
    ['create', '--title', 'Report', '--file', file],
    ['update', ARTIFACT_INFO.slug, '--file', file, '--base-version', 'v1'],
    ['edit', ARTIFACT_INFO.slug, '--edits', editsFile, '--base-version', 'v1'],
  ]) {
    const refused = await cli([...args, '--json']);
    expect(refused.exitCode).toBe(2);
    expect(JSON.parse(refused.stdout).code).toBe('PERMISSION_DENIED');
  }
  expect(fake.log).toHaveLength(0);
});
