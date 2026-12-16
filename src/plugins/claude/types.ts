export type ClaudeTokenKind = 'oauth' | 'apiKey';

export interface ClaudeCredentials {
  /** OAuth token (sk-ant-oat…) or API key (sk-ant-api…). Artifact commands require an OAuth token with account access. */
  token: string;
  kind: ClaudeTokenKind;
  /** Default model, such as `opus`; Claude Code's default when absent. */
  model?: string;
}
