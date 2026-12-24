import { required } from '../../src/utils/required';
import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import { withTempVault } from '../helpers/vault';
import { SoftAuthenticator, type WireResults, type WireExtensions } from '../helpers/authenticator';
import {
  relyingPartyOf, registrationOptions, verifyRegistration, finishRegistration,
  authenticationOptions, verifyAuthentication, resetCeremonies, setClock, rewrap, MAX_CHALLENGES, isIpHost,
  ceremonyCounts, mintHandoff, redeemHandoff,
} from '../../src/daemon/passkeys';
import { pkce } from '../helpers/pkce';
import { CliError } from '../../src/utils/errors';
import { IP_HOSTS, NAMED_HOSTS } from '../helpers/ip-hosts';
import { loadPasskeys, unwrapPassphrase, updatePasskeys } from '../../src/vault/passkey-store';

withTempVault('agentio-passkeys-', () => ({ passphrase: 'pw-for-passkeys' }));

const rp = relyingPartyOf(new Request('http://hub/'));
const PW = 'pw-for-passkeys';

beforeEach(() => resetCeremonies());
afterEach(() => { setClock(null); resetCeremonies(); });

const verify = (session: string, created: unknown) => verifyRegistration(rp, session, created, PW);

/** verifyRegistration for a create response without a PRF output: the get options of the second prompt. */
async function secondPrompt(session: string, created: unknown) {
  const step = await verify(session, created);
  if (!('options' in step)) throw new Error('expected the second prompt');
  return step.options;
}

/** Two prompts: create without a PRF output, then get. */
async function enrol(auth: SoftAuthenticator, session = 's1') {
  const opts = await registrationOptions(rp, session, 'Laptop');
  const created = await auth.create(opts, rp.origin);
  const getOpts = await secondPrompt(session, created);
  const got = await auth.get(getOpts, rp.origin);
  return finishRegistration(rp, session, got, PW);
}

const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e) => e.code ?? String(e));

describe('relyingPartyOf', () => {
  test('host name gives origin and rpId without port', () => {
    expect(relyingPartyOf(new Request('http://hub.example:7890/'))).toEqual({ origin: 'http://hub.example:7890', rpId: 'hub.example' });
  });
  test('localhost is allowed', () => {
    expect(relyingPartyOf(new Request('http://localhost:7890/')).rpId).toBe('localhost');
  });
  test('IP literals are refused', () => {
    const cases = ['http://127.0.0.1:7890/', 'http://10.0.0.5/', 'http://[::1]:7890/', ...IP_HOSTS.map((host) =>
      `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}/`)];
    for (const url of cases) {
      let err: unknown;
      try { relyingPartyOf(new Request(url)); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).code).toBe('INVALID_PARAMS');
    }
    expect(() => relyingPartyOf(new Request('http://127.0.0.1:7890/'))).toThrow(/IP/);
  });

  test('host names are kept as the RP ID', () => {
    for (const host of NAMED_HOSTS) expect(relyingPartyOf(new Request(`http://${host}:7890/`)).rpId).toBe(host);
  });
});

describe('isIpHost', () => {
  test('IP literals, IPv6 with or without brackets, are IP hosts', () => {
    for (const host of IP_HOSTS) expect([host, isIpHost(host)]).toEqual([host, true]);
  });
  test('host names, including ones that contain an address, are not', () => {
    for (const host of NAMED_HOSTS) expect([host, isIpHost(host)]).toEqual([host, false]);
  });
});

