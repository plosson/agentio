/** Public, types-only contract for independently packaged Agentio plugins. */

export type PluginErrorCode =
  | 'AUTH_FAILED'
  | 'AUTH_EXPIRED'
  | 'TOKEN_EXPIRED'
  | 'PROFILE_NOT_FOUND'
  | 'INVALID_PARAMS'
  | 'API_ERROR'
  | 'NETWORK_ERROR'
  | 'PERMISSION_DENIED'
  | 'READ_ONLY_PROFILE'
  | 'PREMIUM_REQUIRED'
  | 'NO_ACTIVE_DEVICE'
  | 'RATE_LIMITED'
  | 'QUOTA_EXCEEDED'
  | 'NOT_FOUND'
  | 'CONFIG_ERROR';

export interface ValidationResult {
  valid: boolean;
  info?: string;
  error?: string;
}

export interface SetupOptions {
  profile?: string;
  readOnly?: boolean;
  [name: string]: unknown;
}

export interface SetupResult<Credentials extends object> {
  credentials: Credentials;
  suggestedProfileName: string;
  info?: string;
}

/**
 * How a setup value is asked for and checked. A `url` value without a scheme is completed with
 * `https://`, and the completed value is what setup receives.
 */
export type InputKind = 'text' | 'secret' | 'url' | 'email' | 'file' | 'choice';

export interface InputChoice {
  value: string;
  label: string;
}

/** One question setup asks, and how its answer is checked. */
export interface InputSpec {
  label: string;
  kind: InputKind;
  /** Default true. An optional value may be answered with ''. */
  required?: boolean;
  default?: string;
  help?: string;
  /** For `choice` only. */
  choices?: readonly InputChoice[];
}

export interface OAuthSetupOptions {
  serviceName: string;
  expectedState?: string;
  /** Build the provider URL after the host has reserved a localhost callback URI. */
  authorizationUrl(redirectUri: string): string;
  /** A fixed callback port, for providers that registered one. */
  port?: number;
  /** The callback's host, for providers that registered one other than `localhost` (Spotify: 127.0.0.1). */
  host?: string;
  /** The callback's path, for providers that registered one other than `/callback` (OpenAI: /auth/callback). */
  path?: string;
}

export interface OAuthSetupResult {
  code: string;
  state?: string;
  redirectUri: string;
  /** RFC 9207 issuer, when the authorization server sent one. */
  iss?: string;
}

export interface SetupContext {
  /** Ask one question in the terminal; the answer is checked against its spec. */
  ask(spec: InputSpec): Promise<string>;
  prompt(question: string, options?: { secret?: boolean }): Promise<string>;
  confirm(question: string): Promise<boolean>;
  log(...parts: unknown[]): void;
  openUrl(url: string): boolean;
  oauth(options: OAuthSetupOptions): Promise<OAuthSetupResult>;
  fail(code: PluginErrorCode, message: string, suggestion?: string): never;
  fetch: typeof fetch;
  /** Run a program attached to the user's terminal (its screen and keyboard), resolving to its exit code. */
  runInTerminal(command: readonly string[]): Promise<number>;
}

export interface RunContext<Credentials extends object = Record<string, unknown>> {
  readonly credentials: Credentials;
  readonly profile: string;
  readonly signal: AbortSignal;
  readonly fetch: typeof fetch;
  log(...parts: unknown[]): void;
  fail(code: PluginErrorCode, message: string, suggestion?: string): never;
}

export interface ArgumentSpec {
  name: string;
  description: string;
  required?: boolean;
  variadic?: boolean;
}

export interface OptionSpec {
  flags: string;
  description: string;
  defaultValue?: string | boolean;
  /** The flag may be given more than once; its value is then the list of every value given. */
  repeatable?: boolean;
}

export interface CommandInput {
  args: Record<string, string | string[] | undefined>;
  options: Record<string, unknown>;
  stdin?: string | Record<string, unknown>;
}

export interface CommandSpec<Credentials extends object = Record<string, unknown>> {
  /** Nested path below the plugin id, for example `issues list`. */
  path: string;
  description: string;
  arguments?: readonly ArgumentSpec[];
  options?: readonly OptionSpec[];
  input?: 'none' | 'text' | 'json';
  access?: 'read' | 'write';
  examples: readonly string[];
  run(input: CommandInput, context: RunContext<Credentials>): Promise<unknown>;
  /** Human rendering. Without it the host prints JSON. */
  format?(value: unknown): string;
}

export interface RefreshSpec<Credentials extends object> {
  readonly secretFields: readonly Extract<keyof Credentials, string>[];
  applies(credentials: unknown): credentials is Credentials;
  isStale(credentials: Credentials, now: number, bufferMs: number): boolean;
  run(credentials: Credentials): Promise<Credentials>;
}

export interface ProfileSpec<Credentials extends object> {
  setup(options: SetupOptions, context: SetupContext): Promise<SetupResult<Credentials>>;
  validate(context: RunContext<Credentials>): Promise<ValidationResult>;
  reauthenticate?(credentials: Credentials | null, profileName: string, context: SetupContext): Promise<Credentials>;
  refresh?: RefreshSpec<Credentials>;
  /** Sign-in opens a browser: the host adds `--no-browser` to `profile add` and `profile reauth`, which prints the URL and accepts a pasted redirect instead. */
  browserSignIn?: boolean;
  /** Extra flags for `profile add`, handed to `setup` under their camel-case names. */
  addOptions?: readonly OptionSpec[];
}

export interface AgentioPlugin<Credentials extends object = Record<string, unknown>> {
  readonly apiVersion: 1;
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly brand?: { color?: string; iconPath?: string };
  readonly profile?: ProfileSpec<Credentials>;
  readonly commands: readonly CommandSpec<Credentials>[];
}
