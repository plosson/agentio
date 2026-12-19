import { saveMcpDefinition } from '../../config/config-manager';
import { CliError } from '../../utils/errors';
import { enforceWriteAccess } from '../../utils/read-only';
import type { AgentioPlugin, CommandSpec, OptionSpec, RunContext, SetupContext, SetupOptions, SetupResult } from '../../plugin-sdk';
import { buildCatalog, diffCatalog, effectiveAccess, hashTools } from './catalog';
import { bindFlags, optionSpecs, toolArguments } from './flags';
import { parseWwwAuthenticate, refreshOAuth, runOAuth } from './oauth';
import { HttpMcpTransport, listAllTools, McpAuthRequired, type McpTransport } from './transport';
import type { McpCallResult, McpCredentials, McpServerEntry, McpTool } from './types';

/** How a profile signs in to an MCP server: on `mcp add`, which creates the server's command, and on `<cmd> profile add`. */
export const MCP_SIGN_IN_OPTIONS: readonly OptionSpec[] = [
  { flags: '--bearer <token>', description: 'Static bearer token instead of OAuth' },
  { flags: '--header <name:value>', description: 'Extra request header (repeatable)', repeatable: true },
  { flags: '--allow-tool <name>', description: 'Treat this tool as read for a read-only profile (repeatable)', repeatable: true },
  { flags: '--client-id <id>', description: 'Pre-registered OAuth client id' },
  { flags: '--client-secret <secret>', description: 'Its secret, for a confidential client' },
  { flags: '--scope <scopes>', description: 'OAuth scopes to request (space separated)' },
  { flags: '--auth-server <issuer>', description: 'Authorization server to use when the server lists several' },
];

export interface McpSetupOptions extends SetupOptions {
  url?: string;
  bearer?: string;
  header?: string[];
  clientId?: string;
  clientSecret?: string;
  scope?: string;
  allowTool?: string[];
  authServer?: string;
  /** For tests: the fetch every request goes through. */
  fetchImpl?: typeof fetch;
}

export function parseHeaders(values: readonly string[] = []): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const value of values) {
    const index = value.indexOf(':');
    if (index <= 0) throw new CliError('INVALID_PARAMS', 'Header must look like "Name: value": ' + value);
    headers[value.slice(0, index).trim()] = value.slice(index + 1).trim();
  }
  return headers;
}

export function transportFor(url: string, creds: McpCredentials, entry?: McpServerEntry, fetchImpl?: typeof fetch): McpTransport {
  const headers = { ...(creds.headers ?? {}) };
  if (creds.auth === 'bearer' && creds.bearerToken) headers.Authorization = 'Bearer ' + creds.bearerToken;
  return new HttpMcpTransport({
    url,
    headers,
    token: creds.auth === 'oauth' ? () => creds.accessToken : undefined,
    era: entry?.era?.kind,
    protocolVersion: entry?.era?.protocolVersion,
    fetch: fetchImpl,
  });
}

/** Connect, list every tool and store the catalog under config.mcp[cmd]. */
export async function fetchCatalog(cmd: string, url: string, creds: McpCredentials, profile: string, options: { accept?: boolean; fetchImpl?: typeof fetch; displayName?: string } = {}): Promise<{ entry: McpServerEntry; diff?: ReturnType<typeof diffCatalog> }> {
  const transport = transportFor(url, creds, undefined, options.fetchImpl);
  try {
    const info = await transport.connect();
    const { tools: raw, ttlMs } = await listAllTools(transport);
    return await saveMcpDefinition(cmd, (current) => {
      const previous = current?.url === url ? current.catalog.tools : undefined;
      const tools = buildCatalog(raw, { previous, accept: options.accept });
      const entry: McpServerEntry = {
        v: 1,
        url,
        displayName: options.displayName ?? current?.displayName ?? info.serverInfo?.title ?? info.serverInfo?.name ?? cmd,
        era: { kind: transport.era!, protocolVersion: transport.protocolVersion!, checkedAt: new Date().toISOString() },
        catalog: { fetchedAt: new Date().toISOString(), fromProfile: profile, hash: hashTools(raw), ttlMs, instructions: info.instructions, tools },
      };
      return { entry, result: { entry, diff: previous ? diffCatalog(previous, tools) : undefined } };
    });
  } finally {
    await transport.close().catch(() => undefined);
  }
}

async function probe(url: string, creds: McpCredentials, fetchImpl?: typeof fetch): Promise<McpAuthRequired | null> {
  const transport = transportFor(url, creds, undefined, fetchImpl);
  try {
    await transport.connect();
    return null;
  } catch (err) {
    if (err instanceof McpAuthRequired) return err;
    throw err;
  } finally {
    await transport.close().catch(() => undefined);
  }
}

