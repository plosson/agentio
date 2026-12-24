import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classicScript, MODEL_SCRIPT } from '../../../src/daemon/ui/assets';

// Runs the page's own source (model.ts as the page gets it, then core.js) in a
// sandbox whose browser globals are stubs, and returns the two functions under test.

const CORE = classicScript(readFileSync(join(import.meta.dir, '../../../src/daemon/ui/app/core.js'), 'utf8'));

type Reply = { status?: number; json?: unknown; reject?: boolean; badJson?: boolean };
type Api = (path: string, options?: RequestInit) => Promise<{ ok: boolean; lost: boolean; error: string; body: unknown; status: number }>;
type Ceremony = (kind: 'create' | 'get', options: unknown) => Promise<{ credential?: Record<string, unknown>; error?: string; cancelled?: boolean }>;

interface Sandbox {
  api: Api;
  passkeyCeremony: Ceremony;
  calls: Array<{ url: string; init?: RequestInit }>;
  unlocks: unknown[];
  jsonReads: number;
}

function sandbox(opts: { replies?: Record<string, Reply>; navigator?: unknown } = {}): Sandbox {
  const calls: Sandbox['calls'] = [];
  const unlocks: unknown[] = [];
  const box = { jsonReads: 0 } as { jsonReads: number };
  const fetchStub = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const reply = opts.replies?.[url] ?? { status: 200, json: {} };
    if (reply.reject) throw new TypeError('network down');
    const status = reply.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => {
        box.jsonReads++;
        if (reply.badJson) throw new SyntaxError('Unexpected token <');
        return reply.json;
      },
    };
  };
  const names = ['fetch', 'navigator', 'window', 'document', 'location', 'showUnlock', 'PLUGIN_METADATA', 'ICONS'];
  const factory = new Function(...names, `${MODEL_SCRIPT}\n${CORE}\nreturn { api, passkeyCeremony };`);
  const fns = factory(
    fetchStub,
    opts.navigator ?? {},
    {},
    { getElementById: () => ({}) },
    { reload() {}, origin: 'https://hub.test' },
    (locked: unknown) => unlocks.push(locked),
    {},
    {},
  );
  return {
    ...fns,
    calls,
    unlocks,
    get jsonReads() { return box.jsonReads; },
  };
}

const probeCalls = (s: Sandbox) => s.calls.filter((c) => c.url === '/ui/api/session');

