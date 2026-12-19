/** Valid --cmd names: what a service id may be. */
export const MCP_CMD_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;

/** One tool, as stored in the vault (config.mcp[cmd].catalog.tools). */
export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
  title?: string;
}

export interface McpTool {
  /** Exact name, used on the wire. */
  name: string;
  /** Kebab-case subcommand name. */
  slug: string;
  title?: string;
  description?: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  annotations?: McpToolAnnotations;
  /** Derived at add and refresh, never at call time. */
  access: 'read' | 'write';
  /** Claims readOnlyHint since the last refresh but not accepted yet: treated as write. */
  held?: boolean;
}

export type McpEra = 'modern' | 'legacy';

/** Public, per --cmd record in vault.config.mcp. Holds no secrets. */
export interface McpServerEntry {
  v: 1;
  url: string;
  displayName: string;
  era?: { kind: McpEra; protocolVersion: string; checkedAt: string };
  catalog: {
    fetchedAt: string;
    fromProfile: string;
    hash: string;
    ttlMs?: number;
    instructions?: string;
    tools: McpTool[];
  };
}

export type McpAuthKind = 'none' | 'bearer' | 'headers' | 'oauth';

/** Per profile secrets, flat so the hub can redact top-level fields. */
export interface McpCredentials {
  v: 1;
  auth: McpAuthKind;
  bearerToken?: string;
  headers?: Record<string, string>;
  allowTools?: string[];
  issuer?: string;
  resource?: string;
  tokenEndpoint?: string;
  clientId?: string;
  clientSecret?: string;
  clientRegistration?: 'static' | 'cimd' | 'dcr';
  redirectUri?: string;
  scopes?: string[];
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
}

export type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  enum?: unknown[];
  const?: unknown;
  items?: JsonSchema;
  description?: string;
  title?: string;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  [key: string]: unknown;
};

/** What the transport sees of one tool call result. */
export interface McpCallResult {
  content?: Array<Record<string, unknown>>;
  structuredContent?: unknown;
  isError?: boolean;
  resultType?: string;
  [key: string]: unknown;
}