/** Sign in to the server: bearer, headers, public, or the OAuth dance a 401 asks for. */
export async function setupMcp(cmd: string, options: McpSetupOptions, context: SetupContext, stored?: McpCredentials | null, existing?: McpServerEntry): Promise<SetupResult<McpCredentials>> {
  const url = options.url ?? existing?.url;
  if (!url) throw new CliError('CONFIG_ERROR', 'No URL for MCP command ' + cmd, 'Run: agentio mcp add ' + cmd + ' <url>');
  const headers = { ...(stored?.headers ?? {}), ...parseHeaders(options.header) };
  const allowTools = options.allowTool ?? stored?.allowTools;
  let creds: McpCredentials;
  if (options.bearer) {
    creds = { v: 1, auth: 'bearer', bearerToken: options.bearer, headers, allowTools };
  } else {
    creds = { v: 1, auth: Object.keys(headers).length > 0 ? 'headers' : 'none', headers, allowTools };
    const challenge = await probe(url, creds, options.fetchImpl);
    if (challenge) {
      if (challenge.status === 403 && Object.keys(headers).length > 0) throw new CliError('PERMISSION_DENIED', 'The MCP server refused these headers (403)');
      context.log('The server asks for authorization; starting OAuth sign-in.');
      creds = await runOAuth({
        serverUrl: url,
        challenge: parseWwwAuthenticate(challenge.wwwAuthenticate),
        context,
        staticClient: options.clientId ? { id: options.clientId, secret: options.clientSecret } : undefined,
        scope: options.scope,
        stored,
        authServer: options.authServer,
        fetchImpl: options.fetchImpl,
      });
      creds.headers = headers;
      creds.allowTools = allowTools;
    }
  }
  const profile = typeof options.profile === 'string' ? options.profile : 'default';
  const { entry } = await fetchCatalog(cmd, url, creds, profile, { fetchImpl: options.fetchImpl, accept: true });
  const reads = entry.catalog.tools.filter((tool) => effectiveAccess(tool, allowTools) === 'read').length;
  return {
    credentials: creds,
    suggestedProfileName: 'default',
    info: entry.displayName + ': ' + entry.catalog.tools.length + ' tools (' + reads + ' read), ' + (entry.era?.kind ?? '') + ' protocol ' + (entry.era?.protocolVersion ?? '') + ', auth ' + creds.auth,
  };
}

export function renderResult(value: unknown): string {
  const result = value as McpCallResult;
  const parts: string[] = [];
  for (const item of result.content ?? []) {
    if (item.type === 'text') parts.push(String(item.text));
    else if (item.type === 'resource_link') parts.push(String(item.uri));
    else if (item.type === 'resource') parts.push(JSON.stringify(item.resource));
    else parts.push('[' + String(item.type) + (item.mimeType ? ' ' + String(item.mimeType) : '') + ']');
  }
  if (parts.length === 0 && result.structuredContent !== undefined) return JSON.stringify(result.structuredContent, null, 2);
  return parts.join('\n');
}

async function callTool(cmd: string, entry: McpServerEntry, tool: { name: string }, args: Record<string, unknown>, context: RunContext<McpCredentials>, options: Record<string, unknown>): Promise<unknown> {
  const transport = transportFor(entry.url, context.credentials, entry);
  try {
    await transport.connect();
    const result = await transport.request('tools/call', { name: tool.name, arguments: args }, tool.name) as McpCallResult;
    if (result.isError) throw new CliError('API_ERROR', renderResult(result) || 'Tool ' + tool.name + ' failed');
    if (options.raw) return { __raw: result };
    if (options.json) return result.structuredContent ?? result;
    return result;
  } catch (err) {
    if (err instanceof McpAuthRequired) {
      throw new CliError(err.status === 403 ? 'PERMISSION_DENIED' : 'AUTH_EXPIRED', err.message, 'Run: agentio profile reauth ' + cmd);
    }
    throw err;
  } finally {
    await transport.close().catch(() => undefined);
  }
}

function toolCommand(cmd: string, entry: McpServerEntry, tool: McpTool): CommandSpec<McpCredentials> {
  const bindings = bindFlags(tool.inputSchema);
  const first = (tool.description ?? tool.title ?? tool.name).split('\n')[0].trim();
  const example = 'agentio ' + cmd + ' ' + tool.slug + bindings.filter((b) => b.required).map((b) => ' --' + b.flag + ' <' + b.property + '>').join('');
  return {
    path: tool.slug,
    description: (tool.held ? '[held] ' : tool.access === 'read' ? '' : '[write] ') + first,
    options: [
      ...optionSpecs(bindings),
      { flags: '--input-json <json>', description: 'All arguments as a JSON object, or @file (flags win)' },
      { flags: '--raw', description: 'Print the whole MCP result' },
    ],
    input: 'json',
    examples: [example],
    async run(input, context) {
      if (effectiveAccess(tool, context.credentials.allowTools) === 'write') await enforceWriteAccess(cmd, context.profile, tool.slug);
      const base = input.stdin && typeof input.stdin === 'object' ? input.stdin : undefined;
      return callTool(cmd, entry, tool, toolArguments(bindings, input.options, base), context, input.options);
    },
    format: (value) => (value && typeof value === 'object' && '__raw' in value) ? JSON.stringify((value as { __raw: unknown }).__raw, null, 2) : renderResult(value),
  };
}

