import { existsSync, writeFileSync } from 'fs';
import { unlink } from 'fs/promises';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { withTempVault } from '../helpers/vault';
import { SoftAuthenticator } from '../helpers/authenticator';
import { startStubPager, type StubPager } from '../helpers/stub-pager';
import { createRequestHandler, type PeerSource } from '../../src/daemon/api';
import { clearSessions } from '../../src/daemon/session';
import { unlockLimiter, passkeyOptionsLimiter } from '../../src/daemon/routes-ui';
import {
  relyingPartyOf, registrationOptions, verifyRegistration, finishRegistration, resetCeremonies, ceremonyCounts,
} from '../../src/daemon/passkeys';
import { loadPasskeys, passkeyStorePath, unwrapPassphrase } from '../../src/vault/passkey-store';
import { loadVault, lockVault, saveVault, isVaultUnlocked, CURRENT_VAULT_VERSION } from '../../src/vault/vault';
import { clearPassphraseCache } from '../../src/vault/passphrase';
import { readPointer } from '../../src/vault/pointer';
import { bootstrapVault } from '../../src/commands/vault-init';

process.env.AGENTIO_TRUSTED_IP_HEADER = 'x-forwarded-for';

const PW = 'hub-passphrase-123';
const ORIGIN = 'http://hub';
const peer: PeerSource = { requestIP: () => ({ address: '10.0.0.5' }) };
const handle = createRequestHandler({ version: 'test' });

function call(path: string, init: RequestInit & { ip?: string } = {}): Promise<Response> {
  const { ip = '198.51.100.1', ...rest } = init;
  const headers = new Headers(rest.headers);
  headers.set('x-forwarded-for', ip);
  return handle(new Request(`${ORIGIN}${path}`, { ...rest, headers }), peer);
}

const post = (path: string, body: unknown, ip?: string) =>
  call(path, {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
    ip,
  });

withTempVault('agentio-passkey-routes-', () => ({ passphrase: PW }));

beforeEach(() => {
  // seedVault leaves the vault unlocked through the env var; the daemon starts locked.
  delete process.env.AGENTIO_PASSPHRASE;
  lockVault();
  clearSessions();
  unlockLimiter.reset();
  passkeyOptionsLimiter.reset();
  resetCeremonies();
});

afterEach(() => {
  clearSessions();
  resetCeremonies();
});

/** Enrols through Task 2's functions; the vault must be unlocked for the passphrase to wrap. */
async function enrol(auth: SoftAuthenticator, passphrase = PW) {
  const rp = relyingPartyOf(new Request(`${ORIGIN}/`));
  const opts = await registrationOptions(rp, 's1', 'Laptop');
  const created = await auth.create(opts, rp.origin);
  const step = await verifyRegistration(rp, 's1', created, passphrase);
  if (!('options' in step)) throw new Error('expected the second prompt');
  return finishRegistration(rp, 's1', await auth.get(step.options, rp.origin), passphrase);
}

async function enrolled(): Promise<SoftAuthenticator> {
  process.env.AGENTIO_PASSPHRASE = PW;
  const auth = new SoftAuthenticator();
  await enrol(auth);
  delete process.env.AGENTIO_PASSPHRASE;
  lockVault();
  return auth;
}

async function assertion(auth: SoftAuthenticator, ip?: string) {
  const res = await post('/ui/api/passkeys/unlock/options', {}, ip);
  expect(res.status).toBe(200);
  return auth.get(await res.json(), ORIGIN);
}

const unlockWith = (response: unknown, ip?: string) => post('/ui/api/passkeys/unlock', { response }, ip);
const cookieOf = (res: Response) => (res.headers.get('set-cookie') ?? '').split(';')[0];