describe('enrol and authenticate', () => {
  test('full ceremony saves one passkey that unwraps to the passphrase', async () => {
    const auth = new SoftAuthenticator();
    const pk = await enrol(auth);
    const file = await loadPasskeys();
    expect(file.passkeys).toHaveLength(1);
    expect(file.passkeys[0].id).toBe(auth.id);
    const salt = Buffer.from(pk.prfSalt, 'base64url');
    expect(unwrapPassphrase(pk.wrapped, auth.prfOutput(salt), salt)).toBe(PW);

    const before = file.passkeys[0].counter;
    const opts = await authenticationOptions(rp);
    const result = await verifyAuthentication(rp, await auth.get(opts, rp.origin));
    expect(result.passkey.id).toBe(auth.id);
    expect(Buffer.from(result.prfOutput).equals(auth.prfOutput(salt))).toBe(true);
    const after = (await loadPasskeys()).passkeys[0];
    expect(after.counter).toBeGreaterThan(before);
    expect(after.lastUsedAt).not.toBeNull();
  });

  test('rewrap replaces the wrapped passphrase', async () => {
    const auth = new SoftAuthenticator();
    const pk = await enrol(auth);
    const salt = Buffer.from(pk.prfSalt, 'base64url');
    await rewrap(auth.id, 'new-pass', auth.prfOutput(salt));
    const saved = (await loadPasskeys()).passkeys[0];
    expect(unwrapPassphrase(saved.wrapped, auth.prfOutput(salt), salt)).toBe('new-pass');
  });

  test('counter 0 with stored 0 is accepted', async () => {
    const auth = new SoftAuthenticator({ zeroCounter: true });
    await enrol(auth);
    const opts = await authenticationOptions(rp);
    expect((await verifyAuthentication(rp, await auth.get(opts, rp.origin))).passkey.counter).toBe(0);
  });

  test('counter equal to the stored non-zero counter is refused', async () => {
    const auth = new SoftAuthenticator();
    await enrol(auth);
    const stored = (await loadPasskeys()).passkeys[0].counter;
    expect(stored).toBeGreaterThan(0);
    const opts = await authenticationOptions(rp);
    expect(await code(verifyAuthentication(rp, await auth.get(opts, rp.origin, { counter: stored })))).toBe('AUTH_FAILED');
    expect((await loadPasskeys()).passkeys[0].counter).toBe(stored);
  });

  test('replayed authentication response fails', async () => {
    const auth = new SoftAuthenticator();
    await enrol(auth);
    const res = await auth.get(await authenticationOptions(rp), rp.origin);
    await verifyAuthentication(rp, res);
    expect(await code(verifyAuthentication(rp, res))).toBe('AUTH_FAILED');
  });

  test('a failed attempt still burns the challenge', async () => {
    const auth = new SoftAuthenticator();
    await enrol(auth);
    const opts = await authenticationOptions(rp);
    expect(await code(verifyAuthentication(rp, await auth.get(opts, rp.origin, { uv: false })))).toBe('AUTH_FAILED');
    expect(await code(verifyAuthentication(rp, await auth.get(opts, rp.origin)))).toBe('AUTH_FAILED');
  });

  test('wrong origin, wrong rpId and missing UV are refused', async () => {
    const auth = new SoftAuthenticator();
    await enrol(auth);
    for (const breaks of [{ origin: 'http://evil' }, { rpId: 'evil' }, { uv: false }]) {
      const opts = await authenticationOptions(rp);
      expect(await code(verifyAuthentication(rp, await auth.get(opts, rp.origin, breaks)))).toBe('AUTH_FAILED');
    }
  });

  test('no PRF output at unlock is refused and the counter is untouched', async () => {
    const auth = new SoftAuthenticator();
    await enrol(auth);
    const stored = (await loadPasskeys()).passkeys[0].counter;
    const opts = await authenticationOptions(rp);
    expect(await code(verifyAuthentication(rp, await auth.get(opts, rp.origin, { prf: false })))).toBe('INVALID_PARAMS');
    expect((await loadPasskeys()).passkeys[0].counter).toBe(stored);
  });

  test('a response for an id not in the store is AUTH_FAILED', async () => {
    await enrol(new SoftAuthenticator());
    const stranger = new SoftAuthenticator();
    const opts = await authenticationOptions(rp);
    expect(await code(verifyAuthentication(rp, await stranger.get(opts, rp.origin)))).toBe('AUTH_FAILED');
  });

  test('a signature from another key under a known id is refused', async () => {
    const auth = new SoftAuthenticator();
    await enrol(auth);
    const forger = new SoftAuthenticator();
    (forger as { id: string }).id = auth.id;
    const opts = await authenticationOptions(rp);
    expect(await code(verifyAuthentication(rp, await forger.get(opts, rp.origin)))).toBe('AUTH_FAILED');
  });

  test('garbage responses are AUTH_FAILED, not crashes', async () => {
    await enrol(new SoftAuthenticator());
    for (const bad of [null, {}, { id: 'x', response: { clientDataJSON: '!!' } }, 'str']) {
      expect(await code(verifyAuthentication(rp, bad))).toBe('AUTH_FAILED');
    }
  });

  test('authentication challenge expires after 2 minutes', async () => {
    const auth = new SoftAuthenticator();
    await enrol(auth);
    let t = 1_000_000;
    setClock(() => t);
    const opts = await authenticationOptions(rp);
    const res = await auth.get(opts, rp.origin);
    t += 2 * 60_000 + 1;
    expect(await code(verifyAuthentication(rp, res))).toBe('AUTH_FAILED');
  });

  test('authenticationOptions with no passkeys is NOT_FOUND', async () => {
    expect(await code(authenticationOptions(rp))).toBe('NOT_FOUND');
  });
});