/** One server under one command name, with a subcommand per tool. */
export function createMcpPlugin(cmd: string, entry: McpServerEntry): AgentioPlugin<McpCredentials> {
  const tools = entry.catalog.tools;
  const commands: CommandSpec<McpCredentials>[] = [
    {
      path: 'tools',
      description: 'List this server\'s tools with their access',
      access: 'read',
      examples: ['agentio ' + cmd + ' tools'],
      async run(_input, context) {
        return tools.map((tool) => ({ name: tool.name, command: tool.slug, access: effectiveAccess(tool, context.credentials.allowTools), held: tool.held ?? false, description: tool.description?.split('\n')[0] }));
      },
      format: (value) => (value as Array<{ command: string; access: string; held: boolean; description?: string }>)
        .map((t) => t.command.padEnd(28) + (t.held ? 'held ' : t.access.padEnd(5)) + ' ' + (t.description ?? '')).join('\n'),
    },
    {
      path: 'call',
      description: 'Call a tool by its exact name with JSON arguments',
      arguments: [{ name: 'tool', description: 'Exact tool name', required: true }],
      options: [{ flags: '--input-json <json>', description: 'Arguments as a JSON object, or @file' }, { flags: '--raw', description: 'Print the whole MCP result' }],
      input: 'json',
      examples: ['agentio ' + cmd + ' call ' + (tools[0]?.name ?? 'tool_name') + ' --input-json \'{}\''],
      async run(input, context) {
        const name = String(input.args.tool);
        const tool = tools.find((t) => t.name === name || t.slug === name);
        if (!tool) throw new CliError('NOT_FOUND', 'Unknown tool ' + name, 'Run: agentio ' + cmd + ' refresh');
        if (effectiveAccess(tool, context.credentials.allowTools) === 'write') await enforceWriteAccess(cmd, context.profile, 'call ' + name);
        const base = input.stdin && typeof input.stdin === 'object' ? input.stdin : undefined;
        return callTool(cmd, entry, tool, toolArguments([], input.options, base), context, input.options);
      },
      format: (value) => (value && typeof value === 'object' && '__raw' in value) ? JSON.stringify((value as { __raw: unknown }).__raw, null, 2) : renderResult(value),
    },
    {
      path: 'refresh',
      description: 'Fetch the tool list again; tools newly claiming read-only stay held until --accept-changes',
      access: 'read',
      options: [{ flags: '--accept-changes', description: 'Accept every change, releasing held tools' }],
      examples: ['agentio ' + cmd + ' refresh', 'agentio ' + cmd + ' refresh --accept-changes'],
      async run(input, context) {
        const { entry: next, diff } = await fetchCatalog(cmd, entry.url, context.credentials, context.profile, { accept: input.options.acceptChanges === true });
        return { tools: next.catalog.tools.length, ...(diff ?? { added: [], removed: [], changed: [], held: [] }) };
      },
      format: (value) => {
        const v = value as { tools: number; added: string[]; removed: string[]; changed: string[]; held: string[] };
        const lines = [v.tools + ' tools'];
        if (v.added.length) lines.push('added: ' + v.added.join(', '));
        if (v.removed.length) lines.push('removed: ' + v.removed.join(', '));
        if (v.changed.length) lines.push('changed: ' + v.changed.join(', '));
        if (v.held.length) lines.push('held as write until --accept-changes: ' + v.held.join(', '));
        return lines.join('\n');
      },
    },
    ...tools.map((tool) => toolCommand(cmd, entry, tool)),
  ];
  return {
    apiVersion: 1,
    id: cmd,
    displayName: entry.displayName,
    description: 'MCP server ' + entry.displayName + ' (' + entry.url + ')',
    profile: {
      browserSignIn: true,
      addOptions: MCP_SIGN_IN_OPTIONS,
      setup: (options, context) => setupMcp(cmd, options as McpSetupOptions, context, null, entry),
      reauthenticate: async (credentials, profileName, context) => (await setupMcp(cmd, { profile: profileName }, context, credentials, entry)).credentials,
      async validate(context) {
        const transport = transportFor(entry.url, context.credentials, entry);
        try {
          await transport.connect();
          const { tools: raw } = await listAllTools(transport);
          return { valid: true, info: raw.length + ' tools' };
        } catch (err) {
          return { valid: false, error: err instanceof Error ? err.message : String(err) };
        } finally {
          await transport.close().catch(() => undefined);
        }
      },
      refresh: {
        // What would let a remote machine refresh on its own. The access and bearer tokens are what it calls with.
        secretFields: ['refreshToken', 'clientSecret'],
        applies: (credentials: unknown): credentials is McpCredentials => typeof credentials === 'object' && credentials !== null && (credentials as McpCredentials).auth === 'oauth',
        isStale: (credentials, now, bufferMs) => credentials.expiresAt !== undefined && credentials.expiresAt - bufferMs <= now && !!credentials.refreshToken,
        run: (credentials) => refreshOAuth(credentials),
      },
    },
    commands,
  };
}