describe('page script: api()', () => {
  test('200 JSON comes back as body', async () => {
    const s = sandbox({ replies: { '/ui/api/x': { status: 200, json: { a: 1 } } } });
    const r = await s.api('/ui/api/x');
    expect(r).toMatchObject({ ok: true, status: 200, body: { a: 1 }, lost: false, suggestion: '' });
    expect(s.unlocks).toEqual([]);
  });

  test('204 never reads a body', async () => {
    const s = sandbox({ replies: { '/ui/api/x': { status: 204 } } });
    const r = await s.api('/ui/api/x');
    expect(r).toMatchObject({ ok: true, status: 204, body: null, lost: false });
    expect(s.jsonReads).toBe(0);
  });

  test('a non-JSON error body does not throw', async () => {
    const s = sandbox({ replies: { '/ui/api/x': { status: 500, badJson: true } } });
    const r = await s.api('/ui/api/x');
    expect(r).toMatchObject({ ok: false, status: 500, body: null, lost: false, error: 'The hub answered 500.' });
  });

  test('a network rejection becomes status 0, not a throw', async () => {
    const s = sandbox({ replies: { '/ui/api/x': { reject: true } } });
    const r = await s.api('/ui/api/x');
    expect(r).toMatchObject({ ok: false, status: 0, body: null, lost: false });
    expect(r.error).toMatch(/^The hub did not answer/);
    expect(s.unlocks).toEqual([]);
  });

  test('503 on a normal route shows the gate and is lost', async () => {
    const s = sandbox({ replies: { '/ui/api/x': { status: 503, json: { error: 'locked' } } } });
    const r = await s.api('/ui/api/x');
    expect(r.lost).toBe(true);
    expect(r.ok).toBe(false);
    expect(s.unlocks).toEqual([true]);
    expect(probeCalls(s)).toHaveLength(0);
  });

  test('503 on the public passkey unlock route is inline, no gate', async () => {
    const s = sandbox({ replies: { '/ui/api/passkeys/unlock': { status: 503, json: { error: 'busy', suggestion: 'wait' } } } });
    const r = await s.api('/ui/api/passkeys/unlock', { method: 'POST' });
    expect(r).toMatchObject({ lost: false, status: 503, error: 'busy', suggestion: 'wait' });
    expect(s.unlocks).toEqual([]);
  });

  test('503 on /ui/api/unlock is inline too', async () => {
    const s = sandbox({ replies: { '/ui/api/unlock': { status: 503, json: { error: 'busy' } } } });
    const r = await s.api('/ui/api/unlock', { method: 'POST' });
    expect(r.lost).toBe(false);
    expect(s.unlocks).toEqual([]);
  });

  test('401 with probe authenticated:false, locked:false is lost and shows the sign-in gate', async () => {
    const s = sandbox({ replies: {
      '/ui/api/x': { status: 401, json: { error: 'no session' } },
      '/ui/api/session': { json: { authenticated: false, locked: false } },
    } });
    const r = await s.api('/ui/api/x');
    expect(r.lost).toBe(true);
    expect(s.unlocks).toEqual([false]);
    expect(probeCalls(s)).toHaveLength(1);
  });

  test('401 with probe authenticated:false, locked:true passes locked through', async () => {
    const s = sandbox({ replies: {
      '/ui/api/x': { status: 401, json: {} },
      '/ui/api/session': { json: { authenticated: false, locked: true } },
    } });
    expect((await s.api('/ui/api/x')).lost).toBe(true);
    expect(s.unlocks).toEqual([true]);
  });

  test('401 with probe authenticated:true is the call\'s own answer, inline', async () => {
    const s = sandbox({ replies: {
      '/ui/api/x': { status: 401, json: { error: 'Passkey did not verify', suggestion: 'Try again' } },
      '/ui/api/session': { json: { authenticated: true } },
    } });
    const r = await s.api('/ui/api/x');
    expect(r).toMatchObject({ ok: false, status: 401, lost: false, error: 'Passkey did not verify', suggestion: 'Try again' });
    expect(s.unlocks).toEqual([]);
  });

  test('401 where the probe rejects: inline, no gate, probed once', async () => {
    const s = sandbox({ replies: {
      '/ui/api/x': { status: 401, json: { error: 'nope' } },
      '/ui/api/session': { reject: true },
    } });
    const r = await s.api('/ui/api/x');
    expect(r).toMatchObject({ lost: false, status: 401, error: 'nope' });
    expect(s.unlocks).toEqual([]);
    expect(probeCalls(s)).toHaveLength(1);
  });

  test('401 where the probe returns non-JSON: inline, no gate, probed once', async () => {
    const s = sandbox({ replies: {
      '/ui/api/x': { status: 401, json: { error: 'nope' } },
      '/ui/api/session': { badJson: true },
    } });
    const r = await s.api('/ui/api/x');
    expect(r.lost).toBe(false);
    expect(s.unlocks).toEqual([]);
    expect(probeCalls(s)).toHaveLength(1);
  });

  test('401 where the probe answers JSON null or without the flag is not lost', async () => {
    for (const json of [null, {}, { locked: true }]) {
      const s = sandbox({ replies: { '/ui/api/x': { status: 401, json: {} }, '/ui/api/session': { json } } });
      const r = await s.api('/ui/api/x');
      expect(r.lost).toBe(false);
      expect(s.unlocks).toEqual([]);
    }
  });

  test('401 on the PUBLIC_401 routes never probes', async () => {
    for (const path of ['/ui/api/unlock', '/ui/api/passkeys/unlock', '/ui/api/passkeys/handoff']) {
      const s = sandbox({ replies: {
        [path]: { status: 401, json: { error: 'Wrong passphrase', suggestion: 'Retry' } },
        '/ui/api/session': { json: { authenticated: false, locked: true } },
      } });
      const r = await s.api(path, { method: 'POST' });
      expect(r).toMatchObject({ lost: false, status: 401, error: 'Wrong passphrase', suggestion: 'Retry' });
      expect(probeCalls(s)).toHaveLength(0);
      expect(s.unlocks).toEqual([]);
    }
  });

  test('503 on the handoff route is inline: a locked vault is the code\'s answer, not a lost session', async () => {
    const s = sandbox({ replies: { '/ui/api/passkeys/handoff': { status: 503, json: { error: 'Vault is locked' } } } });
    const r = await s.api('/ui/api/passkeys/handoff', { method: 'POST' });
    expect(r).toMatchObject({ lost: false, status: 503, error: 'Vault is locked' });
    expect(s.unlocks).toEqual([]);
  });

  test('a path that merely starts like a public route is not public', async () => {
    const s = sandbox({ replies: {
      '/ui/api/unlock/extra': { status: 401, json: {} },
      '/ui/api/session': { json: { authenticated: false, locked: true } },
    } });
    expect((await s.api('/ui/api/unlock/extra')).lost).toBe(true);
  });

  test('requests carry JSON Content-Type, caller headers win, other options pass through', async () => {
    const s = sandbox();
    await s.api('/ui/api/x', { method: 'POST', body: '{}', headers: { 'X-Extra': '1' } });
    expect(s.calls[0].init?.headers).toEqual({ 'Content-Type': 'application/json', 'X-Extra': '1' });
    expect(s.calls[0].init).toMatchObject({ method: 'POST', body: '{}' });
    await s.api('/ui/api/y', { headers: { 'Content-Type': 'text/plain' } });
    expect(s.calls[1].init?.headers && new Headers(s.calls[1].init.headers).get('Content-Type')).toBe('text/plain');
  });
});

