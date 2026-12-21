import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { saveProfile } from '../../src/config/profile-store';
import { withTempVault } from '../helpers/vault';
import { lockVault } from '../../src/vault/vault';
import { createRequestHandler, type PeerSource } from '../../src/daemon/api';
import { clearSessions } from '../../src/daemon/session';
import { getCredentials } from '../../src/auth/token-store';
import { unlockLimiter, passkeyOptionsLimiter, passphraseFailures } from '../../src/daemon/routes-ui';
import { deviceLimiter } from '../../src/daemon/routes-v1';
import { resetDeviceAuth } from '../../src/daemon/device-auth';
import { mcpInstructions } from '../../src/daemon/mcp';

// Tests inject the client IP via X-Forwarded-For; trust it here as a fronting proxy would.
process.env.AGENTIO_TRUSTED_IP_HEADER = 'x-forwarded-for';

const PASSPHRASE = 'hub-passphrase-123';

const peer: PeerSource = { requestIP: () => ({ address: '10.0.0.5' }) };
const handle = createRequestHandler({ version: 'test' });

function call(path: string, init: RequestInit & { ip?: string } = {}): Promise<Response> {
  const { ip, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (ip) headers.set('x-forwarded-for', ip);
  // As the admin page sends every write; a test that means otherwise sets its own.
  if (rest.method && rest.method !== 'GET' && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return handle(new Request(`http://hub${path}`, { ...rest, headers }), peer);
}

function unlock(passphrase = PASSPHRASE, ip = '198.51.100.1'): Promise<Response> {
  return call('/ui/api/unlock', {
    method: 'POST',
    body: JSON.stringify({ passphrase }),
    headers: { 'content-type': 'application/json' },
    ip,
  });
}

async function cookieFrom(res: Response): Promise<string> {
  const set = res.headers.get('set-cookie') ?? '';
  return set.split(';')[0];
}

withTempVault('agentio-api-test-', () => ({
  passphrase: PASSPHRASE,
  config: { profiles: { discourse: [{ name: 'bot', readOnly: true }], slack: [{ name: 'empty' }] } },
  credentials: { discourse: { bot: { botToken: 't', channelId: '1' } } },
}));

beforeEach(() => {
  // seedVault leaves the vault unlocked through the env var; the daemon starts locked.
  delete process.env.AGENTIO_PASSPHRASE;
  lockVault();
  clearSessions();
  unlockLimiter.reset();
  passkeyOptionsLimiter.reset();
  passphraseFailures.reset();
  deviceLimiter.reset();
  resetDeviceAuth();
});

afterEach(() => clearSessions());

describe('daemon HTTP surface', () => {
  test('/health is public and reports the lock state', async () => {
    const res = await call('/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok', locked: true });
  });

  test('/health reports the running version, locked or not', async () => {
    expect(await (await call('/health')).json()).toMatchObject({ version: 'test' });
  });

  test('the root redirects to the admin UI', async () => {
    const res = await call('/');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/ui');
  });

  test('the root redirects to the admin UI', async () => {
    const res = await call('/');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/ui');
  });

  test('the page and the session probe are public', async () => {
    const page = await call('/ui');
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(await page.text()).toContain('<title>agentio</title>');

    const probe = await call('/ui/api/session');
    expect(await probe.json()).toEqual({ authenticated: false, locked: true, passkeys: false });
  });

  test('the page carries the security headers and a nonce-bound CSP', async () => {
    const page = await call('/ui');
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    expect(page.headers.get('x-content-type-options')).toBe('nosniff');
    expect(page.headers.get('referrer-policy')).toBe('no-referrer');
    expect(page.headers.get('strict-transport-security')).toContain('max-age=');

    const csp = page.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("frame-ancestors 'none'");
    const nonce = csp.match(/script-src 'nonce-([^']+)'/)?.[1];
    expect(nonce).toBeTruthy();

    const html = await page.text();
    // The placeholder is fully substituted, and the served nonce matches the CSP.
    expect(html).not.toContain('__CSP_NONCE__');
    expect(html).not.toContain('__PLUGIN_METADATA__');
    expect(html).toContain('"gmail":{"displayName":"Gmail"');
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain(`<style nonce="${nonce}">`);

    // Each response gets a fresh nonce.
    const other = (await call('/ui')).headers.get('content-security-policy') ?? '';
    expect(other).not.toBe(csp);
  });

  test('vault routes need a session', async () => {
    expect((await call('/ui/api/status')).status).toBe(401);
    expect((await call('/ui/api/profiles')).status).toBe(401);
    expect((await call('/ui/api/lock', { method: 'POST' })).status).toBe(401);
  });

  test('wrong passphrase is 401 and leaves the vault locked', async () => {
    const res = await unlock('not-it');
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: 'AUTH_FAILED' });
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(await (await call('/health')).json()).toMatchObject({ locked: true });
  });

  test('unlock is rate limited per address', async () => {
    for (let i = 0; i < 5; i++) expect((await unlock('wrong', '203.0.113.7')).status).toBe(401);
    expect((await unlock('wrong', '203.0.113.7')).status).toBe(429);
    // Another address, and even the right passphrase from the limited one, are judged separately.
    expect((await unlock(PASSPHRASE, '203.0.113.8')).status).toBe(200);
    expect((await unlock(PASSPHRASE, '203.0.113.7')).status).toBe(429);
  });

  test('wrong passphrases are capped across every address, so rotating addresses buys no guesses', async () => {
    // One fresh address per guess, as an attacker with a botnet would send them.
    for (let i = 0; i < 10; i++) expect((await unlock(`wrong-${i}`, `192.0.2.${i}`)).status).toBe(401);
    for (let i = 10; i < 20; i++) {
      const res = await unlock(PASSPHRASE, `192.0.2.${i}`);
      expect(res.status).toBe(429);
      expect(await res.json()).toMatchObject({ code: 'RATE_LIMITED' });
    }
    // Even the right passphrase is refused: it is never tried, so a guess cannot be confirmed either.
    expect(await (await call('/health')).json()).toMatchObject({ locked: true });
  });

  test('guesses sent all at once are capped too: each is counted before it is tried', async () => {
    const codes = await Promise.all(Array.from({ length: 60 }, (_, i) => unlock(`burst-${i}`, `192.0.2.${i}`).then((r) => r.status)));
    expect(codes.filter((c) => c === 401)).toHaveLength(10);
    expect(codes.filter((c) => c === 429)).toHaveLength(50);
  });

  test('right passphrases do not count toward the hub-wide cap', async () => {
    for (let i = 0; i < 30; i++) expect((await unlock(PASSPHRASE, `198.51.100.${i}`)).status).toBe(200);
    expect((await unlock('wrong', '198.51.100.200')).status).toBe(401);
  });

  test('a passkey-enrolment passphrase check counts toward the hub-wide cap', async () => {
    const cookie = await cookieFrom(await unlock());
    for (let i = 0; i < 10; i++) {
      await call('/ui/api/passkeys/register/options', {
        method: 'POST',
        body: JSON.stringify({ name: 'x', passphrase: `wrong-${i}` }),
        headers: { 'content-type': 'application/json', cookie, host: 'hub.example' },
        ip: `192.0.2.${i}`,
      });
    }
    expect((await unlock(PASSPHRASE, '192.0.2.99')).status).toBe(429);
  });

  test('right passphrase unlocks, sets a session, and opens the vault routes', async () => {
    const res = await unlock();
    expect(res.status).toBe(200);
    const cookie = await cookieFrom(res);
    expect(cookie).toMatch(/^agentio_session=/);
    // Plain http here, so the cookie must not be Secure or the browser would drop it.
    expect(res.headers.get('set-cookie')).not.toContain('Secure');
    const viaProxy = await call('/ui/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: PASSPHRASE }), headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' }, ip: '198.51.100.2' });
    expect(viaProxy.headers.get('set-cookie')).toContain('Secure');
    expect(await (await call('/health')).json()).toMatchObject({ locked: false });

    const profiles = await call('/ui/api/profiles', { headers: { cookie } });
    expect(profiles.status).toBe(200);
    expect(await profiles.json()).toEqual({
      profiles: [{ service: 'slack', name: 'empty', readOnly: false }, { service: 'discourse', name: 'bot', readOnly: true }],
    });

    const status = await call('/ui/api/status?test=false', { headers: { cookie } });
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({
      version: 'test',
      services: { slack: [{ profile: 'empty', status: 'no-creds', url: 'https://app.slack.com', serviceUrl: true }], discourse: [{ profile: 'bot', readOnly: true, status: 'skipped' }] },
    });
  });

  test('a single profile can be tested on demand', async () => {
    const cookie = await cookieFrom(await unlock());
    // No credentials stored: reported without any network call.
    const empty = await call('/ui/api/profiles/slack/empty/status', { headers: { cookie } });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ profile: 'empty', status: 'no-creds' });
    expect((await call('/ui/api/profiles/slack/nope/status', { headers: { cookie } })).status).toBe(404);
    expect((await call('/ui/api/profiles/slack/empty/status')).status).toBe(401);
  });

  test('lock forgets the vault and every session', async () => {
    const cookie = await cookieFrom(await unlock());
    const locked = await call('/ui/api/lock', { method: 'POST', headers: { cookie } });
    expect(locked.status).toBe(204);
    expect(locked.headers.get('set-cookie')).toContain('Max-Age=0');

    expect(await (await call('/health')).json()).toMatchObject({ locked: true });
    expect((await call('/ui/api/status', { headers: { cookie } })).status).toBe(401);
  });

  test('logout ends only the calling session and leaves the vault unlocked', async () => {
    const mine = await cookieFrom(await unlock());
    const other = await cookieFrom(await unlock(PASSPHRASE, '198.51.100.9'));
    const out = await call('/ui/api/logout', { method: 'POST', headers: { cookie: mine } });
    expect(out.status).toBe(204);
    expect(out.headers.get('set-cookie')).toContain('Max-Age=0');

    expect((await call('/ui/api/profiles', { headers: { cookie: mine } })).status).toBe(401);
    expect((await call('/ui/api/profiles', { headers: { cookie: other } })).status).toBe(200);
    expect(await (await call('/health')).json()).toMatchObject({ locked: false });
    expect((await call('/ui/api/logout', { method: 'POST' })).status).toBe(401);
  });

  test('a session on a vault locked another way gets 503, not data', async () => {
    const cookie = await cookieFrom(await unlock());
    lockVault(); // e.g. a future Lock from a different client
    const res = await call('/ui/api/profiles', { headers: { cookie } });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'VAULT_LOCKED' });
  });

  test('the profile list carries public accounts and links, never secrets', async () => {
    const cookie = await cookieFrom(await unlock());
    await saveProfile('notes', 'macmini', { baseUrl: 'https://mac.example.ts.net', apiKey: 'notes-secret-key' });
    await saveProfile('notes', 'sneaky', { baseUrl: 'javascript:alert(1)', apiKey: 'other-secret' });
    const res = await call('/ui/api/status?test=false', { headers: { cookie } });
    const text = await res.text();
    expect(text).not.toContain('notes-secret-key');
    expect(text).not.toContain('other-secret');
    expect(text).not.toContain('javascript:');
    const notes = JSON.parse(text).services.notes as Array<{ profile: string; url?: string }>;
    expect(notes.find((p) => p.profile === 'macmini')?.url).toBe('https://mac.example.ts.net');
    expect(notes.find((p) => p.profile === 'sneaky')?.url).toBeUndefined();
  });

  test('read-only can be toggled from the UI', async () => {
    const cookie = await cookieFrom(await unlock());
    const off = await call('/ui/api/profiles/discourse/bot', {
      method: 'PATCH', headers: { cookie }, body: JSON.stringify({ readOnly: false }),
    });
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ service: 'discourse', name: 'bot', readOnly: false });
    const list = await (await call('/ui/api/profiles', { headers: { cookie } })).json();
    expect(list.profiles[0].readOnly).toBe(false);

    const bad = await call('/ui/api/profiles/discourse/bot', {
      method: 'PATCH', headers: { cookie }, body: JSON.stringify({ readOnly: 'yes' }),
    });
    expect(bad.status).toBe(400);
    const missing = await call('/ui/api/profiles/discourse/nope', {
      method: 'PATCH', headers: { cookie }, body: JSON.stringify({ readOnly: true }),
    });
    expect(missing.status).toBe(404);
  });

  test('the description can be set, shown and cleared from the UI', async () => {
    const cookie = await cookieFrom(await unlock());
    const patchBot = (body: unknown) => call('/ui/api/profiles/discourse/bot', { method: 'PATCH', headers: { cookie }, body: JSON.stringify(body) });

    const set = await patchBot({ description: '  Forum alerts bot ' });
    expect(set.status).toBe(200);
    expect(await set.json()).toEqual({ service: 'discourse', name: 'bot', description: 'Forum alerts bot' });
    const status = await (await call('/ui/api/status?test=false', { headers: { cookie } })).json();
    expect(status.services.discourse[0].description).toBe('Forum alerts bot');
    // Setting the description leaves the flag as it was.
    expect((await (await call('/ui/api/profiles', { headers: { cookie } })).json()).profiles.find((p: { service: string }) => p.service === 'discourse'))
      .toEqual({ service: 'discourse', name: 'bot', readOnly: true, description: 'Forum alerts bot' });

    const cleared = await patchBot({ description: '' });
    expect(await cleared.json()).toEqual({ service: 'discourse', name: 'bot', description: '' });
    expect((await (await call('/ui/api/profiles', { headers: { cookie } })).json()).profiles.find((p: { service: string }) => p.service === 'discourse'))
      .toEqual({ service: 'discourse', name: 'bot', readOnly: true });
  });

  test('a description the UI sends that is not a single line of text is refused, and nothing changes', async () => {
    const cookie = await cookieFrom(await unlock());
    const patchBot = (body: unknown) => call('/ui/api/profiles/discourse/bot', { method: 'PATCH', headers: { cookie }, body: JSON.stringify(body) });
    expect((await patchBot({ description: 42 })).status).toBe(400);
    expect((await patchBot({ description: null })).status).toBe(400);
    expect((await patchBot({ description: 'a\nb', readOnly: false })).status).toBe(400);
    expect((await patchBot({ description: 'x'.repeat(301) })).status).toBe(400);
    expect((await patchBot({})).status).toBe(400);
    expect((await (await call('/ui/api/profiles', { headers: { cookie } })).json()).profiles.find((p: { service: string }) => p.service === 'discourse'))
      .toEqual({ service: 'discourse', name: 'bot', readOnly: true });
    const missing = await call('/ui/api/profiles/discourse/nope', { method: 'PATCH', headers: { cookie }, body: JSON.stringify({ description: 'x' }) });
    expect(missing.status).toBe(404);
  });

  test('delete removes the profile and its credentials', async () => {
    const cookie = await cookieFrom(await unlock());
    const gone = await call('/ui/api/profiles/discourse/bot', { method: 'DELETE', headers: { cookie } });
    expect(gone.status).toBe(204);
    const list = await (await call('/ui/api/profiles', { headers: { cookie } })).json();
    expect(list.profiles).toEqual([{ service: 'slack', name: 'empty', readOnly: false }]);
    expect(await getCredentials('discourse', 'bot')).toBeNull();

    expect((await call('/ui/api/profiles/discourse/bot', { method: 'DELETE', headers: { cookie } })).status).toBe(404);
    expect((await call('/ui/api/profiles/notaservice/x', { method: 'DELETE', headers: { cookie } })).status).toBe(404);
  });

  test('mutations need a session too', async () => {
    expect((await call('/ui/api/profiles/discourse/bot', { method: 'DELETE' })).status).toBe(401);
    expect((await call('/ui/api/profiles/discourse/bot', { method: 'PATCH', body: '{}' })).status).toBe(401);
  });

  test('profiles: PATCH renames, carrying credentials and key scopes, and refuses a taken name', async () => {
    const cookie = await cookieFrom(await unlock());
    const renamed = await call('/ui/api/profiles/discourse/bot', {
      method: 'PATCH', headers: { cookie }, body: JSON.stringify({ name: 'alerts' }),
    });
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toEqual({ service: 'discourse', name: 'alerts' });

    const list = await (await call('/ui/api/profiles', { headers: { cookie } })).json();
    expect(list.profiles).toContainEqual({ service: 'discourse', name: 'alerts', readOnly: true });
    // A collision has to be inside the same service; slack/empty is a different namespace.
    await saveProfile('discourse', 'second', { botToken: 'x' });
    const taken = await call('/ui/api/profiles/discourse/alerts', {
      method: 'PATCH', headers: { cookie }, body: JSON.stringify({ name: 'second' }),
    });
    expect(taken.status).toBe(400);
    const bad = await call('/ui/api/profiles/discourse/alerts', {
      method: 'PATCH', headers: { cookie }, body: JSON.stringify({ name: 7 }),
    });
    expect(bad.status).toBe(400);
    const missing = await call('/ui/api/profiles/discourse/nope', {
      method: 'PATCH', headers: { cookie }, body: JSON.stringify({ name: 'x' }),
    });
    expect(missing.status).toBe(404);
  });

  test('keys: create returns the token once, list hides hashes, rotate and revoke', async () => {
    const cookie = await cookieFrom(await unlock());
    const created = await call('/ui/api/keys', {
      method: 'POST', headers: { cookie },
      body: JSON.stringify({ name: 'agent', allowedProfiles: ['discourse/bot'], readOnly: true, canManageProfiles: true, url: 'https://hub.example.com' }),
    });
    expect(created.status).toBe(201);
    const { key, token } = await created.json();
    expect(token).toMatch(/^agio1\./);
    expect(key).not.toHaveProperty('secretHash');
    expect(key).toMatchObject({ readOnly: true, canManageProfiles: true });

    const list = await (await call('/ui/api/keys', { headers: { cookie } })).json();
    expect(list.keys).toEqual([key]);
    expect(JSON.stringify(list)).not.toContain('secretHash');

    const bad = await call('/ui/api/keys', {
      method: 'POST', headers: { cookie },
      body: JSON.stringify({ name: 'x', allowedProfiles: ['nope/nope'], readOnly: false, url: 'https://hub.example.com' }),
    });
    expect(bad.status).toBe(400);

    const patched = await call(`/ui/api/keys/${key.id}`, {
      method: 'PATCH', headers: { cookie }, body: JSON.stringify({ name: 'renamed', readOnly: false, canManageProfiles: false }),
    });
    expect(await patched.json()).toMatchObject({ id: key.id, name: 'renamed', readOnly: false, canManageProfiles: false });

    expect(key.requestsPerMinute).toBe(120);
    const unlimited = await call(`/ui/api/keys/${key.id}`, { method: 'PATCH', headers: { cookie }, body: JSON.stringify({ requestsPerMinute: null }) });
    expect(await unlimited.json()).toMatchObject({ id: key.id, requestsPerMinute: null });
    const limited = await call(`/ui/api/keys/${key.id}`, { method: 'PATCH', headers: { cookie }, body: JSON.stringify({ requestsPerMinute: 900 }) });
    expect(await limited.json()).toMatchObject({ requestsPerMinute: 900 });
    const invalid = await call(`/ui/api/keys/${key.id}`, { method: 'PATCH', headers: { cookie }, body: JSON.stringify({ requestsPerMinute: 2.5 }) });
    expect(invalid.status).toBe(400);
    expect((await (await call('/ui/api/keys', { headers: { cookie } })).json()).keys[0].requestsPerMinute).toBe(900);

    const rotated = await call(`/ui/api/keys/${key.id}/rotate`, {
      method: 'POST', headers: { cookie }, body: JSON.stringify({ url: 'https://hub.example.com' }),
    });
    expect(rotated.status).toBe(200);
    expect((await rotated.json()).token).not.toBe(token);

    expect((await call(`/ui/api/keys/${key.id}`, { method: 'DELETE', headers: { cookie } })).status).toBe(204);
    expect((await call(`/ui/api/keys/${key.id}`, { method: 'DELETE', headers: { cookie } })).status).toBe(404);
    expect((await call('/ui/api/keys/nope/rotate', { method: 'POST', headers: { cookie }, body: '{"url":"https://h"}' })).status).toBe(404);
  });

  test('device login: start while locked, owner approves with a scope, poll gets the token once', async () => {
    const start = await call('/v1/device', { method: 'POST', body: JSON.stringify({ name: 'laptop' }), ip: '203.0.113.20' });
    expect(start.status).toBe(201);
    const { userCode, deviceCode, interval } = await start.json();
    expect(userCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(interval).toBe(3);

    const poll = () => call('/v1/device/token', { method: 'POST', body: JSON.stringify({ deviceCode }), ip: '203.0.113.20' });
    expect(await (await poll()).json()).toMatchObject({ status: 'pending' });

    // The owner needs a session and an unlocked vault; the code is accepted however it was typed.
    expect((await call(`/ui/api/authorize/${userCode}`)).status).toBe(401);
    const cookie = await cookieFrom(await unlock());
    const typed = userCode.toLowerCase().replace('-', ' ');
    const shown = await call(`/ui/api/authorize/${encodeURIComponent(typed)}`, { headers: { cookie } });
    expect(shown.status).toBe(200);
    // The address the hub saw, so a request the owner did not start stands out.
    expect(await shown.json()).toMatchObject({ userCode, name: 'laptop', from: '203.0.113.20' });
    expect((await call('/ui/api/authorize/ZZZZ-ZZZZ', { headers: { cookie } })).status).toBe(404);

    const approved = await call(`/ui/api/authorize/${userCode}`, {
      method: 'POST', headers: { cookie },
      body: JSON.stringify({ approve: true, name: 'laptop', allowedProfiles: ['discourse/bot'], readOnly: true, url: 'https://hub.example.com' }),
    });
    expect(approved.status).toBe(201);
    const { key } = await approved.json();
    expect(key).toMatchObject({ name: 'laptop', allowedProfiles: ['discourse/bot'], readOnly: true });

    const got = await (await poll()).json();
    expect(got.status).toBe('approved');
    expect(got.token).toMatch(/^agio1\./);
    expect(got.key.id).toBe(key.id);
    // Handed out once: the request is gone, and so is the owner's page for it.
    expect((await poll()).status).toBe(404);
    expect((await call(`/ui/api/authorize/${userCode}`, { headers: { cookie } })).status).toBe(404);

    const list = await (await call('/ui/api/keys', { headers: { cookie } })).json();
    expect(list.keys.map((k: { id: string }) => k.id)).toContain(key.id);
  });

  describe('a page on another origin cannot act for the signed-in owner', () => {
    // SameSite=Strict keeps the cookie from other sites, but every app on a sibling
    // subdomain is the same site, so the browser sends it from there.
    async function attackerLogin() {
      const { userCode, deviceCode } = await (await call('/v1/device', { method: 'POST', body: JSON.stringify({ name: 'MacBook Pro' }), ip: '203.0.113.66' })).json();
      const poll = async () => (await call('/v1/device/token', { method: 'POST', body: JSON.stringify({ deviceCode }), ip: '203.0.113.66' })).json();
      return { userCode, poll };
    }
    const approval = JSON.stringify({ approve: true, name: 'MacBook Pro', allowedProfiles: '*', url: 'https://hub.example.com' });

    test('a simple text/plain POST (no preflight) is refused and approves nothing', async () => {
      const cookie = await cookieFrom(await unlock());
      const { userCode, poll } = await attackerLogin();
      const res = await call(`/ui/api/authorize/${userCode}`, { method: 'POST', headers: { cookie, 'content-type': 'text/plain;charset=UTF-8' }, body: approval });
      expect(res.status).toBe(400);
      expect(await poll()).toMatchObject({ status: 'pending' });
      expect((await (await call('/ui/api/keys', { headers: { cookie } })).json()).keys).toEqual([]);
    });

    test('a form POST, or one with no content type, is refused', async () => {
      const cookie = await cookieFrom(await unlock());
      const { userCode, poll } = await attackerLogin();
      for (const type of ['application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', null]) {
        const headers = new Headers({ cookie });
        const req = new Request(`http://hub/ui/api/authorize/${userCode}`, { method: 'POST', headers, body: approval });
        if (type === null) req.headers.delete('content-type');
        else req.headers.set('content-type', type);
        expect((await handle(req, peer)).status).toBe(400);
      }
      expect(await poll()).toMatchObject({ status: 'pending' });
    });

    test('a browser request marked same-site or cross-site is refused, even as JSON', async () => {
      const cookie = await cookieFrom(await unlock());
      const { userCode, poll } = await attackerLogin();
      for (const site of ['same-site', 'cross-site']) {
        const res = await call(`/ui/api/authorize/${userCode}`, { method: 'POST', headers: { cookie, 'sec-fetch-site': site }, body: approval });
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ code: 'PERMISSION_DENIED' });
      }
      for (const [method, path] of [['DELETE', '/ui/api/keys/x'], ['PATCH', '/ui/api/keys/x'], ['POST', '/ui/api/lock'], ['POST', '/ui/api/logout']]) {
        expect((await call(path, { method, headers: { cookie, 'sec-fetch-site': 'same-site' }, body: '{}' })).status).toBe(403);
      }
      expect(await poll()).toMatchObject({ status: 'pending' });
      expect(await (await call('/health')).json()).toMatchObject({ locked: false });
    });

    test('unlock is held to the same rule, so another page cannot sign the browser in either', async () => {
      const res = await call('/ui/api/unlock', { method: 'POST', headers: { 'content-type': 'text/plain', 'sec-fetch-site': 'same-site' }, body: JSON.stringify({ passphrase: PASSPHRASE }) });
      expect(res.status).toBe(403);
      expect(await (await call('/health')).json()).toMatchObject({ locked: true });
    });

    test('the page itself (same-origin, JSON) and reads are unaffected', async () => {
      const cookie = await cookieFrom(await unlock());
      const { userCode, poll } = await attackerLogin();
      expect((await call(`/ui/api/authorize/${userCode}`, { headers: { cookie, 'sec-fetch-site': 'same-site' } })).status).toBe(200);
      const res = await call(`/ui/api/authorize/${userCode}`, { method: 'POST', headers: { cookie, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify({ approve: false }) });
      expect(res.status).toBe(204);
      expect(await poll()).toMatchObject({ status: 'denied' });
    });
  });

  test('device login: deny, bad input, and the address limit', async () => {
    const start = await (await call('/v1/device', { method: 'POST', body: JSON.stringify({ name: 'ci' }), ip: '203.0.113.21' })).json();
    const cookie = await cookieFrom(await unlock());
    const denied = await call(`/ui/api/authorize/${start.userCode}`, { method: 'POST', headers: { cookie }, body: JSON.stringify({ approve: false }) });
    expect(denied.status).toBe(204);
    const poll = await call('/v1/device/token', { method: 'POST', body: JSON.stringify({ deviceCode: start.deviceCode }), ip: '203.0.113.21' });
    expect(await poll.json()).toEqual({ status: 'denied' });
    expect((await call('/ui/api/keys', { headers: { cookie } })).status).toBe(200);
    expect((await (await call('/ui/api/keys', { headers: { cookie } })).json()).keys).toEqual([]);

    expect((await call('/v1/device', { method: 'POST', body: JSON.stringify({}), ip: '203.0.113.21' })).status).toBe(400);
    expect((await call('/v1/device/token', { method: 'POST', body: JSON.stringify({ deviceCode: 'nope' }), ip: '203.0.113.21' })).status).toBe(404);
    for (let i = 0; i < 40; i++) await call('/v1/device/token', { method: 'POST', body: '{}', ip: '203.0.113.22' });
    expect((await call('/v1/device/token', { method: 'POST', body: '{}', ip: '203.0.113.22' })).status).toBe(429);
  });


  test('device login with scopes and a replacement starts while locked', async () => {
    // beforeEach leaves the vault locked, as a freshly started daemon is.
    const start = await call('/v1/device', {
      method: 'POST',
      body: JSON.stringify({ name: 'mac', scopes: ['profiles:manage', 'profiles:write'], replaces: 'agio1.not-a-real.token', nameIsDefault: true }),
      ip: '203.0.113.40',
    });
    expect(start.status).toBe(201);
    expect((await start.json()).scopes).toEqual(['profiles:write', 'profiles:manage']);

    const bad = await call('/v1/device', { method: 'POST', body: JSON.stringify({ name: 'mac', scopes: ['profiles:everything'] }), ip: '203.0.113.40' });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toContain('Unknown scope');
  });

  test('device login: the owner sees the scopes and the approve answer names the replaced key', async () => {
    const cookie = await cookieFrom(await unlock());
    const old = await (await call('/ui/api/keys', {
      method: 'POST', headers: { cookie },
      body: JSON.stringify({ name: 'mac', allowedProfiles: '*', readOnly: true, url: 'https://hub.example.com' }),
    })).json();
    expect(Object.keys(old).sort()).toEqual(['key', 'token']);

    const start = await (await call('/v1/device', {
      method: 'POST', body: JSON.stringify({ name: 'host', scopes: ['profiles:write', 'profiles:manage'], replaces: old.token, nameIsDefault: true }), ip: '203.0.113.41',
    })).json();
    const shown = await (await call(`/ui/api/authorize/${start.userCode}`, { headers: { cookie } })).json();
    expect(shown).toMatchObject({ name: 'mac', scopes: ['profiles:write', 'profiles:manage'], replaces: { id: old.key.id, name: 'mac' } });
    const listed = await (await call('/ui/api/authorize', { headers: { cookie } })).json();
    expect(listed.requests.find((r: { userCode: string }) => r.userCode === start.userCode)).toMatchObject({ replaces: { id: old.key.id } });

    const approved = await call(`/ui/api/authorize/${start.userCode}`, {
      method: 'POST', headers: { cookie }, body: JSON.stringify({ approve: true, url: 'https://hub.example.com' }),
    });
    expect(approved.status).toBe(201);
    const body = await approved.json();
    expect(body).toMatchObject({ replaced: old.key.id, key: { name: 'mac', allowedProfiles: '*', readOnly: false, canManageProfiles: true } });
    const keys = (await (await call('/ui/api/keys', { headers: { cookie } })).json()).keys;
    expect(keys.map((k: { id: string }) => k.id)).toEqual([body.key.id]);
  });
  test('key routes need a session', async () => {
    expect((await call('/ui/api/keys')).status).toBe(401);
    expect((await call('/ui/api/keys', { method: 'POST', body: '{}' })).status).toBe(401);
  });

  test('unknown paths are 404 JSON', async () => {
    expect((await call('/nope')).status).toBe(404);
    const cookie = await cookieFrom(await unlock());
    expect((await call('/ui/api/nope', { headers: { cookie } })).status).toBe(404);
  });

  test('pending sign-ins: listed for the owner only, without device codes', async () => {
    const start = await (await call('/v1/device', { method: 'POST', body: JSON.stringify({ name: 'build-box' }), ip: '203.0.113.30' })).json();

    // No session: 401. Session on a vault locked another way: 503.
    expect((await call('/ui/api/authorize')).status).toBe(401);
    const cookie = await cookieFrom(await unlock());
    const res = await call('/ui/api/authorize', { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.requests).toHaveLength(1);
    expect(body.requests[0]).toMatchObject({ userCode: start.userCode, name: 'build-box' });
    expect(JSON.stringify(body)).not.toContain(start.deviceCode);

    lockVault();
    expect((await call('/ui/api/authorize', { headers: { cookie } })).status).toBe(503);
  });

  test('pending sign-ins: an answered request leaves the list, and answering it again is 404', async () => {
    const start = await (await call('/v1/device', { method: 'POST', body: JSON.stringify({ name: 'ci' }), ip: '203.0.113.31' })).json();
    const cookie = await cookieFrom(await unlock());
    await call(`/ui/api/authorize/${start.userCode}`, { method: 'POST', headers: { cookie }, body: JSON.stringify({ approve: false }) });
    expect((await (await call('/ui/api/authorize', { headers: { cookie } })).json()).requests).toEqual([]);
    const again = await call(`/ui/api/authorize/${start.userCode}`, {
      method: 'POST', headers: { cookie },
      body: JSON.stringify({ approve: true, name: 'ci', allowedProfiles: '*', readOnly: true, url: 'https://hub.example.com' }),
    });
    expect(again.status).toBe(404);
  });

  test('icon: the vault icon is served publicly as SVG, and locked down', async () => {
    const res = await call('/ui/icon.svg?v=test');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/svg+xml');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'");
    expect(res.headers.get('cache-control')).toContain('immutable');
    const body = await res.text();
    expect(body.startsWith('<svg')).toBe(true);
    expect(body).not.toMatch(/<script|\son\w+=/i);
  });

  test('icon: a PNG of it too, for clients that do not draw SVG (MCP icons, Google favicons), and as /favicon.ico', async () => {
    for (const path of ['/ui/icon.png', '/ui/icon.png?v=test', '/favicon.ico']) {
      const res = await call(path);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-security-policy')).toBe("default-src 'none'");
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect([...bytes.slice(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      // IHDR: 256 × 256, the size the MCP icon declares.
      const view = new DataView(bytes.buffer);
      expect([view.getUint32(16), view.getUint32(20)]).toEqual([256, 256]);
    }
    expect((await call('/ui/icon.png', { method: 'POST' })).status).not.toBe(200);
    expect((await call('/favicon.ico', { method: 'POST' })).status).not.toBe(200);
  });

  test('icon: nothing else is served next to it, and the fonts are gone', async () => {
    for (const path of ['/ui/icon.svg/x', '/ui/icon.png/x', '/ui/ICON.PNG', '/favicon.png', '/ui/ICON.SVG', '/ui/fonts/balsamiq-sans-400.woff2', '/ui/fonts/']) {
      const res = await call(path);
      expect(res.status).not.toBe(200);
      expect(res.headers.get('content-type') ?? '').not.toMatch(/svg|font/);
    }
  });

  test('the CSP allows the hub its own icon and nothing from outside; no font source any more', async () => {
    const page = await call('/ui');
    const csp = page.headers.get('content-security-policy') ?? '';
    expect(csp).not.toContain('font-src');
    expect(csp).toContain("img-src 'self' data:");
    expect(csp).toContain("default-src 'none'");
    const html = await page.text();
    expect(html).toContain('<link rel="icon" href="/ui/icon.svg?v=test" type="image/svg+xml">');
    expect(html).toContain('<link rel="icon" href="/ui/icon.png?v=test" type="image/png" sizes="256x256">');
    expect(html).not.toContain('__VERSION__');
    expect(html).not.toMatch(/(src|href)=["']https?:/);
    expect(html).not.toMatch(/url\(\s*["']?https?:/);
  });

  test('page metadata says which services can be added and which hold a session', async () => {
    const html = await (await call('/ui')).text();
    expect(html).toMatch(/"gmail":\{"displayName":"Gmail"[^}]*"addable":true[^}]*"session":false[^}]*"reauth":true/);
    expect(html).toMatch(/"whatsapp":\{[^}]*"addable":true[^}]*"session":true/);
    expect(html).toMatch(/"rss":\{[^}]*"addable":false/);
    expect(html).toMatch(/"notes":\{[^}]*"reauth":false/);
    // Setup always runs in a terminal: no service is marked as one a program can set up.
    expect(html).not.toContain('"json":');
  });
});

describe('/install.md', () => {
  test('is public, even locked and without a session, and names this hub in the login command', async () => {
    const res = await call('/install.md');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.text();
    expect(body).toContain('    agentio login http://hub\n');
    expect(body).toContain('curl -LsSf https://houlahop.com/agentio/install | sh');
    expect(body).not.toContain('agentio.houlahop.com');
  });

  test('behind the TLS proxy it says https, and keeps a port', async () => {
    const proxied = await (await call('/install.md', { headers: { 'x-forwarded-proto': 'https' } })).text();
    expect(proxied).toContain('agentio login https://hub\n');
    expect(proxied).not.toContain('http://hub');
    const res = await handle(new Request('http://hub.example:7890/install.md'), peer);
    expect(await res.text()).toContain('agentio login http://hub.example:7890\n');
  });

  test('a forwarded protocol other than https stays http', async () => {
    const body = await (await call('/install.md', { headers: { 'x-forwarded-proto': 'https, http' } })).text();
    expect(body).toContain('agentio login http://hub\n');
  });

  test('a host that is not a plain host name gets no guide', async () => {
    for (const host of ['hub_under', 'a!b', 'a$b', '[::1]:7890']) {
      const res = await handle(new Request(`http://${host}/install.md`), peer);
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain('agentio login');
    }
  });

  test('says nothing about the vault: no profile, service or key', async () => {
    await unlock();
    const body = await (await call('/install.md')).text();
    for (const secret of ['discourse', 'bot', 'slack', 'empty']) expect(body).not.toContain(secret);
  });

  test('only GET, only that exact path', async () => {
    expect((await call('/install.md', { method: 'POST' })).status).toBe(404);
    expect((await call('/install.md/')).status).toBe(404);
    expect((await call('/INSTALL.md')).status).toBe(404);
  });
});

describe('/mcp', () => {
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const post = (path: string, body = ping) =>
    call(path, { method: 'POST', body, headers: { 'content-type': 'application/json' } });

  test('is public and answers while the vault is locked', async () => {
    const res = await post('/mcp');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
  });

  test('a query string is ignored, as an old client config carries one', async () => {
    const res = await post('/mcp?services=rss');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
  });

  test('initialize names the daemon version, and unlocking the vault changes nothing in it', async () => {
    // Profile names here (bot, empty) are ordinary words a plugin description may contain,
    // so the check is that the answer is the same static text locked and unlocked.
    const initialize = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    const locked = await (await post('/mcp', initialize)).json() as { result: { serverInfo: { version: string }; instructions: string } };
    expect(locked.result.serverInfo.version).toBe('test');
    expect(locked.result.instructions).toBe(mcpInstructions());
    await unlock();
    const unlocked = await (await post('/mcp', initialize)).json();
    expect(unlocked).toEqual(locked);
  });

  test('only that exact path', async () => {
    expect((await post('/mcp/')).status).toBe(404);
    expect((await post('/MCP')).status).toBe(404);
    expect((await post('/mcp/extra')).status).toBe(404);
  });

  test('GET is 405, not the admin UI or a 404', async () => {
    const res = await call('/mcp');
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
  });
});
