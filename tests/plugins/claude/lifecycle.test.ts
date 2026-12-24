import { required } from '../../../src/utils/required';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { claudeCredentialLifecycle as life, reauthenticateClaude } from '../../../src/plugins/claude/lifecycle';
import type { ClaudeCredentials } from '../../../src/plugins/claude/types';
import { redactForRemote } from '../../../src/auth/refresh';
import { fakeSetupContext } from '../../helpers/setup-context';
import { caught, FakeFetch } from '../../helpers/fake-fetch';

const SIGNED_IN: ClaudeCredentials = { kind: 'account', token: 'sk-ant-oat01-A1', refreshToken: 'r1', expiresAt: 1_000, email: 'me@example.com', model: 'opus' };

let auth: FakeFetch;
beforeEach(() => { auth = new FakeFetch(); });
afterEach(() => auth.restore());

test('applies to an account sign-in only, never to a setup token or an API key', () => {
  expect(life.applies(SIGNED_IN)).toBe(true);
  expect(life.applies({ kind: 'oauth', token: 'sk-ant-oat01-SETUP' })).toBe(false);
  expect(life.applies({ kind: 'apiKey', token: 'sk-ant-api03-KEY' })).toBe(false);
  // A setup token with a stray refreshToken field is still not refreshed.
  expect(life.applies({ kind: 'oauth', token: 'sk-ant-oat01-SETUP', refreshToken: 'x' })).toBe(false);
  expect(life.applies({ kind: 'account', token: 'sk-ant-oat01-A1' })).toBe(false); // remote copy: no refresh token
  expect(life.applies(null)).toBe(false);
});

test('stale within the buffer, or without an expiry', () => {
  expect(life.isStale(SIGNED_IN, 500, 499)).toBe(false);
  expect(life.isStale(SIGNED_IN, 500, 500)).toBe(true);
  expect(life.isStale({ ...SIGNED_IN, expiresAt: undefined }, 0, 0)).toBe(true);
});

test('refresh replaces the access and rotating refresh token, and keeps the email and model', async () => {
  auth.answer({ status: 200, body: { access_token: 'sk-ant-oat01-A2', refresh_token: 'r2', expires_in: 3600 } });
  const next = await life.refresh(SIGNED_IN);
  expect(next).toMatchObject({ kind: 'account', token: 'sk-ant-oat01-A2', refreshToken: 'r2', email: 'me@example.com', model: 'opus' });
  expect(required(next.expiresAt)).toBeGreaterThan(Date.now() + 59 * 60_000);
  expect((auth.log[0].body as Record<string, string>).refresh_token).toBe('r1');
});

test('a refused refresh leaves an AUTH_EXPIRED error naming reauth, and no secret', async () => {
  auth.answer({ status: 400, body: { error: 'invalid_grant', error_description: 'r1 revoked' } });
  const err = await caught(life.refresh(SIGNED_IN));
  expect(err.code).toBe('AUTH_EXPIRED');
  expect(err.suggestion).toContain('agentio profile reauth claude');
  expect(err.message).not.toContain('r1 revoked');
});

test('a remote agent never receives the refresh token, only the current access token', () => {
  const remote = redactForRemote('claude', SIGNED_IN as unknown as Record<string, unknown>);
  expect(remote.refreshToken).toBeUndefined();
  expect(remote.token).toBe('sk-ant-oat01-A1');
});

test('reauth of a setup token or API key profile is refused: there is nothing to sign in to', async () => {
  for (const kind of ['oauth', 'apiKey'] as const) {
    const err = await caught(reauthenticateClaude({ kind, token: 'sk-ant-SECRET' }, 'p', fakeSetupContext({})));
    expect(err.code).toBe('INVALID_PARAMS');
    expect(err.suggestion).toContain('--method account');
    expect(err.message).not.toContain('SECRET');
  }
});

test('reauth signs in again without using the old, possibly redacted, secrets, and keeps the model', async () => {
  auth.answer({ status: 200, body: { access_token: 'sk-ant-oat01-A3', refresh_token: 'r3' } });
  const opened: string[] = [];
  const context = fakeSetupContext({}, opened);
  context.ask = async () => `code#${new URL(opened[0]).searchParams.get('state')}`;
  const next = await reauthenticateClaude({ kind: 'account', token: '[redacted]', model: 'opus' }, 'p', context);
  expect(next).toMatchObject({ token: 'sk-ant-oat01-A3', refreshToken: 'r3', model: 'opus' });
  expect(JSON.stringify(auth.log[0].body)).not.toContain('[redacted]');
});
