import { required } from '../../../src/utils/required';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  buildAuthorizeUrl, CLAUDE_CODE_CLIENT_ID, CLAUDE_TOKEN_URL, credentialsFromTokens, exchangeCode, MANUAL_REDIRECT_URI,
  parsePastedCode, refreshTokens, signInWithClaude,
} from '../../../src/plugins/claude/oauth';
import type { InputSpec, SetupContext } from '../../../src/plugin-sdk';
import { caught, FakeFetch } from '../../helpers/fake-fetch';

const ACCESS = 'sk-ant-oat01-ACCESS-1';
let auth: FakeFetch;
beforeEach(() => { auth = new FakeFetch(); });
afterEach(() => auth.restore());

test('the authorize URL is Claude Code\'s, with PKCE, the paste-code page and every scope claude asks for', () => {
  const url = new URL(buildAuthorizeUrl({ challenge: 'ch', state: 'st' }));
  expect(url.origin + url.pathname).toBe('https://claude.com/cai/oauth/authorize');
  expect(Object.fromEntries(url.searchParams)).toEqual({
    code: 'true', client_id: CLAUDE_CODE_CLIENT_ID, response_type: 'code', redirect_uri: MANUAL_REDIRECT_URI,
    scope: 'user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload user:plugins',
    code_challenge: 'ch', code_challenge_method: 'S256', state: 'st',
  });
});

describe('parsePastedCode', () => {
  test('splits code#state and tolerates surrounding whitespace', () => {
    expect(parsePastedCode('  abc#st\n', 'st')).toEqual({ code: 'abc', state: 'st' });
  });

  test('a code without its state, an empty part or extra # is refused', () => {
    for (const pasted of ['abc', 'abc#', '#st', 'a#st#x', '']) {
      expect(() => parsePastedCode(pasted, 'st')).toThrow('not the code');
    }
  });

  test('a code from another sign-in is refused, and the error never shows the code', () => {
    let error: unknown;
    try { parsePastedCode('SECRET-CODE#other', 'st'); } catch (e) { error = e; }
    expect((error as { code: string }).code).toBe('AUTH_FAILED');
    expect(String((error as Error).message)).not.toContain('SECRET-CODE');
  });
});

test('the code exchange posts JSON with the state, verifier and the paste-code redirect', async () => {
  auth.answer({ status: 200, body: { access_token: ACCESS, refresh_token: 'r1', expires_in: 3600 } });
  await exchangeCode('code1', 'st1', 'ver1');
  expect(auth.log[0].url).toBe(CLAUDE_TOKEN_URL);
  expect(auth.log[0].headers['content-type']).toBe('application/json');
  expect(auth.log[0].body).toEqual({
    grant_type: 'authorization_code', code: 'code1', state: 'st1', client_id: CLAUDE_CODE_CLIENT_ID,
    redirect_uri: MANUAL_REDIRECT_URI, code_verifier: 'ver1',
  });
});

describe('credentialsFromTokens', () => {
  test('access token, refresh token, email and expiry from expires_in', () => {
    expect(credentialsFromTokens({ access_token: ACCESS, refresh_token: 'r1', expires_in: 600, account: { email_address: 'me@example.com' } }, undefined, 1_000))
      .toEqual({ kind: 'account', token: ACCESS, refreshToken: 'r1', expiresAt: 601_000, email: 'me@example.com' });
  });

  test('a refresh without a new refresh token or email keeps the old ones and the model', () => {
    const before = credentialsFromTokens({ access_token: ACCESS, refresh_token: 'r1', account: { email_address: 'me@example.com' } });
    const after = credentialsFromTokens({ access_token: 'sk-ant-oat01-ACCESS-2' }, { ...before, model: 'opus' });
    expect(after).toMatchObject({ token: 'sk-ant-oat01-ACCESS-2', refreshToken: 'r1', email: 'me@example.com', model: 'opus' });
  });

  test('no access token, one that is not an account token, or a first sign-in without a refresh token is refused', () => {
    expect(() => credentialsFromTokens({ refresh_token: 'r1' })).toThrow('access token');
    expect(() => credentialsFromTokens({ access_token: 'sk-ant-api03-KEY', refresh_token: 'r1' })).toThrow('access token');
    expect(() => credentialsFromTokens({ access_token: ACCESS })).toThrow('refresh token');
  });

  test('a missing, zero, negative or non-numeric expires_in means an hour', () => {
    for (const expires_in of [undefined, 0, -5, '3600' as unknown as number]) {
      expect(credentialsFromTokens({ access_token: ACCESS, refresh_token: 'r', expires_in }, undefined, 0).expiresAt).toBe(3_600_000);
    }
  });
});

