import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Command } from 'commander';
import { ARTIFACTS_MCP_URL, ClaudeArtifactsClient, validateArtifactEdits } from '../../../src/plugins/claude/artifacts-client';
import { registerClaudeCommands } from '../../../src/plugins/claude/commands';
import { collectCommands } from '../../../src/utils/command-tree';
import { caught, FakeFetch } from '../../helpers/fake-fetch';

const TOKEN = 'sk-ant-oat01-ARTIFACT-SECRET';
const INFO = { slug: '11111111-2222-4333-8444-555555555555', title: 'Liège plan', version: 'v1', read: 'users' };
const HTML = '<!doctype html>\n<title>Liège plan</title>\n<p>Original 🐢</p>';
let fake: FakeFetch;
let id: number;
beforeEach(() => { fake = new FakeFetch(); id = 0; });
afterEach(() => fake.restore());

function answer(result: unknown): void { fake.answer({ status: 200, body: { jsonrpc: '2.0', id: ++id, result } }); }
function text(value: unknown) { return { type: 'text', text: JSON.stringify(value) }; }
function info(): void { answer({ content: [text(INFO)] }); }
function resource(data = HTML, size = Buffer.byteLength(data), blob = Buffer.from(data).toString('base64')): void {
  const uri = `artifact://${INFO.slug}/index.html`;
  answer({ content: [text({ version: 'v1', files: [{ uri, path: 'index.html', size }] }), { type: 'resource', resource: { uri, mimeType: 'text/html', blob } }] });
}
function part(body: string, next?: number, version = 'v1#part'): void {
  answer({ content: [text({ version, notice: 'wrapped in a tag named untrusted-document-abc', ...(next ? { next_offset: next } : {}) }), { type: 'text', text: `<untrusted-document-abc>${body}</untrusted-document-abc>` }] });
}
function client() { return new ClaudeArtifactsClient({ token: TOKEN, kind: 'oauth' }); }
function calls() { return fake.log.map((r) => (r.body as { params: { name: string; arguments: Record<string, unknown> } }).params); }

test('raw resource export preserves UTF-8 bytes and uses only the profile token and fixed MCP endpoint', async () => {
  info(); resource();
  const doc = await client().document('https://claude.ai/artifact/example?sk=shared-key');
  expect(doc.data).toEqual(Buffer.from(HTML));
  expect(doc.info).toEqual(INFO);
  expect(calls().map((c) => c.name)).toEqual(['get_artifact', 'read_file']);
  expect(calls()[1].arguments).toEqual({ slug: INFO.slug, paths: ['index.html'] });
  expect(fake.log[0]).toMatchObject({ method: 'POST', url: ARTIFACTS_MCP_URL, headers: { authorization: `Bearer ${TOKEN}`, 'mcp-protocol-version': '2025-11-25', 'user-agent': 'claude-code/2.1.346 (cli)' } });
});

test('an oversized resource falls back to all document parts, removing envelopes without adding newlines', async () => {
  info(); answer({ isError: true, content: [{ type: 'text', text: 'read_file failed (HTTP 413): file too large' }] });
  part('<!doctype html>\n', 2); part('<p>literal </untrusted-document-other> stays</p>');
  const doc = await client().document(INFO.slug);
  expect(doc.data.toString()).toBe('<!doctype html>\n<p>literal </untrusted-document-other> stays</p>');
  expect(calls().slice(2).map((c) => c.arguments.offset)).toEqual([1, 2]);
});

test('a concurrent edit during pagination is refused instead of mixing two versions', async () => {
  info(); answer({ isError: true, content: [{ type: 'text', text: 'file too large' }] });
  part('<!doctype html>\n', 2); part('<p>new version</p>', undefined, 'v2#part');
  expect((await caught(client().document(INFO.slug))).message).toContain('changed while downloading');
});

test('a page that refuses bulk resource reads can still use the permitted text export', async () => {
  info(); answer({ isError: true, content: [{ type: 'text', text: 'read_file failed (HTTP 403): bulk reads refused for a coauthored page' }] });
  part(HTML);
  expect((await client().document(INFO.slug)).data.toString()).toBe(HTML);
  expect(calls().map((c) => c.name)).toEqual(['get_artifact', 'read_file', 'read_artifact']);
});

test('invalid resource base64 and incorrect byte counts are refused', async () => {
  info(); resource(HTML, 1);
  expect((await caught(client().document(INFO.slug))).message).toContain('size does not match');
  id = 0; info(); resource(HTML, 1, '!!!!');
  expect((await caught(client().document(INFO.slug))).message).toContain('invalid base64');
});

test('broken pagination is refused, rather than silently exporting a partial document', async () => {
  info(); answer({ isError: true, content: [{ type: 'text', text: 'file too large' }] });
  part('no newline', 2);
  expect((await caught(client().document(INFO.slug))).message).toContain('inconsistent document pagination');
});

