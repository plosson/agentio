import { randomBytes } from 'node:crypto';
import { createPkcePair } from '../../auth/pkce';
import { CliError, redact } from '../../utils/errors';
import type { InputSpec, SetupContext } from '../../plugin-sdk';
import type { AnthropicTokens, ClaudeCredentials } from './types';

/**
 * Claude account sign-in, as `claude` does it without a local callback: Claude Code's client, PKCE,
 * and a page that shows a code to paste back. Constants read from Claude Code 2.1.348.
 */
export const CLAUDE_AUTHORIZE_URL = 'https://claude.com/cai/oauth/authorize';
export const CLAUDE_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
export const CLAUDE_CODE_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
export const MANUAL_REDIRECT_URI = 'https://platform.claude.com/oauth/code/callback';
/** The scopes `claude` asks for; which of them artifacts need is not known. */
export const SIGN_IN_SCOPES = ['user:profile', 'user:inference', 'user:sessions:claude_code', 'user:mcp_servers', 'user:file_upload', 'user:plugins'];
const DEFAULT_LIFETIME_MS = 60 * 60_000;
export const REAUTH = 'Run: agentio profile reauth claude <profile>';
/** A first sign-in has no profile to reauthenticate. */
const SIGN_IN_AGAIN = 'Run: agentio claude profile add --method account again';

const CODE_INPUT: InputSpec = {
  label: 'Code shown after signing in', kind: 'secret',
  help: 'platform.claude.com shows it after you authorize; paste all of it, including the part after #',
};

export function buildAuthorizeUrl(params: { challenge: string; state: string }): string {
  const url = new URL(CLAUDE_AUTHORIZE_URL);
  url.searchParams.set('code', 'true');
  url.searchParams.set('client_id', CLAUDE_CODE_CLIENT_ID);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', MANUAL_REDIRECT_URI);
  url.searchParams.set('scope', SIGN_IN_SCOPES.join(' '));
  url.searchParams.set('code_challenge', params.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', params.state);
  return url.toString();
}

/** The page shows `code#state`; the state must be the one this sign-in sent. */
export function parsePastedCode(pasted: string, expectedState: string): { code: string; state: string } {
  const [code, state, ...rest] = pasted.trim().split('#');
  if (!code || !state || rest.length) {
    throw new CliError('INVALID_PARAMS', 'This is not the code platform.claude.com shows', 'Paste the whole code, including the part after #');
  }
  if (state !== expectedState) {
    throw new CliError('AUTH_FAILED', 'The pasted code belongs to another sign-in', SIGN_IN_AGAIN);
  }
  return { code, state };
}

async function postToken(body: Record<string, string>, secret: string, suggestion: string): Promise<AnthropicTokens> {
  let response: Response;
  try {
    response = await fetch(CLAUDE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new CliError('NETWORK_ERROR', 'Cannot reach platform.claude.com', 'Check your network and retry');
  }
  const text = await response.text().catch(() => '');
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Not JSON: the status alone decides.
  }
  if (response.ok) return data as AnthropicTokens;
  const error = data.error;
  const detail = [data.error_description, typeof error === 'object' && error !== null ? (error as Record<string, unknown>).message : error]
    .find((v): v is string => typeof v === 'string');
  const reason = detail ? `: ${redact(detail, [secret], '[token]')}` : '';
  if (response.status === 400 || response.status === 401) {
    throw new CliError('AUTH_EXPIRED', `Claude refused the sign-in${reason}`, suggestion);
  }
  if (response.status === 429) throw new CliError('RATE_LIMITED', `platform.claude.com is rate limiting sign-ins${reason}`, 'Wait a few minutes and retry');
  throw new CliError('API_ERROR', `platform.claude.com answered ${response.status}${reason}`);
}

export function exchangeCode(code: string, state: string, verifier: string): Promise<AnthropicTokens> {
  return postToken(
    { grant_type: 'authorization_code', code, state, client_id: CLAUDE_CODE_CLIENT_ID, redirect_uri: MANUAL_REDIRECT_URI, code_verifier: verifier },
    code, SIGN_IN_AGAIN,
  );
}

export function refreshTokens(refreshToken: string): Promise<AnthropicTokens> {
  return postToken({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CLAUDE_CODE_CLIENT_ID }, refreshToken, REAUTH);
}

/** The vault's shape for `tokens`; `previous` supplies what a refresh may leave out. */
export function credentialsFromTokens(tokens: AnthropicTokens, previous?: ClaudeCredentials, now = Date.now()): ClaudeCredentials {
  if (typeof tokens.access_token !== 'string' || !tokens.access_token.startsWith('sk-ant-oat')) {
    throw new CliError('API_ERROR', 'Claude answered without an account access token');
  }
  const refreshToken = tokens.refresh_token ?? previous?.refreshToken;
  if (!refreshToken) throw new CliError('API_ERROR', 'Claude answered without a refresh token');
  const lifetime = typeof tokens.expires_in === 'number' && tokens.expires_in > 0 ? tokens.expires_in * 1000 : DEFAULT_LIFETIME_MS;
  const email = tokens.account?.email_address ?? previous?.email;
  return {
    ...previous,
    kind: 'account',
    token: tokens.access_token,
    refreshToken,
    expiresAt: now + lifetime,
    ...(email ? { email } : {}),
  };
}

/** The browser sign-in: open the page, then take the code it shows. Works where no browser opens. */
export async function signInWithClaude(context: SetupContext, model?: string): Promise<ClaudeCredentials> {
  const { verifier, challenge } = createPkcePair();
  const state = randomBytes(32).toString('base64url');
  const url = buildAuthorizeUrl({ challenge, state });
  context.log(context.openUrl(url)
    ? '\nA browser opened to sign in to Claude. Authorize, then copy the code it shows.'
    : `\nOpen this address to sign in to Claude, authorize, then copy the code it shows:\n\n  ${url}\n`);
  const { code } = parsePastedCode(await context.ask(CODE_INPUT), state);
  const credentials = credentialsFromTokens(await exchangeCode(code, state, verifier));
  return model ? { ...credentials, model } : credentials;
}
