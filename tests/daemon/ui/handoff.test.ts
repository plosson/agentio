import { required } from '../../../src/utils/required';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classicScript, MODEL_SCRIPT } from '../../../src/daemon/ui/assets';

// Runs unlock.js and main.js (as the page gets them) with stubbed browser globals and a scripted core:
// the passkey screen of the AgentIO app's sheet, the gate inside the app, and the boot that picks between them.

const APP = join(import.meta.dir, '../../../src/daemon/ui/app');
const UNLOCK = classicScript(readFileSync(join(APP, 'unlock.js'), 'utf8'));
const IN_APP = required(readFileSync(join(import.meta.dir, '../../../src/daemon/ui/app/core.js'), 'utf8').match(/function inApp\(\) \{[^}]*\}/))[0];
const MAIN = readFileSync(join(APP, 'main.js'), 'utf8');

const CHALLENGE = `${'A'.repeat(20)}-_${'z9'.repeat(10)}Q`;
const STATE = 'abcdefghij_-0123456789';
const CODE = `${'c'.repeat(42)}_`;
const VERIFIER = `${'v'.repeat(41)}-0`;
const HASH = `#passkey-handoff?challenge=${CHALLENGE}&state=${STATE}`;
const CALLBACK = `agentio-companion://passkey?code=${CODE}&state=${STATE}`;
const CANCELLED = `agentio-companion://passkey?error=cancelled&state=${STATE}`;
const OPTIONS = { challenge: 'AQ', allowCredentials: [] };
const CREDENTIAL = { id: 'cred', response: { clientDataJSON: 'AQ' } };
const APP_FAILED = '✗ The AgentIO app could not sign in with a passkey.';
const INVALID = 'This sign-in link is not valid. Close this window and try again.';
const HEAD = '<div class="stacked"><svg class="vault" id="vault" aria-hidden="true" viewBox="0 0 1 1"></svg><span>agentio</span></div>';

type Reply = { ok: boolean; status?: number; body?: unknown; error?: string; suggestion?: string; lost?: boolean };

interface Options {
  hash?: string;
  hostname?: string;
  replies?: Record<string, Reply>;
  ceremony?: unknown;
  companion?: unknown;
  publicKeyCredential?: boolean;
  passphrase?: boolean;
}