test('list --all preserves search parameters and follows every cursor', async () => {
  answer({ content: [text({ artifacts: [{ slug: 'a' }], next_cursor: 'page2', shared_with_everyone: [] })] });
  answer({ content: [text({ artifacts: [{ slug: 'b' }], next_cursor: null, search_incomplete: true })] });
  const result = await client().list({ query: 'infra', limit: 10, sharedOnly: true, all: true });
  expect(result).toMatchObject({ artifacts: [{ slug: 'a' }, { slug: 'b' }], next_cursor: null, search_incomplete: true });
  expect(calls().map((c) => c.arguments)).toEqual([
    { paged: true, limit: 10, query: 'infra', shared_only: true },
    { paged: true, limit: 10, query: 'infra', shared_only: true, cursor: 'page2' },
  ]);
});

test('repeated list cursors cannot loop forever', async () => {
  for (let n = 0; n < 2; n++) answer({ content: [text({ artifacts: [], next_cursor: 'same' })] });
  expect((await caught(client().list({ all: true }))).message).toContain('repeated a list cursor');
});

test('API keys fail before a request; HTTP and tool errors never reveal the token', async () => {
  expect(() => new ClaudeArtifactsClient({ kind: 'apiKey', token: 'sk-ant-api03-secret' })).toThrow('account OAuth token');
  expect(fake.log).toHaveLength(0);
  fake.answer({ status: 403, raw: `denied ${TOKEN}` });
  const denied = await caught(client().info(INFO.slug));
  expect(denied.code).toBe('PERMISSION_DENIED');
  expect(denied.message).not.toContain(TOKEN);
  expect(denied.suggestion).toContain('profile add --method account');
  answer({ isError: true, content: [{ type: 'text', text: `read failed (HTTP 401): ${TOKEN}` }] });
  const failed = await caught(client().info(INFO.slug));
  expect(failed.code).toBe('AUTH_FAILED');
  expect(failed.message).not.toContain(TOKEN);
});

test('deletion requires the current title and sends the resolved UUID, not an arbitrary link', async () => {
  info();
  expect((await caught(client().delete('a-link', 'old title'))).code).toBe('INVALID_PARAMS');
  expect(calls().map((c) => c.name)).toEqual(['get_artifact']);
  id = 0; info(); answer({ content: [text({ deleted: true })] });
  expect(await client().delete('a-link', INFO.title)).toMatchObject({ slug: INFO.slug, deleted: true });
  expect(calls().at(-1)).toEqual({ name: 'delete_artifact', arguments: { slug: INFO.slug, artifact_title: INFO.title } });
});

test('create publishes the complete original HTML privately without an existing slug or visibility grant', async () => {
  answer({ content: [text({ ...INFO, read: 'owner', version: 'new-version', url: 'https://claude.ai/artifact/new' })] });
  const result = await client().create(HTML, { title: '  New plan  ', icon: 'diagram', label: 'First draft' });
  expect(result).toMatchObject({ read: 'owner', version: 'new-version' });
  expect(calls()).toEqual([{ name: 'publish_version', arguments: { content: HTML, title: 'New plan', icon: 'diagram', label: 'First draft' } }]);
});

test('invalid HTML, an empty title and oversized UTF-8 input fail without requests', async () => {
  for (const content of ['', '<h1>fragment</h1>', '{"data":1}', '<!doctype html>' + 'é'.repeat(8 * 1024 * 1024)]) {
    expect((await caught(client().create(content, { title: 'Plan' }))).code).toBe('INVALID_PARAMS');
  }
  expect((await caught(client().create(HTML, { title: '  ' }))).code).toBe('INVALID_PARAMS');
  expect(fake.log).toHaveLength(0);
});

test('update echoes the supplied base version and existing sharing without changing the title or contract', async () => {
  info(); answer({ content: [text({ ...INFO, version: 'v2' })] });
  expect(await client().update('https://claude.ai/artifact/example', HTML, { baseVersion: 'v1', label: 'Revised' })).toMatchObject({ version: 'v2' });
  expect(calls()[1]).toEqual({ name: 'publish_version', arguments: { slug: INFO.slug, base_version: 'v1', shared_live: 'users', content: HTML, label: 'Revised' } });
});

test('public updates echo the old public title, and only rename when explicitly requested', async () => {
  answer({ content: [text({ ...INFO, read: 'public' })] }); answer({ content: [text({ ...INFO, title: 'New title', version: 'v2' })] });
  await client().update(INFO.slug, HTML, { baseVersion: 'v1', title: 'New title' });
  expect(calls()[1].arguments).toMatchObject({ shared_live: 'public', artifact_title: INFO.title, title: 'New title' });
});

test('private updates omit shared_live instead of adding a grant', async () => {
  answer({ content: [text({ ...INFO, read: 'owner' })] }); answer({ content: [text({ ...INFO, read: 'owner', version: 'v2' })] });
  await client().update(INFO.slug, HTML, { baseVersion: 'v1' });
  expect(calls()[1].arguments.shared_live).toBeUndefined();
});

test('stale versions stop before publishing, and a partial version cannot replace the whole document', async () => {
  info();
  expect((await caught(client().update(INFO.slug, HTML, { baseVersion: 'old-version' }))).message).toContain('has changed');
  expect(calls().map((c) => c.name)).toEqual(['get_artifact']);
  expect((await caught(client().update(INFO.slug, HTML, { baseVersion: 'v1#part' }))).code).toBe('INVALID_PARAMS');
  expect(fake.log).toHaveLength(1);
});