const bytes = (...n: number[]) => new Uint8Array(n).buffer;
const b64 = (...n: number[]) => Buffer.from(n).toString('base64url');

const registration = (extra: Record<string, unknown> = {}) => ({
  id: 'cred-id',
  rawId: bytes(1, 2, 3),
  type: 'public-key',
  authenticatorAttachment: 'platform',
  response: { clientDataJSON: bytes(4, 5), attestationObject: bytes(6, 7), getTransports: () => ['internal'] },
  getClientExtensionResults: () => ({ prf: { enabled: true, results: { first: bytes(251, 255, 254) } } }),
  ...extra,
});

const assertion = (extra: Record<string, unknown> = {}) => ({
  id: 'cred-id',
  rawId: bytes(1, 2, 3),
  type: 'public-key',
  response: { clientDataJSON: bytes(4), authenticatorData: bytes(8), signature: bytes(9), userHandle: bytes(10) },
  getClientExtensionResults: () => ({ prf: { results: { first: bytes(251, 255, 254), second: bytes(250) } } }),
  ...extra,
});

const createOptions = { challenge: b64(1, 2), user: { id: b64(3), name: 'owner' }, rp: { name: 'hub' }, pubKeyCredParams: [] };
const getOptions = { challenge: b64(1, 2), allowCredentials: [{ type: 'public-key', id: b64(5) }], extensions: { prf: { eval: { first: b64(7, 8) } } } };

const domError = (name: string) => Object.assign(new Error(name), { name });

type Prompt = { publicKey: {
  challenge: Uint8Array;
  user: { id: Uint8Array };
  extensions: { prf: { eval: { first: Uint8Array } } };
  allowCredentials: { id: Uint8Array }[];
} };

function nav(impl: { create?: (o: Prompt) => unknown; get?: (o: Prompt) => unknown }) {
  return { credentials: { create: async (o: Prompt) => impl.create?.(o), get: async (o: Prompt) => impl.get?.(o) } };
}

