/**
 * `oauth`: a `claude setup-token` token (inference only, a year, no refresh). `apiKey`: an Anthropic
 * API key. `account`: a Claude account sign-in, as `claude` makes it, refreshed by agentio.
 */
export type ClaudeTokenKind = 'oauth' | 'apiKey' | 'account';

export interface ClaudeCredentials {
  /** The token given to claude and to the artifacts service: for `account`, the current access token. */
  token: string;
  kind: ClaudeTokenKind;
  /** `account` only. Rotates on every refresh; never given to claude. */
  refreshToken?: string;
  /** `account` only. Milliseconds since the epoch. */
  expiresAt?: number;
  /** `account` only. */
  email?: string;
  /** Default model, such as `opus`; Claude Code's default when absent. */
  model?: string;
}

/** What platform.claude.com's token endpoint returns. */
export interface AnthropicTokens {
  access_token?: string;
  refresh_token?: string;
  /** Seconds. */
  expires_in?: number;
  scope?: string;
  account?: { email_address?: string };
}