describe('registration adversarial', () => {
  test('challenge used from another session is refused', async () => {
    const auth = new SoftAuthenticator();
    const opts = await registrationOptions(rp, 'a', 'Laptop');
    const created = await auth.create(opts, rp.origin);
    expect(await code(verify('b', created))).toBe('AUTH_FAILED');
  });

  test('registration challenge is single use', async () => {
    const auth = new SoftAuthenticator();
    const opts = await registrationOptions(rp, 'a', 'Laptop');
    const created = await auth.create(opts, rp.origin);
    await verify('a', created);
    expect(await code(verify('a', created))).toBe('AUTH_FAILED');
  });

  test('registration challenge expires after 5 minutes', async () => {
    let t = 1_000_000;
    setClock(() => t);
    const auth = new SoftAuthenticator();
    const opts = await registrationOptions(rp, 'a', 'Laptop');
    const created = await auth.create(opts, rp.origin);
    t += 5 * 60_000 + 1;
    expect(await code(verify('a', created))).toBe('AUTH_FAILED');
  });

  test('pending registration expires', async () => {
    const auth = new SoftAuthenticator();
    let t = 1_000_000;
    setClock(() => t);
    const opts = await registrationOptions(rp, 'a', 'Laptop');
    const getOpts = await secondPrompt('a', await auth.create(opts, rp.origin));
    const got = await auth.get(getOpts, rp.origin);
    t += 5 * 60_000 + 1;
    expect(await code(finishRegistration(rp, 'a', got, PW))).toBe('AUTH_FAILED');
    expect((await loadPasskeys()).passkeys).toHaveLength(0);
  });

  test('wrong origin, wrong rpId and UV false at create are refused', async () => {
    for (const breaks of [{ origin: 'http://evil' }, { rpId: 'evil' }, { uv: false }]) {
      const auth = new SoftAuthenticator();
      const opts = await registrationOptions(rp, 'a', 'Laptop');
      expect(await code(verify('a', await auth.create(opts, rp.origin, breaks)))).toBe('AUTH_FAILED');
    }
  });

  test('prf.enabled false at create is refused and nothing is held', async () => {
    const auth = new SoftAuthenticator();
    const opts = await registrationOptions(rp, 'a', 'Laptop');
    expect(await code(verify('a', await auth.create(opts, rp.origin, { prf: false })))).toBe('INVALID_PARAMS');
    const got = await auth.get(await authenticationOptions(rp).catch(() => ({ challenge: 'x', rpId: 'hub' })), rp.origin);
    expect(await code(finishRegistration(rp, 'a', got, PW))).toBe('AUTH_FAILED');
    expect((await loadPasskeys()).passkeys).toHaveLength(0);
  });

  test('no PRF output at finish saves nothing', async () => {
    const auth = new SoftAuthenticator();
    const opts = await registrationOptions(rp, 'a', 'Laptop');
    const getOpts = await secondPrompt('a', await auth.create(opts, rp.origin));
    const got = await auth.get(getOpts, rp.origin, { prf: false });
    try { await finishRegistration(rp, 'a', got, PW); throw new Error('no throw'); } catch (e) {
      if (!(e instanceof CliError)) throw e;
      expect(e.code).toBe('INVALID_PARAMS');
      expect(e.message).toContain('PRF');
    }
    expect((await loadPasskeys()).passkeys).toHaveLength(0);
  });

  test('a PRF output of the wrong length at finish saves nothing', async () => {
    const auth = new SoftAuthenticator();
    const opts = await registrationOptions(rp, 'a', 'Laptop');
    const getOpts = await secondPrompt('a', await auth.create(opts, rp.origin));
    const got = await auth.get(getOpts, rp.origin);
    (got.clientExtensionResults as unknown as WireResults).prf.results.first = Buffer.alloc(16).toString('base64url');
    expect(await code(finishRegistration(rp, 'a', got, PW))).toBe('INVALID_PARAMS');
    expect((await loadPasskeys()).passkeys).toHaveLength(0);
  });

  test('finish under another origin or RP ID than verify is refused, burns the pending entry and saves nothing', async () => {
    const others = [
      relyingPartyOf(new Request('http://other.example/')), // another host: origin and RP ID differ
      relyingPartyOf(new Request('http://hub:8080/')), // same RP ID, another origin
    ];
    for (const [i, other] of others.entries()) {
      const session = `rp-${i}`;
      const auth = new SoftAuthenticator();
      const opts = await registrationOptions(rp, session, 'Laptop');
      const getOpts = await secondPrompt(session, await auth.create(opts, rp.origin));
      // An assertion that is valid for `other` on its own terms.
      const got = await auth.get({ ...getOpts, rpId: other.rpId }, other.origin);
      expect(await code(finishRegistration(other, session, got, PW))).toBe('AUTH_FAILED');
      // The pending registration is gone: the right origin cannot finish it afterwards either.
      expect(await code(finishRegistration(rp, session, await auth.get(getOpts, rp.origin), PW))).toBe('AUTH_FAILED');
    }
    expect((await loadPasskeys()).passkeys).toHaveLength(0);
  });

  test('finish without verifyRegistration is refused', async () => {
    const auth = new SoftAuthenticator();
    const got = await auth.get({ challenge: 'abc', rpId: 'hub' } as unknown as Parameters<SoftAuthenticator['get']>[0], rp.origin);
    expect(await code(finishRegistration(rp, 'nope', got, PW))).toBe('AUTH_FAILED');
  });

  test('a second passkey excludes the first and keeps the user handle', async () => {
    await enrol(new SoftAuthenticator(), 'a');
    const handle = (await loadPasskeys()).userHandle;
    const opts = await registrationOptions(rp, 'b', 'Phone');
    expect(opts.excludeCredentials).toHaveLength(1);
    expect(Buffer.from(opts.user.id, 'base64url').toString('base64url')).toBe(handle);
  });
});

