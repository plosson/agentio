import { writeFileSync } from 'fs';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { withTempVault } from '../helpers/vault';
import { SoftAuthenticator } from '../helpers/authenticator';
import { createRequestHandler, type PeerSource } from '../../src/daemon/api';
import { clearSessions } from '../../src/daemon/session';
import { unlockLimiter } from '../../src/daemon/routes-ui';
import {
  relyingPartyOf, registrationOptions, verifyRegistration, finishRegistration, resetCeremonies,
} from '../../src/daemon/passkeys';
import { loadPasskeys, passkeyStorePath } from '../../src/vault/passkey-store';
import { loadVault, lockVault, saveVault, isVaultUnlocked } from '../../src/vault/vault';
import { clearPassphraseCache } from '../../src/vault/passphrase';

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
  const getOpts = await verifyRegistration(rp, 's1', created);
  return finishRegistration(rp, 's1', await auth.get(getOpts, rp.origin), passphrase);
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

    // Each ceremony costs two hits on the shared limiter, so the steps use separate addresses.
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
    expect((await post('/ui/api/passkeys/unlock/options', {})).status).toBe(429);
    // Another address is unaffected.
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
