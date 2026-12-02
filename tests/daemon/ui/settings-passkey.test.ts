import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { MODEL_SCRIPT } from '../../../src/daemon/ui/assets';

// Runs settings.js (as the page gets it) with stubbed browser globals and a scripted core.

const SETTINGS = readFileSync(join(import.meta.dir, '../../../src/daemon/ui/app/settings.js'), 'utf8');
const GUIDANCE = /^Nothing was added\. .*“Use a different passkey”.*turn off its passkey saving for this site\.$/;

function setup(ceremonies: Array<any>, replies: Record<string, any> = {}) {
  const err = { textContent: '', hidden: true };
  const button = { textContent: 'Add a passkey', disabled: false };
  const els: Record<string, any> = { 'passkey-error': err, 'passkey-add': button };
  const seen: string[] = [];
  const names = ['document', 'window', 'location', 'navigator', 'state', 'api', 'passkeyCeremony', 'isIpHost', 'currentRoute', 'toast', 'render', 'listItem', 'pageHead'];
  const factory = new Function(...names, `${MODEL_SCRIPT}\nconst $ = (id) => document.getElementById(id);\nconst VIEWS = {}, ACTIONS = {}, SUBMITS = {}, CHANGES = {};\n${SETTINGS}\nreturn { SUBMITS, passkeysSection };`);
  const api = async (path: string) => { seen.push(path); return replies[path] ?? { ok: true, body: {} }; };
  const fns = factory(
    { getElementById: (id: string) => els[id] },
    { PublicKeyCredential: {} },
    { hostname: 'hub.test' },
    { userAgent: '' },
    { passkeys: { passkeys: [], notify: null }, rows: [] },
    api,
    async () => ceremonies.shift(),
    () => false,
    () => ({ view: 'settings' }),
    () => {},
    () => {},
    () => '',
    () => '',
  );
  return { ...fns, err, seen };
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
});