describe('one prompt: PRF output at creation', () => {
  const saltOf = (opts: { extensions?: unknown }): string =>
    required((opts.extensions as unknown as WireExtensions)?.prf?.eval?.first);

  /** Creation options, then a create response from an authenticator that returns PRF at creation. */
  async function created(auth = new SoftAuthenticator({ prfAtCreate: true }), session = 'a') {
    const opts = await registrationOptions(rp, session, 'Laptop');
    return { auth, opts, res: await auth.create(opts, rp.origin) };
  }

  test('creation options ask for the PRF output over a fresh 32-byte salt', async () => {
    const a = saltOf(await registrationOptions(rp, 'a', 'L'));
    const b = saltOf(await registrationOptions(rp, 'b', 'L'));
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(a, 'base64url')).toHaveLength(32);
    expect(a).not.toBe(b);
  });

  test('saves at verify; the blob unwraps with the PRF over the stored salt, and that salt unlocks later', async () => {
    const { auth, opts, res } = await created();
    expect((res.clientExtensionResults as unknown as WireResults).prf.results.first).toBeDefined();
    const step = await verify('a', res);
    if (!('passkey' in step)) throw new Error('expected one prompt');
    const file = await loadPasskeys();
    expect(file.passkeys).toHaveLength(1);
    const stored = file.passkeys[0];
    expect(stored).toEqual(step.passkey);
    expect(stored.id).toBe(auth.id);
    expect(stored.name).toBe('Laptop');
    expect(stored.prfSalt).toBe(saltOf(opts));
    const salt = Buffer.from(stored.prfSalt, 'base64url');
    expect(unwrapPassphrase(stored.wrapped, auth.prfOutput(salt), salt)).toBe(PW);
    expect(file.userHandle).toBe(Buffer.from(opts.user.id, 'base64url').toString('base64url'));

    // The get ceremony at unlock evaluates the same salt and yields the same key.
    const result = await verifyAuthentication(rp, await auth.get(await authenticationOptions(rp), rp.origin));
    expect(unwrapPassphrase(result.passkey.wrapped, result.prfOutput, salt)).toBe(PW);
    expect(result.passkey.counter).toBeGreaterThan(stored.counter);
  });

  test('a one-prompt save leaves nothing pending and spends the registration challenge', async () => {
    const { res } = await created();
    expect(ceremonyCounts()).toEqual({ registrations: 1, pending: 0, authentications: 0, handoffs: 0 });
    expect('passkey' in await verify('a', res)).toBe(true);
    expect(ceremonyCounts()).toEqual({ registrations: 0, pending: 0, authentications: 0, handoffs: 0 });
  });

  test('the fallback, by contrast, holds exactly one pending entry until finish', async () => {
    const auth = new SoftAuthenticator();
    const opts = await registrationOptions(rp, 'a', 'Laptop');
    const getOpts = await secondPrompt('a', await auth.create(opts, rp.origin));
    expect(ceremonyCounts()).toEqual({ registrations: 0, pending: 1, authentications: 0, handoffs: 0 });
    await finishRegistration(rp, 'a', await auth.get(getOpts, rp.origin), PW);
    expect(ceremonyCounts()).toEqual({ registrations: 0, pending: 0, authentications: 0, handoffs: 0 });
  });

  test('finish after a one-prompt save is refused', async () => {
    const { auth, res } = await created();
    await verify('a', res);
    const got = await auth.get({ challenge: Buffer.from('x').toString('base64url'), rpId: rp.rpId, extensions: { prf: { eval: { first: (await loadPasskeys()).passkeys[0].prfSalt } } } } as unknown as Parameters<SoftAuthenticator['get']>[0], rp.origin);
    expect(await code(finishRegistration(rp, 'a', got, PW))).toBe('AUTH_FAILED');
    expect((await loadPasskeys()).passkeys).toHaveLength(1);
  });

  test('the create response is single use and bound to its session', async () => {
    const { res } = await created();
    expect(await code(verify('b', res))).toBe('AUTH_FAILED');
    expect((await loadPasskeys()).passkeys).toHaveLength(0);
    const again = await created(undefined, 'c');
    expect(await code(verify('c', again.res))).toBe('ok');
    expect(await code(verify('c', again.res))).toBe('AUTH_FAILED');
    expect((await loadPasskeys()).passkeys).toHaveLength(1);
  });

  test('an expired registration challenge saves nothing, even with a good PRF output', async () => {
    let t = 1_000_000;
    setClock(() => t);
    const { res } = await created();
    t += 5 * 60_000 + 1;
    expect(await code(verify('a', res))).toBe('AUTH_FAILED');
    expect((await loadPasskeys()).passkeys).toHaveLength(0);
  });

  test('wrong origin, wrong rpId and UV false are refused before anything is saved', async () => {
    for (const breaks of [{ origin: 'http://evil' }, { rpId: 'evil' }, { uv: false }]) {
      const auth = new SoftAuthenticator({ prfAtCreate: true });
      const opts = await registrationOptions(rp, 'a', 'Laptop');
      expect(await code(verify('a', await auth.create(opts, rp.origin, breaks)))).toBe('AUTH_FAILED');
    }
    expect((await loadPasskeys()).passkeys).toHaveLength(0);
  });

  test('a PRF result that is not 32 bytes of unpadded base64url is refused; nothing is saved or held', async () => {
    const std = (bytes: Buffer) => bytes.toString('base64').replace(/=+$/, '');
    const bad: unknown[] = [
      Buffer.alloc(16, 1).toString('base64url'),
      Buffer.alloc(31, 1).toString('base64url'),
      Buffer.alloc(33, 1).toString('base64url'),
      Buffer.alloc(64, 1).toString('base64url'),
      std(Buffer.alloc(32, 0xff)), // '/' from the standard alphabet
      std(Buffer.alloc(32, 0xfb)), // '+'
      Buffer.alloc(32, 1).toString('base64'), // padded
      ` ${Buffer.alloc(32, 1).toString('base64url')}`,
      `${Buffer.alloc(32, 1).toString('base64url').slice(0, 42)}!`,
      '',
      null,
      42,
      { first: 'x' },
      [Buffer.alloc(32, 1).toString('base64url')],
    ];
    for (const [i, first] of bad.entries()) {
      const session = `bad-${i}`;
      const { res } = await created(undefined, session);
      (res.clientExtensionResults as unknown as WireResults).prf.results.first = first;
      const err = await verify(session, res).then(() => null, (e: unknown) => e);
      if (!(err instanceof CliError)) throw err;
      expect([first, err?.code]).toEqual([first, 'INVALID_PARAMS']);
      expect(err.message).toContain('PRF');
      // Nothing held for a second prompt, and the challenge is spent.
      expect(ceremonyCounts()).toMatchObject({ registrations: 0, pending: 0 });
      expect(await code(verify(session, res))).toBe('AUTH_FAILED');
    }
    expect((await loadPasskeys()).passkeys).toHaveLength(0);
  });

  test('results that are not a plain object (null, an array, a string, a number) are refused, not taken for "no output"', async () => {
    const valid = Buffer.alloc(32, 1).toString('base64url');
    for (const [i, results] of [null, [], [valid], 'x', 7, true].entries()) {
      const { res } = await created(undefined, `r-${i}`);
      (res.clientExtensionResults as { prf: { results: unknown } }).prf.results = results;
      expect([results, await code(verify(`r-${i}`, res))]).toEqual([results, 'INVALID_PARAMS']);
      expect(ceremonyCounts()).toMatchObject({ registrations: 0, pending: 0 });
    }
    expect((await loadPasskeys()).passkeys).toHaveLength(0);
  });

  test('prf.enabled false is refused even when a valid output is attached', async () => {
    const { res } = await created();
    (res.clientExtensionResults as unknown as WireResults).prf.enabled = false;
    expect(await code(verify('a', res))).toBe('INVALID_PARAMS');
    expect((await loadPasskeys()).passkeys).toHaveLength(0);
  });

  test('no output at creation: the second prompt evaluates the same salt and saves', async () => {
    const auth = new SoftAuthenticator();
    const opts = await registrationOptions(rp, 'a', 'Laptop');
    const res = await auth.create(opts, rp.origin);
    expect(res.clientExtensionResults.prf).toEqual({ enabled: true });
    const step = await verify('a', res);
    expect(Object.keys(step)).toEqual(['options']);
    if (!('options' in step)) throw new Error('expected the second prompt');
    expect(saltOf(step.options)).toBe(saltOf(opts));
    expect((await loadPasskeys()).passkeys).toHaveLength(0);
    const pk = await finishRegistration(rp, 'a', await auth.get(step.options, rp.origin), PW);
    expect(pk.prfSalt).toBe(saltOf(opts));
    const salt = Buffer.from(pk.prfSalt, 'base64url');
    expect(unwrapPassphrase(pk.wrapped, auth.prfOutput(salt), salt)).toBe(PW);
  });

  test('an empty results object or no prf entry at all falls back to the second prompt', async () => {
    for (const [i, ext] of [{ prf: { enabled: true, results: {} } }, { prf: { enabled: true } }, {}].entries()) {
      const { res } = await created(undefined, `f-${i}`);
      res.clientExtensionResults = ext as typeof res.clientExtensionResults;
      expect(Object.keys(await verify(`f-${i}`, res))).toEqual(['options']);
      expect(ceremonyCounts()).toMatchObject({ registrations: 0, pending: i + 1 });
    }
    expect((await loadPasskeys()).passkeys).toHaveLength(0);
  });

  test('a second passkey in one prompt keeps the first one and the user handle', async () => {
    await enrol(new SoftAuthenticator(), 'first');
    const handle = (await loadPasskeys()).userHandle;
    const { res } = await created(undefined, 'second');
    await verify('second', res);
    const file = await loadPasskeys();
    expect(file.passkeys).toHaveLength(2);
    expect(file.userHandle).toBe(handle);
  });
});