describe('passkey unlock', () => {
  test('a locked vault is unlocked and the browser signed in', async () => {
    const auth = await enrolled();
    expect(isVaultUnlocked()).toBe(false);
    const res = await unlockWith(await assertion(auth));
    expect(res.status).toBe(200);
    const cookie = cookieOf(res);
    expect(cookie).not.toBe('');
    expect(isVaultUnlocked()).toBe(true);
    const session = await call('/ui/api/session', { headers: { cookie } });
    expect(await session.json()).toMatchObject({ authenticated: true, locked: false });
  });

  test('an unlocked vault with no session: the passkey signs in', async () => {
    const auth = await enrolled();
    process.env.AGENTIO_PASSPHRASE = PW;
    expect(isVaultUnlocked()).toBe(true);
    const res = await unlockWith(await assertion(auth));
    expect(res.status).toBe(200);
    const session = await call('/ui/api/session', { headers: { cookie: cookieOf(res) } });
    expect(await session.json()).toMatchObject({ authenticated: true, locked: false });
  });

  test('a new vault at the same path: the old passkey neither signs in nor is healed into it', async () => {
    const auth = await enrolled();
    // An assertion prepared while the old vault's passkeys were current.
    const old = await assertion(auth, '192.0.2.80');
    // The old vault goes; a new one is created at the same path the way the CLI does it.
    const path = (await readPointer())!;
    await unlink(path);
    await bootstrapVault({ passphrase: 'second-vault-pass-789' }, { version: CURRENT_VAULT_VERSION, config: { profiles: {} }, credentials: {} });
    expect(existsSync(path)).toBe(true);
    expect(existsSync(passkeyStorePath())).toBe(false);

    // The new vault is unlocked (its passphrase is resident): the old passkey must not sign in.
    expect(isVaultUnlocked()).toBe(true);
    const res = await unlockWith(old, '192.0.2.81');
    expect(res.status).toBe(401);
    expect(cookieOf(res)).toBe('');
    expect(existsSync(passkeyStorePath())).toBe(false);
    expect((await post('/ui/api/passkeys/unlock/options', {}, '192.0.2.82')).status).toBe(404);
  });

  test('the session probe says only whether passkeys exist', async () => {
    const before = await (await call('/ui/api/session')).json();
    expect(before).toEqual({ authenticated: false, locked: true, passkeys: false });
    await enrolled();
    const after = await (await call('/ui/api/session')).json();
    expect(after).toEqual({ authenticated: false, locked: true, passkeys: true });
  });

  test('a passkey that predates a passphrase change fails with the stale message, then heals', async () => {
    const auth = await enrolled();
    // What `agentio vault passphrase` does: decrypt with the old one, re-save under the new one.
    process.env.AGENTIO_PASSPHRASE = PW;
    const contents = await loadVault();
    const NEXT = 'brand-new-passphrase-456';
    process.env.AGENTIO_PASSPHRASE = NEXT;
    clearPassphraseCache();
    await saveVault(contents);
    delete process.env.AGENTIO_PASSPHRASE;
    lockVault();

    const stale = await unlockWith(await assertion(auth, '192.0.2.1'), '192.0.2.1');
    expect(stale.status).toBe(401);
    const body: any = await stale.json();
    expect(JSON.stringify(body)).toContain('This passkey was set up before the passphrase changed.');
    expect(JSON.stringify(body)).toContain('Unlock with the passphrase once; the passkey refreshes the next time you use it.');
    expect(isVaultUnlocked()).toBe(false);

    const ok = await post('/ui/api/unlock', { passphrase: NEXT }, '192.0.2.2');
    expect(ok.status).toBe(200);
    const healed = await unlockWith(await assertion(auth, '192.0.2.3'), '192.0.2.3');
    expect(healed.status).toBe(200);

    lockVault();
    clearSessions();
    const again = await unlockWith(await assertion(auth, '192.0.2.4'), '192.0.2.4');
    expect(again.status).toBe(200);
    expect(isVaultUnlocked()).toBe(true);
  });

  test('replaying a response fails; concurrent unlocks on one challenge give exactly one 200', async () => {
    const auth = await enrolled();
    const response = await assertion(auth);
    expect((await unlockWith(response)).status).toBe(200);
    expect((await unlockWith(response)).status).toBe(401);

    lockVault();
    const again = await assertion(auth);
    const results = await Promise.all([unlockWith(again), unlockWith(again), unlockWith(again)]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  });

  test('a tampered response or a foreign origin does not unlock', async () => {
    const auth = await enrolled();
    const res = await post('/ui/api/passkeys/unlock/options', {});
    const wrong = await auth.get(await res.json(), 'http://evil');
    expect((await unlockWith(wrong)).status).toBe(401);
    expect((await unlockWith({ nonsense: true })).status).toBe(401);
    expect(isVaultUnlocked()).toBe(false);
  });

  test('the rate limit is shared with passphrase unlock: the 6th attempt in a minute is refused', async () => {
    await enrolled();
    for (let i = 0; i < 3; i++) expect((await post('/ui/api/unlock', { passphrase: 'wrong' })).status).toBe(401);
    for (let i = 0; i < 2; i++) expect((await unlockWith({ nonsense: true })).status).toBe(401);
    const sixth = await unlockWith({ nonsense: true });
    expect(sixth.status).toBe(429);
    expect(((await sixth.json()) as any).code).toBe('RATE_LIMITED');
    // Options have their own limiter, so a locked-out address can still fetch them (the unlock itself is refused).
    expect((await post('/ui/api/passkeys/unlock/options', {})).status).toBe(200);
    // Another address is unaffected.
    expect((await post('/ui/api/passkeys/unlock', { response: { nonsense: true } }, '203.0.113.9')).status).toBe(401);
  });

  test('five successful passkey logins in a minute from one address all succeed', async () => {
    const auth = await enrolled();
    for (let i = 0; i < 5; i++) {
      lockVault();
      clearSessions();
      expect((await unlockWith(await assertion(auth))).status).toBe(200);
    }
    lockVault();
    clearSessions();
    const sixth = await unlockWith(await assertion(auth));
    expect(sixth.status).toBe(429);
  });

  test('fetching options ten times does not eat into the passphrase attempts', async () => {
    await enrolled();
    for (let i = 0; i < 10; i++) expect((await post('/ui/api/passkeys/unlock/options', {})).status).toBe(200);
    for (let i = 0; i < 5; i++) expect((await post('/ui/api/unlock', { passphrase: 'wrong' })).status).toBe(401);
    expect((await post('/ui/api/unlock', { passphrase: 'wrong' })).status).toBe(429);
  });

  test('the 31st options request in a minute is RATE_LIMITED; another address is unaffected', async () => {
    await enrolled();
    for (let i = 0; i < 30; i++) expect((await post('/ui/api/passkeys/unlock/options', {})).status).toBe(200);
    const res = await post('/ui/api/passkeys/unlock/options', {});
    expect(res.status).toBe(429);
    expect(((await res.json()) as any).code).toBe('RATE_LIMITED');
    expect((await post('/ui/api/passkeys/unlock/options', {}, '203.0.113.9')).status).toBe(200);
  });

  test('options with no passkey is 404; a body that is not JSON is 400', async () => {
    expect((await post('/ui/api/passkeys/unlock/options', {})).status).toBe(404);
    await enrolled();
    expect((await post('/ui/api/passkeys/unlock', 'not json')).status).toBe(400);
  });

  test('no response carries the passphrase, the PRF output, the salt or the wrapped blob', async () => {
    const auth = await enrolled();
    const stored = (await loadPasskeys()).passkeys[0];
    const salt = Buffer.from(stored.prfSalt, 'base64url');
    const prf = auth.prfOutput(salt).toString('base64url');
    const options = await post('/ui/api/passkeys/unlock/options', {});
    const optionsText = await options.clone().text();
    const unlocked = await unlockWith(await auth.get(await options.json(), ORIGIN));
    const texts = [await unlocked.text(), JSON.stringify([...unlocked.headers]), await (await call('/ui/api/session')).text()];
    for (const t of texts) {
      for (const secret of [PW, prf, stored.wrapped]) expect(t).not.toContain(secret);
    }
    // The salt is public by design in the options (the browser needs it); nothing else leaks.
    for (const secret of [PW, prf, stored.wrapped]) expect(optionsText).not.toContain(secret);
  });
});

describe('adversarial inputs', () => {
  test('unlock needs an object `response`; the bare assertion is refused', async () => {
    const auth = await enrolled();
    const bodies = [{}, { response: 'x' }, { response: null }, { response: [1] }];
    for (const [i, body] of bodies.entries()) {
      const res = await post('/ui/api/passkeys/unlock', body, `192.0.2.${60 + i}`);
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).code).toBe('INVALID_PARAMS');
    }
    // The bare assertion (no wrapper) is not accepted either; its inner `response` is not a ceremony.
    const bare = await post('/ui/api/passkeys/unlock', await assertion(auth, '192.0.2.50'), '192.0.2.70');
    expect(bare.status).toBe(401);
    expect(isVaultUnlocked()).toBe(false);
  });

  test('a JSON body that is not an object is 400 on every public route, never a 500', async () => {
    await enrolled();
    let n = 0;
    for (const path of ['/ui/api/unlock', '/ui/api/passkeys/unlock/options', '/ui/api/passkeys/unlock']) {
      for (const body of ['null', '42', '"x"', '[]', 'true']) {
        const res = await post(path, body, `192.0.2.${150 + n++}`);
        expect(res.status).toBe(400);
        expect(((await res.json()) as any).code).toBe('INVALID_PARAMS');
      }
    }
    expect(isVaultUnlocked()).toBe(false);
  });

  test('a corrupt passkeys.json leaves the probe at 200 without a path, and the passphrase still works', async () => {
    writeFileSync(passkeyStorePath(), '{ garbage');
    const probe = await call('/ui/api/session');
    expect(probe.status).toBe(200);
    const text = await probe.text();
    expect(JSON.parse(text)).toEqual({ authenticated: false, locked: true, passkeys: false });
    expect(text).not.toContain('passkeys.json');
    expect(text).not.toContain('/');
    const ok = await post('/ui/api/unlock', { passphrase: PW });
    expect(ok.status).toBe(200);
    const session = await call('/ui/api/session', { headers: { cookie: cookieOf(ok) } });
    expect(await session.json()).toMatchObject({ authenticated: true, locked: false });
  });
});

