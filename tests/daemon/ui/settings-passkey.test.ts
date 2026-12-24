import { required } from '../../../src/utils/required';
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MODEL_SCRIPT } from '../../../src/daemon/ui/assets';

// Runs settings.js (as the page gets it) with stubbed browser globals and a scripted core.

const IN_APP = required(readFileSync(join(import.meta.dir, '../../../src/daemon/ui/app/core.js'), 'utf8').match(/function inApp\(\) \{[^}]*\}/))[0];
const SETTINGS = readFileSync(join(import.meta.dir, '../../../src/daemon/ui/app/settings.js'), 'utf8');
const GUIDANCE = /^Nothing was added\. .*“Use a different passkey”.*turn off its passkey saving for this site\.$/;

function setup(ceremonies: unknown[], replies: Record<string, unknown> = {}, window: Record<string, unknown> = { PublicKeyCredential: {} }, passkeys: unknown[] = []) {
  const err = { textContent: '', hidden: true };
  const button = { textContent: 'Add a passkey', disabled: false };
  const els: Record<string, Record<string, unknown>> = { 'passkey-error': err, 'passkey-add': button };
  const seen: string[] = [];
  const prompts: Array<[string, unknown]> = [];
  const toasts: string[] = [];
  let renders = 0;
  const names = ['document', 'window', 'location', 'navigator', 'state', 'api', 'passkeyCeremony', 'isIpHost', 'currentRoute', 'toast', 'render', 'listItem', 'pageHead'];
  const factory = new Function(...names, `${MODEL_SCRIPT}\n${IN_APP}\nconst $ = (id) => document.getElementById(id);\nconst VIEWS = {}, ACTIONS = {}, SUBMITS = {}, CHANGES = {};\n${SETTINGS}\nreturn { SUBMITS, passkeysSection };`);
  const api = async (path: string) => { seen.push(path); return replies[path] ?? { ok: true, body: {} }; };
  const fns = factory(
    { getElementById: (id: string) => els[id] },
    window,
    { hostname: 'hub.test', origin: 'https://hub.test' },
    { userAgent: '' },
    { passkeys: { passkeys, notify: null }, rows: [] },
    api,
    async (kind: string, options: unknown) => { prompts.push([kind, options]); return ceremonies.shift(); },
    () => false,
    () => ({ view: 'settings' }),
    (text: string) => toasts.push(text),
    () => { renders++; },
    () => '',
    () => '',
  );
  return { ...fns, err, seen, prompts, toasts, get renders() { return renders; } };
}

const form = { elements: { name: { value: 'Mac' }, passphrase: { value: 'pw' } } };