describe('bounded challenge maps', () => {
  test('expired entries are swept on the next insert', async () => {
    const auth = new SoftAuthenticator();
    await enrol(auth);
    let t = 1_000_000;
    setClock(() => t);
    const old = await authenticationOptions(rp);
    const oldRes = await auth.get(old, rp.origin);
    t += 2 * 60_000 + 1;
    await authenticationOptions(rp);
    // the swept entry is gone: failing as unknown, and the clock moving back cannot revive it
    t -= 2 * 60_000;
    expect(await code(verifyAuthentication(rp, oldRes))).toBe('AUTH_FAILED');
  });

  test('inserting past the cap evicts the oldest; the newest still verify', async () => {
    const auth = new SoftAuthenticator();
    await enrol(auth);
    const first = await authenticationOptions(rp);
    const firstRes = await auth.get(first, rp.origin);
    let last = first;
    for (let i = 0; i < MAX_CHALLENGES + 4; i++) last = await authenticationOptions(rp);
    const lastRes = await auth.get(last, rp.origin);
    expect(await code(verifyAuthentication(rp, firstRes))).toBe('AUTH_FAILED');
    expect(await code(verifyAuthentication(rp, lastRes))).toBe('ok');
  });

  test('registration sessions are capped too', async () => {
    const auth = new SoftAuthenticator();
    const opts0 = await registrationOptions(rp, 's0', 'x');
    const created0 = await auth.create(opts0, rp.origin);
    for (let i = 1; i <= MAX_CHALLENGES + 2; i++) await registrationOptions(rp, `s${i}`, 'x');
    expect(await code(verify('s0', created0))).toBe('AUTH_FAILED');
  });
});