describe('refreshTokens', () => {
  test('posts JSON with the refresh token and Claude Code\'s client id', async () => {
    auth.answer({ status: 200, body: { access_token: ACCESS, refresh_token: 'r2' } });
    expect(await refreshTokens('r1')).toEqual({ access_token: ACCESS, refresh_token: 'r2' });
    expect(auth.log[0].body).toEqual({ grant_type: 'refresh_token', refresh_token: 'r1', client_id: CLAUDE_CODE_CLIENT_ID });
  });

  test('a refused refresh is AUTH_EXPIRED with the reauth command; the token never shows', async () => {
    auth.answer({ status: 400, body: { error: 'invalid_grant', error_description: 'REFRESH-SECRET-1 was revoked' } });
    const err = await caught(refreshTokens('REFRESH-SECRET-1'));
    expect(err.code).toBe('AUTH_EXPIRED');
    expect(err.suggestion).toContain('agentio profile reauth claude');
    expect(err.message).not.toContain('REFRESH-SECRET-1');
  });

  test('Anthropic\'s nested error shape is read, and still redacted', async () => {
    auth.answer({ status: 401, body: { error: { type: 'authentication_error', message: 'token REFRESH-SECRET-2 invalid' } } });
    const err = await caught(refreshTokens('REFRESH-SECRET-2'));
    expect(err.message).toContain('invalid');
    expect(err.message).not.toContain('REFRESH-SECRET-2');
  });

  test('a refused code exchange suggests signing in again, not reauthenticating a profile that does not exist', async () => {
    auth.answer({ status: 400, body: { error: 'invalid_grant', error_description: 'code1 expired' } });
    const err = await caught(exchangeCode('code1', 'st', 'ver'));
    expect(err.suggestion).toBe('Run: agentio claude profile add --method account again');
    expect(err.message).not.toContain('code1');
  });

  test('429 is RATE_LIMITED, a server failure or HTML is API_ERROR, no network is NETWORK_ERROR', async () => {
    auth.answer({ status: 429, body: { error: { type: 'rate_limit_error', message: 'Rate limited.' } } });
    expect((await caught(refreshTokens('r1'))).code).toBe('RATE_LIMITED');
    auth.answer({ status: 502, raw: '<html>bad gateway</html>' });
    expect((await caught(refreshTokens('r1'))).code).toBe('API_ERROR');
    auth.answer('network-error');
    expect((await caught(refreshTokens('r1'))).code).toBe('NETWORK_ERROR');
  });
});

describe('signInWithClaude', () => {
  function context(paste: (url: string) => string, opened: boolean): { context: SetupContext; logs: string[]; asked: InputSpec[] } {
    let url = '';
    const logs: string[] = [];
    const asked: InputSpec[] = [];
    return {
      logs, asked,
      context: {
        openUrl: (u: string) => { url = u; return opened; },
        log: (...parts: unknown[]) => { logs.push(parts.join(' ')); },
        ask: async (spec: InputSpec) => { asked.push(spec); return paste(url); },
      } as unknown as SetupContext,
    };
  }
  const stateOf = (url: string) => required(new URL(url).searchParams.get('state'));

  test('the pasted code is exchanged with the verifier whose challenge was sent', async () => {
    auth.answer({ status: 200, body: { access_token: ACCESS, refresh_token: 'r1', expires_in: 3600 } });
    let sent = '';
    const { context: ctx, asked } = context((url) => { sent = url; return `code1#${stateOf(url)}`; }, true);
    const credentials = await signInWithClaude(ctx, 'opus');
    expect(asked[0].kind).toBe('secret');
    expect(credentials).toMatchObject({ kind: 'account', token: ACCESS, refreshToken: 'r1', model: 'opus' });
    const body = auth.log[0].body as Record<string, string>;
    const challenge = new Bun.CryptoHasher('sha256').update(body.code_verifier).digest('base64url');
    expect(challenge).toBe(required(new URL(sent).searchParams.get('code_challenge')));
    expect(body.state).toBe(stateOf(sent));
  });

  test('without a browser, the address is printed', async () => {
    auth.answer({ status: 200, body: { access_token: ACCESS, refresh_token: 'r1' } });
    let sent = '';
    const { context: ctx, logs } = context((url) => { sent = url; return `c#${stateOf(url)}`; }, false);
    await signInWithClaude(ctx);
    expect(logs.join('\n')).toContain(sent);
  });

  test('a code pasted from another sign-in never reaches the token endpoint', async () => {
    const { context: ctx } = context(() => 'code1#forged', true);
    expect((await caught(signInWithClaude(ctx))).code).toBe('AUTH_FAILED');
    expect(auth.log).toHaveLength(0);
  });

  test('each sign-in uses a fresh state and challenge', async () => {
    const sent: URL[] = [];
    for (let i = 0; i < 2; i++) {
      auth.answer({ status: 200, body: { access_token: ACCESS, refresh_token: 'r1' } });
      const { context: ctx } = context((url) => { sent.push(new URL(url)); return `c#${stateOf(url)}`; }, true);
      await signInWithClaude(ctx);
    }
    expect(sent[0].searchParams.get('state')).not.toBe(sent[1].searchParams.get('state'));
    expect(sent[0].searchParams.get('code_challenge')).not.toBe(sent[1].searchParams.get('code_challenge'));
  });
});