describe('settings: passkey enrolment guidance', () => {
  test('the help line is in the Add a passkey form', () => {
    const { passkeysSection } = setup([]);
    const out = passkeysSection().__html;
    expect(out).toContain('If a password manager extension opens instead and fails, choose its “Use a different passkey” option.');
  });

  test('a cancelled create shows the guidance, without a cross, and stops', async () => {
    const s = setup([{ cancelled: true }]);
    await s.SUBMITS['add-passkey'](form);
    expect(s.err.hidden).toBe(false);
    expect(s.err.textContent).toMatch(GUIDANCE);
    expect(s.seen).toEqual(['/ui/api/passkeys/register/options']);
  });

  test('a cancelled get shows the guidance and never finishes', async () => {
    const s = setup([{ credential: { id: 'x' } }, { cancelled: true }]);
    await s.SUBMITS['add-passkey'](form);
    expect(s.err.textContent).toMatch(GUIDANCE);
    expect(s.seen).not.toContain('/ui/api/passkeys/register/finish');
  });

  test('a real error keeps its own cross message, not the guidance', async () => {
    const s = setup([{ error: 'The passkey could not be created here.' }]);
    await s.SUBMITS['add-passkey'](form);
    expect(s.err.textContent).toBe('✗ The passkey could not be created here.');
  });

  test('one prompt: a passkey from verify finishes with no second prompt and no finish call', async () => {
    const s = setup([{ credential: { id: 'x' } }], {
      '/ui/api/passkeys/register/verify': { ok: true, body: { passkey: { id: 'x', name: 'Mac', createdAt: 't', lastUsedAt: null } } },
    });
    await s.SUBMITS['add-passkey'](form);
    expect(s.prompts.map(([kind]: [string, unknown]) => kind)).toEqual(['create']);
    expect(s.seen).toEqual(['/ui/api/passkeys/register/options', '/ui/api/passkeys/register/verify']);
    expect(s.toasts).toEqual(['Passkey “Mac” added']);
    expect(s.renders).toBe(1);
    expect(s.err.hidden).toBe(true);
  });

  test('two prompts: the get prompt receives verify\'s options, then finish', async () => {
    const options = { challenge: 'AQ', extensions: { prf: { eval: { first: 'Ag' } } } };
    const s = setup([{ credential: { id: 'x' } }, { credential: { id: 'x', kind: 'get' } }], {
      '/ui/api/passkeys/register/verify': { ok: true, body: { options } },
    });
    await s.SUBMITS['add-passkey'](form);
    expect(s.prompts).toEqual([['create', {}], ['get', options]]);
    expect(s.seen).toEqual(['/ui/api/passkeys/register/options', '/ui/api/passkeys/register/verify', '/ui/api/passkeys/register/finish']);
    expect(s.toasts).toEqual(['Passkey “Mac” added']);
  });

  test('a refused verify shows the hub\'s message, with no second prompt and no toast', async () => {
    const s = setup([{ credential: { id: 'x' } }], {
      '/ui/api/passkeys/register/verify': { ok: false, error: 'This passkey can\'t unlock the vault.' },
    });
    await s.SUBMITS['add-passkey'](form);
    expect(s.prompts).toHaveLength(1);
    expect(s.err.textContent).toBe('✗ This passkey can\'t unlock the vault.');
    expect(s.toasts).toEqual([]);
  });

  test('a failed get on the two-prompt path names the browser error and never finishes', async () => {
    const s = setup([{ credential: { id: 'x' } }, { error: 'The passkey could not be used here (InvalidStateError).' }], {
      '/ui/api/passkeys/register/verify': { ok: true, body: { options: { challenge: 'AQ' } } },
    });
    await s.SUBMITS['add-passkey'](form);
    expect(s.err.textContent).toBe('✗ The passkey could not be used here (InvalidStateError).');
    expect(s.seen).not.toContain('/ui/api/passkeys/register/finish');
    expect(s.toasts).toEqual([]);
  });

  test('a sheet result with neither a credential nor a reason stops quietly at either prompt', async () => {
    const atCreate = setup([{}]);
    await atCreate.SUBMITS['add-passkey'](form);
    expect(atCreate.seen).toEqual(['/ui/api/passkeys/register/options']);
    expect(atCreate.err.hidden).toBe(true);
    const atGet = setup([{ credential: { id: 'x' } }, {}], {
      '/ui/api/passkeys/register/verify': { ok: true, body: { options: { challenge: 'AQ' } } },
    });
    await atGet.SUBMITS['add-passkey'](form);
    expect(atGet.seen).not.toContain('/ui/api/passkeys/register/finish');
    expect(atGet.err.hidden).toBe(true);
    expect([...atCreate.toasts, ...atGet.toasts]).toEqual([]);
  });

  // The three hub steps, each with what reaching it takes and the path that must not follow.
  const twoPrompt = { '/ui/api/passkeys/register/verify': { ok: true, body: { options: { challenge: 'AQ' } } } };
  const steps = [
    { path: '/ui/api/passkeys/register/options', ceremonies: [] as unknown[], replies: {}, prompts: 0 },
    { path: '/ui/api/passkeys/register/verify', ceremonies: [{ credential: { id: 'x' } }], replies: {}, prompts: 1 },
    { path: '/ui/api/passkeys/register/finish', ceremonies: [{ credential: { id: 'x' } }, { credential: { id: 'x' } }], replies: twoPrompt, prompts: 2 },
  ];

  test('a refusal at each step shows the hub\'s message with a cross and stops there', async () => {
    for (const step of steps) {
      const s = setup([...step.ceremonies], { ...step.replies, [step.path]: { ok: false, status: 400, error: `refused at ${step.path}` } });
      await s.SUBMITS['add-passkey'](form);
      expect([step.path, s.err.hidden, s.err.textContent]).toEqual([step.path, false, `✗ refused at ${step.path}`]);
      expect(s.seen[s.seen.length - 1]).toBe(step.path);
      expect(s.prompts).toHaveLength(step.prompts);
      expect(s.toasts).toEqual([]);
      expect(s.renders).toBe(0);
    }
  });

  test('a lost session at each step shows nothing under the form and stops there', async () => {
    for (const step of steps) {
      const s = setup([...step.ceremonies], { ...step.replies, [step.path]: { ok: false, lost: true, status: 401, error: 'Unauthorized' } });
      await s.SUBMITS['add-passkey'](form);
      expect([step.path, s.err.hidden]).toEqual([step.path, true]);
      expect(s.seen[s.seen.length - 1]).toBe(step.path);
      expect(s.prompts).toHaveLength(step.prompts);
      expect(s.toasts).toEqual([]);
    }
  });
});

describe('settings: passkeys inside the AgentIO app', () => {
  const NOTE = 'Add passkeys in your browser: <a href="https://hub.test/ui" target="_blank" rel="noopener noreferrer">https://hub.test/ui</a>';
  const listed = [{ id: 'pk1', name: 'Mac · Safari', createdAt: '2026-11-01T10:00:00Z', lastUsedAt: null }];

  test('the app shows where to add passkeys instead of the form, and keeps the list and Remove', () => {
    for (const window of [{}, { PublicKeyCredential: {} }, { passkeySignIn: async () => '' }]) {
      const out = setup([], {}, { ...window, agentioCompanion: { ...window, present: true } }, listed).passkeysSection().__html;
      expect(out).toContain(NOTE);
      expect(out).not.toContain('data-submit="add-passkey"');
      expect(out).not.toContain('Add a passkey');
      expect(out).not.toContain("This browser can't make passkeys.");
      expect(out).toContain('Mac · Safari');
      expect(out).toContain('data-action="remove-passkey" data-id="pk1"');
    }
  });

  test('a browser keeps the form and shows no note', () => {
    const out = setup([], {}, { PublicKeyCredential: {} }, listed).passkeysSection().__html;
    expect(out).toContain('data-submit="add-passkey"');
    expect(out).not.toContain('Add passkeys in your browser');
    expect(out).toContain('data-action="remove-passkey" data-id="pk1"');
  });
});