describe('user identity and quiet errors', () => {
  test('creation options carry a fixed user name and display name', async () => {
    const opts = await registrationOptions(rp, 'a', 'My Laptop');
    expect(opts.user.name).toBe('owner');
    expect(opts.user.displayName).toBe('agentio owner');
    expect(JSON.stringify(opts.user)).not.toContain('Laptop');
  });

  test('a wrong-origin failure does not echo origins or challenges', async () => {
    const auth = new SoftAuthenticator();
    const opts = await registrationOptions(rp, 'a', 'L');
    try {
      await verify('a', await auth.create(opts, rp.origin, { origin: 'http://evil.example' }));
      throw new Error('no throw');
    } catch (e) {
      if (!(e instanceof CliError)) throw e;
      expect(e.code).toBe('AUTH_FAILED');
      expect(e.message).not.toContain('evil');
      expect(e.message).not.toContain('hub');
      expect(e.message).not.toContain(opts.challenge);
    }
    await enrol(auth, 'b');
    const a = await authenticationOptions(rp);
    try {
      await verifyAuthentication(rp, await auth.get(a, rp.origin, { origin: 'http://evil.example' }));
      throw new Error('no throw');
    } catch (e) {
      if (!(e instanceof CliError)) throw e;
      expect(e.message).not.toContain('evil');
      expect(e.message).not.toContain(a.challenge);
    }
  });
});