test('a server-side version conflict is not retried with a newer version', async () => {
  info(); answer({ isError: true, content: [{ type: 'text', text: 'publish failed (HTTP 409): version conflict' }] });
  expect((await caught(client().update(INFO.slug, HTML, { baseVersion: 'v1' }))).message).toContain('version conflict');
  expect(calls().map((c) => c.name)).toEqual(['get_artifact', 'publish_version']);
});

test('edit passes exact text and the served path in one atomic operation', async () => {
  const edits = [{ old_text: 'old value', new_text: '' }, { old_text: 'name', new_text: 'New 🐢 name' }];
  info(); answer({ content: [text({ ...INFO, version: 'v2' })] });
  await client().edit(INFO.slug, edits, { baseVersion: 'v1', path: 'data/content.json', label: 'Cleanup' });
  expect(calls()[1]).toEqual({ name: 'edit_version', arguments: { slug: INFO.slug, base_version: 'v1', shared_live: 'users', edits, path: 'data/content.json', label: 'Cleanup' } });
});

test('edits validate count, exact text, byte limits and incompatible path/title before requests', async () => {
  for (const value of [[], {}, [{ old_text: '', new_text: 'x' }], [{ old_text: 'x', new_text: 1 }], Array(65).fill({ old_text: 'x', new_text: 'y' }), [{ old_text: 'é'.repeat(32 * 1024 + 1), new_text: '' }]]) {
    expect(() => validateArtifactEdits(value)).toThrow();
  }
  expect((await caught(client().edit(INFO.slug, [{ old_text: 'a', new_text: 'b' }], { baseVersion: 'v1', path: 'data.json', title: 'New' }))).code).toBe('INVALID_PARAMS');
  expect(fake.log).toHaveLength(0);
});

test('lost write responses warn about an unknown outcome and do not retry creation', async () => {
  fake.answer('network-error');
  const error = await caught(client().create(HTML, { title: 'Plan' }));
  expect(error.code).toBe('NETWORK_ERROR');
  expect(error.suggestion).toContain('may have completed');
  expect(fake.log).toHaveLength(1);
});

test('malformed write replies and server failures also explain the uncertain outcome', async () => {
  fake.answer({ status: 200, raw: 'not JSON' });
  expect((await caught(client().create(HTML, { title: 'Plan' }))).suggestion).toContain('may have completed');
  fake.answer({ status: 500, raw: `server error ${TOKEN}` });
  const error = await caught(client().create(HTML, { title: 'Plan' }));
  expect(error.suggestion).toContain('may have completed');
  expect(error.message).not.toContain(TOKEN);
  expect(fake.log).toHaveLength(2);
});

test('a successful text receipt is returned without turning the completed write into a retryable failure', async () => {
  answer({ content: [{ type: 'text', text: 'Published at https://claude.ai/artifact/example' }] });
  expect(await client().create(HTML, { title: 'Plan' })).toEqual({ content: [{ type: 'text', text: 'Published at https://claude.ai/artifact/example' }] });
});

test('a tool-level server failure also leaves the write outcome unconfirmed', async () => {
  answer({ isError: true, content: [{ type: 'text', text: 'publish failed (HTTP 502): upstream disconnected' }] });
  const error = await caught(client().create(HTML, { title: 'Plan' }));
  expect(error.suggestion).toContain('may have completed');
  expect(fake.log).toHaveLength(1);
});

test('the generated command reference advertises JSON, examples and the required delete confirmation', () => {
  const program = new Command(); registerClaudeCommands(program);
  const commands = collectCommands(program).filter((c) => c.fullPath.startsWith('claude artifacts '));
  expect(commands.map((c) => c.fullPath.split(' ').at(-1))).toEqual(['list', 'search', 'create', 'update', 'edit', 'info', 'get', 'fetch', 'files', 'delete', 'tools']);
  for (const command of commands) { expect(command.output).toBe('json'); expect(command.examples).toContain('agentio claude artifacts'); }
  expect(commands.find((c) => c.fullPath.endsWith(' delete'))?.options.find((o) => o.long === '--confirm-title')?.required).toBe(true);
  for (const name of ['update', 'edit']) expect(commands.find((c) => c.fullPath.endsWith(` ${name}`))?.options.find((o) => o.long === '--base-version')?.required).toBe(true);
  expect(commands.some((c) => c.options.some((o) => o.long === '--local'))).toBe(false);
});

test('an account sign-in sends its current access token; an account kind holding a non-OAuth token is refused', async () => {
  info();
  await new ClaudeArtifactsClient({ kind: 'account', token: TOKEN, refreshToken: 'REFRESH-NEVER-SENT', expiresAt: Date.now() + 3_600_000 }).info(INFO.slug);
  expect(fake.log[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
  expect(JSON.stringify(fake.log[0])).not.toContain('REFRESH-NEVER-SENT');
  expect(() => new ClaudeArtifactsClient({ kind: 'account', token: 'sk-ant-api03-secret' })).toThrow('account OAuth token');
});