describe('enrolling and managing passkeys over HTTP', () => {
  const NAME = 'Laptop';
  const TOKEN = 'AbCdEfGh12345678';

  async function signIn(ip = '198.51.100.1'): Promise<string> {
    const res = await post('/ui/api/unlock', { passphrase: PW }, ip);
    expect(res.status).toBe(200);
    return cookieOf(res);
  }

  const authed = (cookie: string, path: string, init: RequestInit & { ip?: string } = {}) =>
    call(path, { ...init, headers: { ...(init.headers as object), cookie, 'content-type': 'application/json' } });
  const send = (cookie: string, method: string, path: string, body?: unknown, ip?: string) =>
    authed(cookie, path, { method, body: body === undefined ? undefined : JSON.stringify(body), ip });

  async function enrolOverHttp(cookie: string, auth: SoftAuthenticator, name = NAME, ip?: string) {
    const options = await send(cookie, 'POST', '/ui/api/passkeys/register/options', { name, passphrase: PW }, ip);
    expect(options.status).toBe(200);
    const created = await auth.create(await options.json(), ORIGIN);
    const verify = await send(cookie, 'POST', '/ui/api/passkeys/register/verify', { response: created }, ip);
    expect(verify.status).toBe(200);
    const assertion = await auth.get(((await verify.json()) as any).options, ORIGIN);
    return send(cookie, 'POST', '/ui/api/passkeys/register/finish', { response: assertion }, ip);
  }

  test('enrols end to end; the list shows public fields only; the passkey then unlocks', async () => {
    const cookie = await signIn();
    const auth = new SoftAuthenticator();
    const done = await enrolOverHttp(cookie, auth);
    expect(done.status).toBe(200);
    const { passkey } = (await done.json()) as any;
    expect(Object.keys(passkey).sort()).toEqual(['createdAt', 'id', 'lastUsedAt', 'name']);
    expect(passkey.name).toBe(NAME);

    const listed = await send(cookie, 'GET', '/ui/api/passkeys');
    const text = await listed.text();
    const body = JSON.parse(text);
    expect(body).toEqual({ passkeys: [passkey], notify: null });
    const stored = (await loadPasskeys()).passkeys[0];
    for (const secret of [stored.publicKey, stored.prfSalt, stored.wrapped, PW]) expect(text).not.toContain(secret);

    lockVault();
    clearSessions();
    const res = await unlockWith(await assertion(auth, '192.0.2.10'), '192.0.2.10');
    expect(res.status).toBe(200);
    expect(isVaultUnlocked()).toBe(true);
  });

  test('one prompt: verify saves and returns the public passkey; it unlocks with the PRF over its stored salt', async () => {
    const cookie = await signIn();
    const auth = new SoftAuthenticator({ prfAtCreate: true });
    const options = await send(cookie, 'POST', '/ui/api/passkeys/register/options', { name: NAME, passphrase: PW });
    const creation = (await options.json()) as any;
    const created = await auth.create(creation, ORIGIN);
    const verify = await send(cookie, 'POST', '/ui/api/passkeys/register/verify', { response: created });
    expect(verify.status).toBe(200);
    const text = await verify.text();
    const body = JSON.parse(text);
    expect(Object.keys(body)).toEqual(['passkey']);
    expect(Object.keys(body.passkey).sort()).toEqual(['createdAt', 'id', 'lastUsedAt', 'name']);
    expect(body.passkey).toMatchObject({ id: auth.id, name: NAME, lastUsedAt: null });

    const stored = (await loadPasskeys()).passkeys[0];
    expect(stored.prfSalt).toBe(creation.extensions.prf.eval.first);
    const salt = Buffer.from(stored.prfSalt, 'base64url');
    const prf = auth.prfOutput(salt);
    expect(unwrapPassphrase(stored.wrapped, prf, salt)).toBe(PW);
    for (const secret of [PW, prf.toString('base64url'), stored.wrapped, stored.publicKey, stored.prfSalt]) expect(text).not.toContain(secret);
    expect(((await (await send(cookie, 'GET', '/ui/api/passkeys')).json()) as any).passkeys).toEqual([body.passkey]);

    // Nothing is pending: no get challenge was ever issued, so register/finish has nothing it could complete.
    expect(ceremonyCounts()).toMatchObject({ registrations: 0, pending: 0 });

    // The create-time PRF output and the get-time one agree: the passkey unlocks a locked vault.
    lockVault();
    clearSessions();
    const res = await unlockWith(await assertion(auth, '192.0.2.11'), '192.0.2.11');
    expect(res.status).toBe(200);
    expect(isVaultUnlocked()).toBe(true);
  });

  test('two prompts: verify returns { options } over the creation salt, saves nothing until finish', async () => {
    const cookie = await signIn();
    const auth = new SoftAuthenticator();
    const options = await send(cookie, 'POST', '/ui/api/passkeys/register/options', { name: NAME, passphrase: PW });
    const creation = (await options.json()) as any;
    const verify = await send(cookie, 'POST', '/ui/api/passkeys/register/verify', { response: await auth.create(creation, ORIGIN) });
    const body = (await verify.json()) as any;
    expect(Object.keys(body)).toEqual(['options']);
    expect(body.options.extensions.prf.eval.first).toBe(creation.extensions.prf.eval.first);
    expect(body.options.allowCredentials.map((c: any) => c.id)).toEqual([auth.id]);
    expect(existsSync(passkeyStorePath())).toBe(false);
    expect(ceremonyCounts()).toMatchObject({ registrations: 0, pending: 1 });
    const done = await send(cookie, 'POST', '/ui/api/passkeys/register/finish', { response: await auth.get(body.options, ORIGIN) });
    expect(done.status).toBe(200);
    expect(ceremonyCounts()).toMatchObject({ registrations: 0, pending: 0 });
    expect((await loadPasskeys()).passkeys[0].prfSalt).toBe(creation.extensions.prf.eval.first);
  });

  test('one prompt with a malformed PRF output is 400; nothing saved, nothing to finish', async () => {
    const cookie = await signIn();
    for (const [i, first] of [Buffer.alloc(16, 1).toString('base64url'), Buffer.alloc(32, 0xff).toString('base64'), 5].entries()) {
      const ip = `192.0.2.${40 + i}`;
      const auth = new SoftAuthenticator({ prfAtCreate: true });
      const options = await send(cookie, 'POST', '/ui/api/passkeys/register/options', { name: NAME, passphrase: PW }, ip);
      const created: any = await auth.create(await options.json(), ORIGIN);
      created.clientExtensionResults.prf.results.first = first;
      const verify = await send(cookie, 'POST', '/ui/api/passkeys/register/verify', { response: created }, ip);
      expect([first, verify.status]).toEqual([first, 400]);
      expect(JSON.stringify(await verify.json())).toContain('PRF extension');
      expect(ceremonyCounts()).toMatchObject({ registrations: 0, pending: 0 });
    }
    expect(existsSync(passkeyStorePath())).toBe(false);
  });

  test('one prompt with a create-time output that differs from sign-in fails closed; the passphrase still works', async () => {
    const cookie = await signIn();
    const auth = new SoftAuthenticator({ prfAtCreate: true });
    const options = await send(cookie, 'POST', '/ui/api/passkeys/register/options', { name: NAME, passphrase: PW });
    const created: any = await auth.create(await options.json(), ORIGIN);
    // Well-formed, but not what the authenticator gives for this salt at sign-in.
    created.clientExtensionResults.prf.results.first = Buffer.alloc(32, 7).toString('base64url');
    expect((await send(cookie, 'POST', '/ui/api/passkeys/register/verify', { response: created })).status).toBe(200);
    lockVault();
    clearSessions();
    const res = await unlockWith(await assertion(auth, '192.0.2.12'), '192.0.2.12');
    expect(res.status).toBe(401);
    expect(cookieOf(res)).toBe('');
    expect(isVaultUnlocked()).toBe(false);
    expect((await post('/ui/api/unlock', { passphrase: PW }, '192.0.2.13')).status).toBe(200);
    expect(isVaultUnlocked()).toBe(true);
  });

  test('one prompt from another session is refused and saves nothing', async () => {
    const cookie = await signIn();
    const other = await signIn('192.0.2.31');
    const auth = new SoftAuthenticator({ prfAtCreate: true });
    const options = await send(cookie, 'POST', '/ui/api/passkeys/register/options', { name: NAME, passphrase: PW });
    const created = await auth.create(await options.json(), ORIGIN);
    expect((await send(other, 'POST', '/ui/api/passkeys/register/verify', { response: created })).status).toBe(401);
    expect(existsSync(passkeyStorePath())).toBe(false);
  });

  test('no session is 401 on every route; a locked vault is 503', async () => {
    const routes: Array<[string, string, unknown?]> = [
      ['POST', '/ui/api/passkeys/register/options', { name: NAME, passphrase: PW }],
      ['POST', '/ui/api/passkeys/register/verify', { response: {} }],
      ['POST', '/ui/api/passkeys/register/finish', { response: {} }],
      ['GET', '/ui/api/passkeys'],
      ['DELETE', '/ui/api/passkeys/abc'],
      ['PUT', '/ui/api/passkeys/notify', { profile: null }],
      ['POST', '/ui/api/passkeys/notify/test', {}],
    ];
    for (const [method, path, body] of routes) {
      const res = await call(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
      expect(res.status).toBe(401);
    }
    const cookie = await signIn();
    lockVault();
    for (const [method, path, body] of routes) {
      const res = await send(cookie, method, path, body);
      expect(res.status).toBe(503);
    }
  });

  test('on an IP address, enrolment is refused before the passphrase is checked or the limiter counts', async () => {
    const cookie = await signIn();
    const fromIp = (base: string, passphrase: string) => handle(new Request(`${base}/ui/api/passkeys/register/options`, {
      method: 'POST',
      body: JSON.stringify({ name: NAME, passphrase }),
      headers: { cookie, 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.1' },
    }), peer);
    for (const base of ['http://127.0.0.1:7890', 'http://10.0.0.5', 'http://[::1]:7890']) {
      for (let i = 0; i < 6; i++) {
        // A wrong passphrase would be 401 and a right one 200: both must stop at the address.
        const res = await fromIp(base, i % 2 ? PW : 'nope');
        expect(res.status).toBe(400);
        expect(((await res.json()) as any).code).toBe('INVALID_PARAMS');
      }
    }
    // Eighteen refusals later, the same address still has its full allowance of five (signIn used one).
    for (let i = 0; i < 3; i++) {
      expect((await send(cookie, 'POST', '/ui/api/passkeys/register/options', { name: NAME, passphrase: 'nope' })).status).toBe(401);
    }
    expect((await send(cookie, 'POST', '/ui/api/passkeys/register/options', { name: NAME, passphrase: PW })).status).toBe(200);
  });

  test('a wrong passphrase is refused and counts toward the shared rate limit', async () => {
    const cookie = await signIn();
    for (let i = 0; i < 4; i++) {
      const res = await send(cookie, 'POST', '/ui/api/passkeys/register/options', { name: NAME, passphrase: 'nope' });
      expect(res.status).toBe(401);
      expect(((await res.json()) as any).code).toBe('AUTH_FAILED');
    }
    // signIn used one hit; the fifth passes the limiter and fails on the passphrase, the sixth is limited.
    expect((await send(cookie, 'POST', '/ui/api/passkeys/register/options', { name: NAME, passphrase: 'nope' })).status).toBe(429);
    expect((await send(cookie, 'POST', '/ui/api/passkeys/register/options', { name: NAME, passphrase: PW })).status).toBe(429);
    expect((await loadPasskeys()).passkeys).toHaveLength(0);
  });

  test('the passphrase is checked against the vault, not only the resident string', async () => {
    const cookie = await signIn();
    let n = 0;
    const tryPassphrase = (passphrase: unknown) =>
      send(cookie, 'POST', '/ui/api/passkeys/register/options', { name: NAME, passphrase }, `192.0.2.${20 + n++}`);
    // Strings that are not the passphrase: the vault refuses them.
    for (const passphrase of [PW + ' ', ' ' + PW, PW.toUpperCase(), PW.slice(0, -1), PW + '\n', 'x']) {
      const res = await tryPassphrase(passphrase);
      expect([passphrase, res.status]).toEqual([passphrase, 401]);
      expect(((await res.json()) as any).code).toBe('AUTH_FAILED');
    }
    // Not a passphrase at all: a bad request, before the vault is asked.
    for (const passphrase of ['', 7, null, undefined, [PW], { PW }, true]) {
      const res = await tryPassphrase(passphrase);
      expect([passphrase, res.status]).toEqual([passphrase, 400]);
      expect(((await res.json()) as any).code).toBe('INVALID_PARAMS');
    }
    expect((await loadPasskeys()).passkeys).toHaveLength(0);
  });

  test('a name that is empty, blank, 65 chars or not a string is 400; 64 chars passes', async () => {
    const cookie = await signIn();
    let n = 0;
    const tryName = (name: unknown) =>
      send(cookie, 'POST', '/ui/api/passkeys/register/options', { name, passphrase: PW }, `192.0.2.${100 + n++}`);
    for (const name of ['', '   ', 'x'.repeat(65), 42, null, undefined, ['a']]) {
      const res = await tryName(name);
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).code).toBe('INVALID_PARAMS');
    }
    expect((await tryName('x'.repeat(64))).status).toBe(200);
    expect((await tryName('  padded  ')).status).toBe(200);
  });

  test('a passkey without PRF support is refused at verify; the list stays empty', async () => {
    const cookie = await signIn();
    const auth = new SoftAuthenticator();
    const options = await send(cookie, 'POST', '/ui/api/passkeys/register/options', { name: NAME, passphrase: PW });
    const created = await auth.create(await options.json(), ORIGIN, { prf: false });
    const verify = await send(cookie, 'POST', '/ui/api/passkeys/register/verify', { response: created });
    expect(verify.status).toBe(400);
    expect(JSON.stringify(await verify.json())).toContain("This passkey can't unlock the vault: its password manager does not support the PRF extension.");
    expect((await loadPasskeys()).passkeys).toHaveLength(0);
  });

  test('finish without a PRF output is 400 and saves nothing', async () => {
    const cookie = await signIn();
    const auth = new SoftAuthenticator();
    const options = await send(cookie, 'POST', '/ui/api/passkeys/register/options', { name: NAME, passphrase: PW });
    const created = await auth.create(await options.json(), ORIGIN);
    const verify = await send(cookie, 'POST', '/ui/api/passkeys/register/verify', { response: created });
    const noPrf = await auth.get(((await verify.json()) as any).options, ORIGIN, { prf: false });
    const res = await send(cookie, 'POST', '/ui/api/passkeys/register/finish', { response: noPrf });
    expect(res.status).toBe(400);
    expect((await loadPasskeys()).passkeys).toHaveLength(0);
    expect(existsSync(passkeyStorePath())).toBe(false);
  });

  test('finish from another session is refused and saves nothing', async () => {
    const cookie = await signIn();
    const other = await signIn('192.0.2.30');
    const auth = new SoftAuthenticator();
    const options = await send(cookie, 'POST', '/ui/api/passkeys/register/options', { name: NAME, passphrase: PW });
    const created = await auth.create(await options.json(), ORIGIN);
    const verify = await send(cookie, 'POST', '/ui/api/passkeys/register/verify', { response: created });
    const assertionResponse = await auth.get(((await verify.json()) as any).options, ORIGIN);
    const stolen = await send(other, 'POST', '/ui/api/passkeys/register/finish', { response: assertionResponse });
    expect(stolen.status).toBe(401);
    expect((await loadPasskeys()).passkeys).toHaveLength(0);
    // The challenge is the owner's session's: the other session also cannot start from verify.
    const verifyOther = await send(other, 'POST', '/ui/api/passkeys/register/verify', { response: created });
    expect(verifyOther.status).toBe(401);
  });

  test('register/verify and register/finish need an object `response`', async () => {
    const cookie = await signIn();
    for (const path of ['verify', 'finish']) {
      for (const body of [{}, { response: 'x' }, { response: null }, { response: [1] }]) {
        const res = await send(cookie, 'POST', `/ui/api/passkeys/register/${path}`, body);
        expect(res.status).toBe(400);
        expect(((await res.json()) as any).code).toBe('INVALID_PARAMS');
      }
      expect((await send(cookie, 'POST', `/ui/api/passkeys/register/${path}`, 'not json' as any)).status).toBe(400);
    }
  });

  test('a JSON body that is not an object is 400 on every signed-in passkey route, never a 500', async () => {
    const cookie = await signIn();
    let n = 0;
    const routes: Array<[string, string]> = [
      ['POST', '/ui/api/passkeys/register/options'],
      ['POST', '/ui/api/passkeys/register/verify'],
      ['POST', '/ui/api/passkeys/register/finish'],
      ['PUT', '/ui/api/passkeys/notify'],
    ];
    for (const [method, path] of routes) {
      for (const body of ['null', '42', '"x"', '[]', 'false', 'not json']) {
        const res = await authed(cookie, path, { method, body, ip: `192.0.2.${170 + n++}` });
        expect(res.status).toBe(400);
        expect(((await res.json()) as any).code).toBe('INVALID_PARAMS');
      }
    }
    expect((await loadPasskeys()).passkeys).toHaveLength(0);
  });

  test('delete removes the passkey: it no longer unlocks; unknown id is 404', async () => {
    const cookie = await signIn();
    const auth = new SoftAuthenticator();
    const { passkey } = (await (await enrolOverHttp(cookie, auth)).json()) as any;
    const options = await post('/ui/api/passkeys/unlock/options', {}, '192.0.2.40');
    const stale = await auth.get(await options.json(), ORIGIN);

    expect((await send(cookie, 'DELETE', '/ui/api/passkeys/nope')).status).toBe(404);
    expect((await send(cookie, 'DELETE', `/ui/api/passkeys/${passkey.id}x`)).status).toBe(404);
    expect((await loadPasskeys()).passkeys).toHaveLength(1);

    const del = await send(cookie, 'DELETE', `/ui/api/passkeys/${encodeURIComponent(passkey.id)}`);
    expect(del.status).toBe(204);
    expect((await send(cookie, 'DELETE', `/ui/api/passkeys/${passkey.id}`)).status).toBe(404);
    expect(((await (await send(cookie, 'GET', '/ui/api/passkeys')).json()) as any).passkeys).toEqual([]);

    lockVault();
    clearSessions();
    expect((await unlockWith(stale, '192.0.2.41')).status).toBe(401);
    expect((await post('/ui/api/passkeys/unlock/options', {}, '192.0.2.42')).status).toBe(404);
    expect(isVaultUnlocked()).toBe(false);
  });

  test('a delete racing an unlock leaves the passkey deleted', async () => {
    const cookie = await signIn();
    const auth = new SoftAuthenticator();
    const { passkey } = (await (await enrolOverHttp(cookie, auth)).json()) as any;
    const response = await assertion(auth, '192.0.2.50');
    const [del] = await Promise.all([
      send(cookie, 'DELETE', `/ui/api/passkeys/${passkey.id}`),
      unlockWith(response, '192.0.2.50'),
    ]);
    expect(del.status).toBe(204);
    expect((await loadPasskeys()).passkeys).toEqual([]);
  });

  describe('restart notification target', () => {
    let pager: StubPager;
    let hits: StubPager['hits'];

    beforeEach(async () => {
      pager = startStubPager();
      hits = pager.hits;
      const { saveProfile } = await import('../../src/config/profile-store');
      process.env.AGENTIO_PASSPHRASE = PW;
      await saveProfile('pagerio', 'phone', { url: `http://127.0.0.1:${pager.port}/p/${TOKEN}` });
      await saveProfile('notes', 'macmini', { baseUrl: 'https://mac.example.ts.net', apiKey: 'k' });
      delete process.env.AGENTIO_PASSPHRASE;
      lockVault();
    });

    afterEach(() => pager.stop());

    test('set to a pagerio profile, list shows { profile } only, null clears', async () => {
      const cookie = await signIn();
      expect((await send(cookie, 'PUT', '/ui/api/passkeys/notify', { profile: 'phone' })).status).toBe(204);
      const listed = await send(cookie, 'GET', '/ui/api/passkeys');
      const text = await listed.text();
      expect(JSON.parse(text).notify).toEqual({ profile: 'phone' });
      expect(text).not.toContain(TOKEN);
      const stored = (await loadPasskeys()).notify;
      expect(stored).toEqual({ profile: 'phone', url: `http://127.0.0.1:${pager.port}/p/${TOKEN}`, hubUrl: ORIGIN });

      expect((await send(cookie, 'PUT', '/ui/api/passkeys/notify', { profile: null })).status).toBe(204);
      expect(((await (await send(cookie, 'GET', '/ui/api/passkeys')).json()) as any).notify).toBeNull();
    });

    test('a missing profile, another service\'s profile, or a bad body is refused and changes nothing', async () => {
      const cookie = await signIn();
      expect((await send(cookie, 'PUT', '/ui/api/passkeys/notify', { profile: 'phone' })).status).toBe(204);
      for (const profile of ['ghost', 'macmini', '']) {
        const res = await send(cookie, 'PUT', '/ui/api/passkeys/notify', { profile });
        expect(res.status).toBe(404);
        expect(((await res.json()) as any).code).toBe('NOT_FOUND');
      }
      for (const body of [{}, { profile: 3 }, { profile: ['phone'] }]) {
        expect((await send(cookie, 'PUT', '/ui/api/passkeys/notify', body)).status).toBe(400);
      }
      expect((await loadPasskeys()).notify?.profile).toBe('phone');
    });

    test('test sends exactly one page with the title, message and link', async () => {
      const cookie = await signIn();
      await send(cookie, 'PUT', '/ui/api/passkeys/notify', { profile: 'phone' });
      const res = await send(cookie, 'POST', '/ui/api/passkeys/notify/test', {});
      expect(res.status).toBe(204);
      expect(hits).toHaveLength(1);
      expect(hits[0].path).toBe(`/p/${TOKEN}`);
      expect(hits[0].body).toMatchObject({
        title: 'agentio test',
        message: 'Pages like this arrive when the hub restarts locked.',
        url: `${ORIGIN}/ui`,
      });
    });

    test('test with none set is 404 and sends nothing; a pager failure does not leak the URL', async () => {
      const cookie = await signIn();
      expect((await send(cookie, 'POST', '/ui/api/passkeys/notify/test', {})).status).toBe(404);
      expect(hits).toHaveLength(0);
      await send(cookie, 'PUT', '/ui/api/passkeys/notify', { profile: 'phone' });
      pager.status = 404;
      const res = await send(cookie, 'POST', '/ui/api/passkeys/notify/test', {});
      expect(res.ok).toBe(false);
      expect(await res.text()).not.toContain(TOKEN);
    });
  });
});