describe('serialised store writes', () => {
  test('an enrolment finish and an unlock counter update both land', async () => {
    const a = new SoftAuthenticator();
    await enrol(a, 'a');
    const b = new SoftAuthenticator();
    const opts = await registrationOptions(rp, 'b', 'Phone');
    const getOpts = await secondPrompt('b', await b.create(opts, rp.origin));
    const gotB = await b.get(getOpts, rp.origin);
    const authRes = await a.get(await authenticationOptions(rp), rp.origin);
    await Promise.all([finishRegistration(rp, 'b', gotB, PW), verifyAuthentication(rp, authRes)]);
    const file = await loadPasskeys();
    expect(file.passkeys).toHaveLength(2);
    expect(required(file.passkeys.find((p) => p.id === a.id)).lastUsedAt).not.toBeNull();
  });

  test('concurrent updatePasskeys mutations all land, a throwing one saves nothing', async () => {
    await updatePasskeys((f) => { f.userHandle = 'start'; });
    await Promise.all([
      ...Array.from({ length: 10 }, (_, i) => updatePasskeys((f) => { f.userHandle += `|m${i}`; })),
      updatePasskeys((f) => { f.userHandle += '|boom'; throw new Error('boom'); }).catch(() => {}),
    ]);
    const parts = (await loadPasskeys()).userHandle.split('|');
    expect(parts[0]).toBe('start');
    expect(parts.slice(1).sort()).toEqual(Array.from({ length: 10 }, (_, i) => `m${i}`).sort());
  });
});