describe('page script: passkeyCeremony()', () => {
  test('create: decodes options, returns a JSON-safe credential', async () => {
    let seen: Prompt | undefined;
    const s = sandbox({ navigator: nav({ create: (o) => { seen = o; return registration(); } }) });
    const r = await s.passkeyCeremony('create', createOptions);
    expect(seen?.publicKey.challenge).toBeInstanceOf(Uint8Array);
    expect(seen?.publicKey.user.id).toBeInstanceOf(Uint8Array);
    const json = JSON.parse(JSON.stringify(r.credential));
    expect(json).toEqual(r.credential);
    expect(json.rawId).toBe(b64(1, 2, 3));
    expect(json.response.attestationObject).toBe(b64(6, 7));
    expect(json.response.transports).toEqual(['internal']);
    expect(json.clientExtensionResults.prf.results.first).toBe(b64(251, 255, 254));
    expect(json.clientExtensionResults.prf.enabled).toBe(true);
  });

  test('create: the PRF eval salt reaches the browser as bytes; a bad one never calls it', async () => {
    let seen: Prompt | undefined;
    let called = 0;
    const s = sandbox({ navigator: nav({ create: (o) => { called++; seen = o; return registration(); } }) });
    const r = await s.passkeyCeremony('create', { ...createOptions, extensions: { prf: { eval: { first: b64(7, 8, 9) } } } });
    expect(r.credential).toBeDefined();
    expect(seen?.publicKey.extensions.prf.eval.first).toEqual(new Uint8Array([7, 8, 9]));
    expect(await s.passkeyCeremony('create', { ...createOptions, extensions: { prf: { eval: { first: 'AQ==' } } } })).toHaveProperty('error');
    expect(called).toBe(1);
  });

  test('get: decodes salts and ids, PRF results survive JSON as base64url', async () => {
    let seen: Prompt | undefined;
    const s = sandbox({ navigator: nav({ get: (o) => { seen = o; return assertion(); } }) });
    const r = await s.passkeyCeremony('get', getOptions);
    expect(seen?.publicKey.allowCredentials[0].id).toBeInstanceOf(Uint8Array);
    expect(seen?.publicKey.extensions.prf.eval.first).toEqual(new Uint8Array([7, 8]));
    const json = JSON.parse(JSON.stringify(r.credential));
    expect(json.clientExtensionResults.prf.results).toEqual({ first: b64(251, 255, 254), second: b64(250) });
    expect(json.clientExtensionResults.prf.results.first).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(json.response).toMatchObject({ authenticatorData: b64(8), signature: b64(9), userHandle: b64(10) });
  });

  test('NotAllowedError is a cancel, for both kinds', async () => {
    const fail = () => { throw domError('NotAllowedError'); };
    const s = sandbox({ navigator: nav({ create: fail, get: fail }) });
    expect(await s.passkeyCeremony('create', createOptions)).toEqual({ cancelled: true });
    expect(await s.passkeyCeremony('get', getOptions)).toEqual({ cancelled: true });
  });

  test('AbortError and InvalidStateError are errors, not cancels, and the error names them', async () => {
    for (const name of ['AbortError', 'InvalidStateError', 'SecurityError', 'NotSupportedError', 'UnknownError']) {
      const s = sandbox({ navigator: nav({ create: () => { throw domError(name); }, get: () => { throw domError(name); } }) });
      const c = await s.passkeyCeremony('create', createOptions);
      const g = await s.passkeyCeremony('get', getOptions);
      expect(c).toEqual({ error: `The passkey could not be created here (${name}).` });
      expect(g).toEqual({ error: `The passkey could not be used here (${name}).` });
    }
  });

  test('the browser\'s free-text message never reaches the error, only the name', async () => {
    const leaky = () => { throw Object.assign(new Error('credential AbC123 for https://evil.example rejected'), { name: 'InvalidStateError' }); };
    const s = sandbox({ navigator: nav({ create: leaky, get: leaky }) });
    for (const kind of ['create', 'get'] as const) {
      const r = await s.passkeyCeremony(kind, kind === 'create' ? createOptions : getOptions);
      expect(r.error).toContain('(InvalidStateError)');
      for (const bit of ['AbC123', 'evil', 'rejected', 'credential']) expect(r.error).not.toContain(bit);
    }
  });

  test('a name that is not a plain token (spaces, markup, a URL, too long, not a string) is left out', async () => {
    for (const name of ['Not Allowed', '<b>x</b>', 'https://evil.example', 'x'.repeat(41), '', 42, null, { toString: () => 'X' }]) {
      const s = sandbox({ navigator: nav({ get: () => { throw { name, message: 'secret' }; } }) });
      expect<unknown[]>([name, await s.passkeyCeremony('get', getOptions)]).toEqual([name, { error: 'The passkey could not be used here.' }]);
    }
  });

  test('a thrown non-Error (null, a string) is an error without a name, not a crash', async () => {
    for (const thrown of [null, undefined, 'InvalidStateError', 7]) {
      const s = sandbox({ navigator: nav({ get: () => { throw thrown; }, create: () => { throw thrown; } }) });
      expect(await s.passkeyCeremony('get', getOptions)).toEqual({ error: 'The passkey could not be used here.' });
      expect(await s.passkeyCeremony('create', createOptions)).toEqual({ error: 'The passkey could not be created here.' });
    }
  });

  test('a credential whose getClientExtensionResults throws is an error', async () => {
    const boom = () => { throw new Error('boom'); };
    const s = sandbox({ navigator: nav({ create: () => registration({ getClientExtensionResults: boom }), get: () => assertion({ getClientExtensionResults: boom }) }) });
    expect(await s.passkeyCeremony('create', createOptions)).toHaveProperty('error');
    expect(await s.passkeyCeremony('get', getOptions)).toHaveProperty('error');
  });

  test('the browser returning null is an error', async () => {
    const s = sandbox({ navigator: nav({ get: () => null }) });
    expect(await s.passkeyCeremony('get', getOptions)).toHaveProperty('error');
  });

  test('missing navigator.credentials is an error', async () => {
    for (const navigator of [{}, { credentials: undefined }]) {
      const s = sandbox({ navigator });
      expect(await s.passkeyCeremony('get', getOptions)).toHaveProperty('error');
      expect(await s.passkeyCeremony('create', createOptions)).toHaveProperty('error');
    }
  });

  test('bad base64url in options is an error and the browser is never called', async () => {
    let called = 0;
    const s = sandbox({ navigator: nav({ create: () => { called++; return registration(); }, get: () => { called++; return assertion(); } }) });
    for (const challenge of ['not valid!', 'AAAA==', 'a', 'a b']) {
      expect(await s.passkeyCeremony('get', { ...getOptions, challenge })).toHaveProperty('error');
      expect(await s.passkeyCeremony('create', { ...createOptions, challenge })).toHaveProperty('error');
    }
    expect(await s.passkeyCeremony('get', { ...getOptions, extensions: { prf: { eval: { first: '***' } } } })).toHaveProperty('error');
    expect(await s.passkeyCeremony('create', { ...createOptions, user: undefined })).toHaveProperty('error');
    expect(called).toBe(0);
  });
});