function unlockPage(opts: Options = {}) {
  const els: Record<string, Record<string, unknown>> = {
    'unlock-error': { textContent: '', hidden: true },
    'passkey-btn': { textContent: 'Continue with passkey', disabled: false, hidden: true },
    'gate-dialog': { open: false },
  };
  if (opts.passphrase) els.passphrase = { value: '', removeAttribute() {}, setAttribute() {}, focus() {}, select() {} };
  const posts: Array<{ path: string; body: unknown }> = [];
  const prompts: Array<[string, unknown]> = [];
  const chrome: boolean[] = [];
  const location: Record<string, unknown> = { hash: opts.hash ?? HASH, hostname: opts.hostname ?? 'hub.test', origin: 'https://hub.test' };
  const window: Record<string, unknown> = { matchMedia: () => ({ matches: true }) };
  if (opts.publicKeyCredential !== false) window.PublicKeyCredential = {};
  if (opts.companion !== undefined) window.agentioCompanion = opts.companion;
  const replies: Record<string, Reply> = {
    '/ui/api/passkeys/unlock/options': { ok: true, body: OPTIONS },
    '/ui/api/passkeys/unlock': { ok: true, body: { code: CODE } },
    '/ui/api/passkeys/handoff': { ok: true, body: { ok: true } },
    '/ui/api/session': { ok: true, body: { authenticated: true, passkeys: true } },
    ...opts.replies,
  };
  const api = async (path: string, init: { body?: string } = {}) => {
    posts.push({ path, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    return replies[path] ?? { ok: true, body: {} };
  };
  const ceremony = async (kind: string, options: unknown) => { prompts.push([kind, options]); return opts.ceremony ?? { credential: CREDENTIAL }; };
  const main = { innerHTML: '' };
  const names = ['window', 'document', 'location', 'main', 'state', 'api', 'passkeyCeremony', 'isIpHost', 'showChrome', 'setTitle', 'loadAll', 'render', 'currentRoute', 'formOpen', 'VAULT_ICON'];
  const factory = new Function(...names, `${MODEL_SCRIPT}\n${IN_APP}\nconst $ = (id) => document.getElementById(id);\nconst ACTIONS = {}, SUBMITS = {};\n${UNLOCK}\nreturn { ACTIONS, showHandoff, offerPasskey, showUnlock };`);
  const fns = factory(
    window,
    { getElementById: (id: string) => els[id] ?? null },
    location,
    main,
    { ui: {}, loaded: false },
    api,
    ceremony,
    (host: string) => /^\d+\.\d+\.\d+\.\d+$/.test(host),
    (on: boolean) => chrome.push(on),
    () => {},
    async () => false,
    () => {},
    () => ({ view: 'overview' }),
    () => false,
    '<svg viewBox="0 0 1 1"></svg>',
  );
  return { ...fns, els, posts, prompts, chrome, location, main, paths: () => posts.map((p) => p.path) };
}

const click = (page: ReturnType<typeof unlockPage>, action: string) => page.ACTIONS[action](page.els['passkey-btn']);

describe('the passkey screen in the AgentIO app\'s sheet', () => {
  test('shows only the title, Continue with passkey and a Cancel link to the cancelled callback', () => {
    const page = unlockPage();
    page.showHandoff({ challenge: CHALLENGE, state: STATE });
    const out = page.main.innerHTML;
    expect(page.chrome).toEqual([false]);
    expect(out).toContain('<h1>Sign in to the AgentIO app</h1>');
    expect(out).toContain('data-action="passkey-handoff">Continue with passkey</button>');
    expect(out).toContain(`href="${CANCELLED.replace('&', '&amp;')}"`);
    expect(out).toContain('>Cancel</a>');
    expect(out).toContain('id="unlock-error"');
    expect(out).not.toContain('passphrase');
    expect(out).not.toContain(CHALLENGE);
    expect(out).toContain('Continue only if the AgentIO app opened this window.');
  });

  test('the handoff screen and the gate share one header, drawn by one function', () => {
    const page = unlockPage({ passphrase: true });
    page.showHandoff({ challenge: CHALLENGE, state: STATE });
    expect(page.main.innerHTML).toContain(`<div class="gate">${HEAD}`);
    page.showUnlock(true);
    expect(page.main.innerHTML).toContain(`<div class="gate">${HEAD}`);
    expect(UNLOCK.split('class="stacked"').length - 1).toBe(1);
  });

  test('a link that does not validate gets a screen with no button, no form and no way back to the app', () => {
    const page = unlockPage();
    page.showHandoff(null);
    const out = page.main.innerHTML;
    expect(page.chrome).toEqual([false]);
    expect(out).toContain(`<div class="gate">${HEAD}`);
    expect(out).toContain(INVALID);
    for (const absent of ['<button', '<form', '<input', 'data-action', 'agentio-companion', 'href=', 'passphrase', 'Continue']) {
      expect([absent, out.includes(absent)]).toEqual([absent, false]);
    }
  });

  test('Continue: the unlock options, one get prompt, the assertion with the challenge, then the callback', async () => {
    const page = unlockPage();
    await click(page, 'passkey-handoff');
    expect(page.prompts).toEqual([['get', OPTIONS]]);
    expect(page.posts).toEqual([
      { path: '/ui/api/passkeys/unlock/options', body: {} },
      { path: '/ui/api/passkeys/unlock', body: { response: CREDENTIAL, handoff: { challenge: CHALLENGE } } },
    ]);
    expect(page.location.href).toBe(CALLBACK);
    expect(page.els['passkey-btn'].disabled).toBe(true);
    expect(page.els['unlock-error'].hidden).toBe(true);
  });

  test('a closed system sheet stays on the screen, silently, with the button back', async () => {
    const page = unlockPage({ ceremony: { cancelled: true } });
    await click(page, 'passkey-handoff');
    expect(page.paths()).toEqual(['/ui/api/passkeys/unlock/options']);
    expect(page.location.href).toBeUndefined();
    expect(page.els['unlock-error'].hidden).toBe(true);
    expect(page.els['passkey-btn']).toMatchObject({ disabled: false, textContent: 'Continue with passkey' });
  });

  test('a failed sheet, refused options or a refused assertion show inline and never call back', async () => {
    const cases: Array<[Options, string]> = [
      [{ ceremony: { error: 'The passkey could not be used here.' } }, '✗ The passkey could not be used here. Close this window and use the passphrase in the AgentIO app.'],
      [{ replies: { '/ui/api/passkeys/unlock/options': { ok: false, status: 429, error: 'Too many tries' } } }, '✗ Too many tries'],
      [{ replies: { '/ui/api/passkeys/unlock': { ok: false, status: 401, error: 'Passkey is not registered', suggestion: 'Use another.' } } }, '✗ Passkey is not registered Use another.'],
    ];
    for (const [opts, message] of cases) {
      const page = unlockPage(opts);
      await click(page, 'passkey-handoff');
      expect(page.location.href).toBeUndefined();
      expect(page.els['unlock-error']).toMatchObject({ hidden: false, textContent: message });
      expect(page.els['passkey-btn'].disabled).toBe(false);
    }
  });

  test('a code from the hub that is not 43 characters of base64url never reaches a callback', async () => {
    for (const body of [{}, { code: CODE.slice(1) }, { code: `${CODE.slice(9)}&state=x` }, { code: 42 }, { code: `${CODE}#` }, null]) {
      const page = unlockPage({ replies: { '/ui/api/passkeys/unlock': { ok: true, body } } });
      await click(page, 'passkey-handoff');
      expect([body, page.location.href]).toEqual([body, undefined]);
      expect(page.els['unlock-error'].hidden).toBe(false);
      expect(page.els['unlock-error'].textContent).not.toContain(CODE.slice(0, 20));
    }
  });

  test('a hash changed after the screen showed is not trusted: no call, no callback', async () => {
    for (const hash of ['#settings', `#passkey-handoff?challenge=${CHALLENGE}&state=${STATE}x`, `#passkey-handoff?challenge=${CHALLENGE}&state=${STATE}&x=1`]) {
      const page = unlockPage({ hash });
      await click(page, 'passkey-handoff');
      expect(page.posts).toEqual([]);
      expect(page.prompts).toEqual([]);
      expect(page.location.href).toBeUndefined();
      expect(page.els['unlock-error']).toMatchObject({ hidden: false, textContent: `✗ ${INVALID}` });
    }
  });

  test('Cancel goes to the cancelled callback and says to close the window', () => {
    const page = unlockPage();
    page.ACTIONS['handoff-cancel']();
    expect(page.location.href).toBe(CANCELLED);
    expect(page.els['unlock-error']).toMatchObject({ hidden: false, textContent: 'Cancelled — close this window.' });
    expect(page.posts).toEqual([]);
  });

  test('Cancel with a hash that no longer validates goes nowhere and says the link is not valid', () => {
    for (const hash of [`#passkey-handoff?challenge=${CHALLENGE}&state=${STATE.slice(1)}+`, '#settings', '']) {
      const page = unlockPage({ hash });
      page.ACTIONS['handoff-cancel']();
      expect([hash, page.location.href]).toEqual([hash, undefined]);
      expect(page.els['unlock-error']).toMatchObject({ hidden: false, textContent: `✗ ${INVALID}` });
    }
  });
});

describe('the gate inside the AgentIO app', () => {
  const offered = async (opts: Options) => {
    const page = unlockPage({ hash: '', ...opts });
    await page.offerPasskey();
    return page.els['passkey-btn'].hidden === false;
  };

  test('an app without passkeySignIn never shows the passkey button, even with WebAuthn and passkeys', async () => {
    for (const companion of [{ present: true }, { present: true, passkeySignIn: 'yes' }, { present: true, passkeySignIn: null }]) {
      expect([companion, await offered({ companion })]).toEqual([companion, false]);
    }
  });

  test('an app with passkeySignIn shows it when the hub has passkeys, even without WebAuthn in the web view', async () => {
    const companion = { present: true, passkeySignIn: async () => '' };
    expect(await offered({ companion, publicKeyCredential: false })).toBe(true);
    expect(await offered({ companion, replies: { '/ui/api/session': { ok: true, body: { passkeys: false } } } })).toBe(false);
    expect(await offered({ companion, replies: { '/ui/api/session': { ok: false, status: 0, body: null } } })).toBe(false);
    expect(await offered({ companion, hostname: '192.168.1.4' })).toBe(false);
  });

  test('a browser is unchanged: WebAuthn and passkeys show the button, no WebAuthn or an IP hides it', async () => {
    expect(await offered({})).toBe(true);
    expect(await offered({ publicKeyCredential: false })).toBe(false);
    expect(await offered({ hostname: '10.0.0.1' })).toBe(false);
    expect(await offered({ replies: { '/ui/api/session': { ok: true, body: { passkeys: false } } } })).toBe(false);
  });

  const inApp = (reply: unknown, opts: Options = {}) => {
    let calls = 0;
    const companion = { present: true, passkeySignIn: () => { calls++; return typeof reply === 'function' ? reply() : Promise.resolve(reply); } };
    const page = unlockPage({ hash: '', passphrase: true, companion, ...opts });
    return { page, calls: () => calls };
  };

  test('the app\'s code and verifier are posted for a session, then the hub opens; no WebAuthn here', async () => {
    const { page, calls } = inApp(JSON.stringify({ code: CODE, verifier: VERIFIER }));
    await click(page, 'passkey-unlock');
    expect(calls()).toBe(1);
    expect(page.prompts).toEqual([]);
    expect(page.posts).toEqual([
      { path: '/ui/api/passkeys/handoff', body: { code: CODE, verifier: VERIFIER } },
      { path: '/ui/api/session', body: undefined },
    ]);
    expect(page.els['unlock-error'].hidden).toBe(true);
  });

  test('a cancelled sheet shows nothing and posts nothing', async () => {
    const { page } = inApp('{"cancelled":true}');
    await click(page, 'passkey-unlock');
    expect(page.posts).toEqual([]);
    expect(page.els['unlock-error'].hidden).toBe(true);
    expect(page.els['passkey-btn'].disabled).toBe(false);
  });

  test('the app\'s error shows in the gate\'s error line', async () => {
    const { page } = inApp('{"error":"Another passkey sign-in is already open."}');
    await click(page, 'passkey-unlock');
    expect(page.posts).toEqual([]);
    expect(page.els['unlock-error']).toMatchObject({ hidden: false, textContent: '✗ Another passkey sign-in is already open.' });
  });

  test('garbage, a rejection or a throw from the bridge is an error: nothing posted, never WebAuthn', async () => {
    const replies: unknown[] = [
      undefined, null, 42, { code: CODE, verifier: VERIFIER }, 'not json', '{}', JSON.stringify({ code: CODE }),
      JSON.stringify({ code: CODE.slice(1), verifier: VERIFIER }), JSON.stringify({ code: CODE, verifier: VERIFIER, cancelled: true }),
      () => Promise.reject(new Error('bridge gone')), () => { throw new Error('sync'); },
    ];
    for (const reply of replies) {
      const { page } = inApp(reply);
      await click(page, 'passkey-unlock');
      expect([reply, page.posts]).toEqual([reply, []]);
      expect(page.prompts).toEqual([]);
      expect(page.els['unlock-error'].textContent).toBe(APP_FAILED);
    }
  });

  test('an app whose passkeySignIn vanished is an error, not a WebAuthn fallback', async () => {
    const page = unlockPage({ hash: '', passphrase: true, companion: { present: true } });
    await click(page, 'passkey-unlock');
    expect(page.posts).toEqual([]);
    expect(page.prompts).toEqual([]);
    expect(page.els['unlock-error'].textContent).toBe(APP_FAILED);
  });

  test('a refused code shows the hub\'s message inline and does not open the hub', async () => {
    const { page } = inApp(JSON.stringify({ code: CODE, verifier: VERIFIER }), {
      replies: { '/ui/api/passkeys/handoff': { ok: false, status: 401, error: 'This sign-in code is not valid' } },
    });
    await click(page, 'passkey-unlock');
    expect(page.paths()).toEqual(['/ui/api/passkeys/handoff']);
    expect(page.els['unlock-error']).toMatchObject({ hidden: false, textContent: '✗ This sign-in code is not valid' });
    expect(page.els['passkey-btn'].disabled).toBe(false);
  });

  test('a failed sheet on the browser\'s gate still points to the passphrase on this page', async () => {
    const page = unlockPage({ hash: '', passphrase: true, ceremony: { error: 'The passkey could not be used here.' } });
    await click(page, 'passkey-unlock');
    expect(page.els['unlock-error'].textContent).toBe('✗ The passkey could not be used here. Use the passphrase instead.');
  });

  test('a browser\'s passkey button is unchanged: WebAuthn, then the assertion with no handoff', async () => {
    const page = unlockPage({ hash: '', passphrase: true });
    await click(page, 'passkey-unlock');
    expect(page.prompts).toEqual([['get', OPTIONS]]);
    expect(page.posts.slice(0, 2)).toEqual([
      { path: '/ui/api/passkeys/unlock/options', body: {} },
      { path: '/ui/api/passkeys/unlock', body: { response: CREDENTIAL } },
    ]);
    expect(page.paths()).not.toContain('/ui/api/passkeys/handoff');
  });
});

describe('boot', () => {
  function boot(hash: string) {
    const calls: string[] = [];
    const handoffs: unknown[] = [];
    const element = () => ({ addEventListener() {}, classList: { add() {} } });
    const names = ['window', 'document', 'location', 'api', 'openHub', 'showUnlock', 'showUnreachable', 'showHandoff'];
    const run = new Function(...names, `${MODEL_SCRIPT}\n${IN_APP}\nconst $ = (id) => document.getElementById(id);\nconst ACTIONS = {}, CHANGES = {}, INPUTS = {}, SUBMITS = {};\n${MAIN}`);
    run(
      { addEventListener() {} },
      { getElementById: element, addEventListener() {}, documentElement: element() },
      { hash },
      async (path: string) => { calls.push(`api ${path}`); return { ok: true, status: 200, body: { authenticated: true, locked: false } }; },
      async () => { calls.push('openHub'); },
      () => calls.push('showUnlock'),
      () => calls.push('showUnreachable'),
      (handoff: unknown) => handoffs.push(handoff),
    );
    return { calls, handoffs };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  test('the handoff hash shows its screen even with a session, and loads nothing', async () => {
    const b = boot(HASH);
    await settle();
    expect(b.handoffs).toEqual([{ challenge: CHALLENGE, state: STATE }]);
    expect(b.calls).toEqual([]);
  });

  test('a handoff hash that does not validate shows the not-valid screen, not the gate, and loads nothing', async () => {
    for (const hash of [`#passkey-handoff?challenge=${CHALLENGE}`, `${HASH}&x=1`, `#passkey-handoff?challenge=${CHALLENGE.slice(1)}=&state=${STATE}`, '#passkey-handoff', '#passkey-handoff?']) {
      const b = boot(hash);
      await settle();
      expect([hash, b.handoffs]).toEqual([hash, [null]]);
      expect(b.calls).toEqual([]);
    }
  });

  test('any other hash boots as usual', async () => {
    for (const hash of ['#settings', '', '#profiles', `#x${HASH}`, `#settings${HASH}`]) {
      const b = boot(hash);
      await settle();
      expect([hash, b.handoffs]).toEqual([hash, []]);
      expect(b.calls).toEqual(['api /ui/api/session', 'openHub']);
    }
  });
});