describe('handoff codes', () => {
  /** The thrown error, or null when it did not throw. */
  const thrown = (fn: () => unknown): CliError | null => {
    try { fn(); } catch (e) { if (e instanceof CliError) return e; throw e; }
    return null;
  };
  const NOT_VALID = 'This sign-in code is not valid';

  test('a code is 32 random bytes of unpadded base64url, a new one each time, held once each', () => {
    const { challenge } = pkce();
    const a = mintHandoff(challenge);
    const b = mintHandoff(challenge);
    for (const c of [a, b]) {
      expect(c).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(c, 'base64url')).toHaveLength(32);
    }
    expect(a).not.toBe(b);
    expect(a).not.toBe(challenge);
    expect(ceremonyCounts()).toEqual({ registrations: 0, pending: 0, authentications: 0, handoffs: 2 });
  });

  test('the right verifier redeems once; the code is then gone', () => {
    const { verifier, challenge } = pkce();
    const c = mintHandoff(challenge);
    expect(thrown(() => redeemHandoff(c, verifier))).toBeNull();
    expect(ceremonyCounts().handoffs).toBe(0);
    const again = thrown(() => redeemHandoff(c, verifier));
    expect([again?.code, again?.message]).toEqual(['AUTH_FAILED', NOT_VALID]);
  });

  test('a wrong verifier fails and spends the code: the right one cannot follow', () => {
    const { verifier, challenge } = pkce();
    const other = pkce();
    const wrong = [other.verifier, challenge, `${verifier}x`, verifier.slice(0, -1), verifier.toUpperCase(), '', ` ${verifier}`];
    for (const bad of wrong) {
      const c = mintHandoff(challenge);
      const err = thrown(() => redeemHandoff(c, bad));
      expect([bad, err?.code, err?.message]).toEqual([bad, 'AUTH_FAILED', NOT_VALID]);
      const after = thrown(() => redeemHandoff(c, verifier));
      expect([bad, after?.code]).toEqual([bad, 'AUTH_FAILED']);
    }
    expect(ceremonyCounts().handoffs).toBe(0);
  });

  test('a code is bound to its own challenge, not to any challenge the hub holds', () => {
    const one = pkce();
    const two = pkce();
    const c1 = mintHandoff(one.challenge);
    const c2 = mintHandoff(two.challenge);
    expect(thrown(() => redeemHandoff(c1, two.verifier))?.code).toBe('AUTH_FAILED');
    expect(thrown(() => redeemHandoff(c2, two.verifier))).toBeNull();
  });

  test('a code lasts 60 seconds', () => {
    let t = 1_000_000;
    setClock(() => t);
    const { verifier, challenge } = pkce();
    const early = mintHandoff(challenge);
    t += 60_000 - 1;
    expect(thrown(() => redeemHandoff(early, verifier))).toBeNull();
    const late = mintHandoff(challenge);
    t += 60_000;
    const err = thrown(() => redeemHandoff(late, verifier));
    expect([err?.code, err?.message]).toEqual(['AUTH_FAILED', NOT_VALID]);
    // An expired code is gone, even if the clock moves back.
    t -= 60_000;
    expect(thrown(() => redeemHandoff(late, verifier))?.code).toBe('AUTH_FAILED');
  });

  test('unknown codes fail like any other', () => {
    const { verifier } = pkce();
    for (const c of ['', 'x', Buffer.alloc(32, 1).toString('base64url'), '__proto__', 'constructor']) {
      const err = thrown(() => redeemHandoff(c, verifier));
      expect([c, err?.code, err?.message]).toEqual([c, 'AUTH_FAILED', NOT_VALID]);
    }
  });

  test('a code that is not a string is INVALID_PARAMS and spends nothing', () => {
    const { verifier, challenge } = pkce();
    const c = mintHandoff(challenge);
    for (const bad of [undefined, null, 42, true, [c], { c }]) {
      expect([bad, thrown(() => redeemHandoff(bad, verifier))?.code]).toEqual([bad, 'INVALID_PARAMS']);
    }
    expect(thrown(() => redeemHandoff(c, verifier))).toBeNull();
  });

  test('a verifier that is not a string is INVALID_PARAMS and still spends the code', () => {
    const { verifier, challenge } = pkce();
    for (const bad of [undefined, null, 42, true, [verifier], { verifier }]) {
      const c = mintHandoff(challenge);
      expect([bad, thrown(() => redeemHandoff(c, bad))?.code]).toEqual([bad, 'INVALID_PARAMS']);
      const after = thrown(() => redeemHandoff(c, verifier));
      expect([bad, after?.code, after?.message]).toEqual([bad, 'AUTH_FAILED', NOT_VALID]);
    }
    expect(ceremonyCounts().handoffs).toBe(0);
  });

  test('a challenge that is not 43 characters of base64url is INVALID_PARAMS and holds nothing', () => {
    const good = pkce().challenge;
    const bad: unknown[] = [
      '', good.slice(0, 42), `${good}A`, `${good.slice(0, 42)}=`, `${good.slice(0, 42)}+`, `${good.slice(0, 42)}/`,
      ` ${good.slice(1)}`, `${good.slice(0, 42)}\n`, Buffer.alloc(32, 0xff).toString('base64'), 42, null, undefined, [good], { good },
    ];
    for (const challenge of bad) {
      const err = thrown(() => mintHandoff(challenge as string));
      expect([challenge, err?.code]).toEqual([challenge, 'INVALID_PARAMS']);
    }
    expect(ceremonyCounts().handoffs).toBe(0);
  });

  test('errors never echo the code or the verifier', () => {
    const { verifier, challenge } = pkce();
    const c = mintHandoff(challenge);
    const err = required(thrown(() => redeemHandoff(c, pkce().verifier)));
    const text = JSON.stringify({ message: err.message, suggestion: err.suggestion });
    for (const secret of [c, verifier, challenge]) expect(text).not.toContain(secret);
  });

  test('codes are capped like the challenge maps: the oldest is evicted', () => {
    const { verifier, challenge } = pkce();
    const first = mintHandoff(challenge);
    let last = first;
    for (let i = 0; i < MAX_CHALLENGES + 2; i++) last = mintHandoff(challenge);
    expect(ceremonyCounts().handoffs).toBe(MAX_CHALLENGES);
    expect(thrown(() => redeemHandoff(first, verifier))?.code).toBe('AUTH_FAILED');
    expect(thrown(() => redeemHandoff(last, verifier))).toBeNull();
  });

  test('resetCeremonies forgets every code', () => {
    const { verifier, challenge } = pkce();
    const c = mintHandoff(challenge);
    resetCeremonies();
    expect(thrown(() => redeemHandoff(c, verifier))?.code).toBe('AUTH_FAILED');
  });
});
