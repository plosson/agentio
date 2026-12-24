import { required } from '../../utils/required';
import { CliError } from '../../utils/errors';
import { agentioVersion } from '../../utils/version';
import type { McpEra } from './types';

export const MODERN_PROTOCOL_VERSION = '2026-07-28';
export const LEGACY_PROTOCOL_VERSION = '2025-11-25';
/** JSON-RPC codes a modern (2026-07-28) server uses; one of them means the server is modern. */
const MODERN_ERROR_CODES = new Set([-32020, -32021, -32022]);

/** Raised for a 401: carries the WWW-Authenticate header so the caller can start the OAuth dance. */
export class McpAuthRequired extends Error {
  constructor(readonly wwwAuthenticate: string | null, readonly status: number) {
    super(status === 403 ? 'MCP server refused the request (403)' : 'MCP server requires authorization (401)');
  }
}

export interface McpTransportOptions {
  url: string;
  headers?: Record<string, string>;
  /** Called for every request; returns the bearer token to send, if any. */
  token?: () => string | undefined;
  era?: McpEra;
  protocolVersion?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** The only surface the rest of the plugin uses, so the wire client can be swapped. */
export interface McpTransport {
  readonly era: McpEra | undefined;
  readonly protocolVersion: string | undefined;
  /** Detect the era (modern first, legacy fallback) and return the server's identity when it gives one. */
  connect(): Promise<{ era: McpEra; protocolVersion: string; serverInfo?: { name?: string; title?: string }; instructions?: string }>;
  request<T = unknown>(method: string, params?: Record<string, unknown>, name?: string): Promise<T>;
  close(): Promise<void>;
}

interface RpcResponse { jsonrpc: '2.0'; id?: number | string; result?: unknown; error?: { code: number; message: string; data?: unknown } }

/** Read a JSON or SSE response body and return the JSON-RPC response with the given id. */
async function readRpc(response: Response, id: number): Promise<RpcResponse> {
  const type = response.headers.get('content-type') ?? '';
  const text = await response.text();
  if (type.includes('text/event-stream')) {
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
      if (!data) continue;
      let message: RpcResponse;
      try { message = JSON.parse(data) as RpcResponse; } catch { continue; }
      if (message.id === id && ('result' in message || 'error' in message)) return message;
      if (message && (message as { method?: string }).method === 'notifications/progress') {
        console.error('progress:', JSON.stringify((message as { params?: unknown }).params));
      }
    }
    throw new CliError('API_ERROR', 'MCP server closed the stream without a response');
  }
  try {
    return JSON.parse(text) as RpcResponse;
  } catch {
    throw new CliError('API_ERROR', `MCP server answered with something that is not JSON-RPC (HTTP ${response.status})`);
  }
}

export class HttpMcpTransport implements McpTransport {
  era: McpEra | undefined;
  protocolVersion: string | undefined;
  private sessionId: string | undefined;
  private nextId = 1;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: McpTransportOptions) {
    this.era = options.era;
    this.protocolVersion = options.protocolVersion;
    this.fetchImpl = options.fetch ?? fetch;
  }

  private meta(version: string): Record<string, unknown> {
    return {
      'io.modelcontextprotocol/protocolVersion': version,
      'io.modelcontextprotocol/clientInfo': { name: 'agentio', version: agentioVersion() },
      'io.modelcontextprotocol/clientCapabilities': {},
    };
  }

  private async post(body: Record<string, unknown>, extra: Record<string, string>): Promise<Response> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(this.options.headers ?? {}),
      ...extra,
    };
    const token = this.options.token?.();
    if (token) headers.Authorization = `Bearer ${token}`;
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
    let response: Response;
    try {
      response = await this.fetchImpl(this.options.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 60_000),
      });
    } catch (err) {
      throw new CliError('NETWORK_ERROR', `Could not reach the MCP server: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (response.status === 401 || response.status === 403) {
      const challenge = response.headers.get('www-authenticate');
      await response.body?.cancel();
      throw new McpAuthRequired(challenge, response.status);
    }
    return response;
  }

  private async modern<T>(method: string, params: Record<string, unknown>, name?: string): Promise<{ ok: true; value: T } | { ok: false; status: number; error?: RpcResponse['error'] }> {
    const id = this.nextId++;
    const version = this.protocolVersion && this.era === 'modern' ? this.protocolVersion : MODERN_PROTOCOL_VERSION;
    const response = await this.post(
      { jsonrpc: '2.0', id, method, params: { ...params, _meta: { ...(params._meta as object ?? {}), ...this.meta(version) } } },
      { 'MCP-Protocol-Version': version, 'Mcp-Method': method, ...(name ? { 'Mcp-Name': name } : {}) },
    );
    if (!response.ok) {
      let error: RpcResponse['error'];
      try { error = (JSON.parse(await response.text()) as RpcResponse).error; } catch { /* not JSON-RPC */ }
      return { ok: false, status: response.status, error };
    }
    const message = await readRpc(response, id);
    if (message.error) return { ok: false, status: 200, error: message.error };
    return { ok: true, value: message.result as T };
  }

  private async legacy<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const id = this.nextId++;
    let response = await this.post({ jsonrpc: '2.0', id, method, params }, { 'MCP-Protocol-Version': this.protocolVersion ?? LEGACY_PROTOCOL_VERSION });
    if (response.status === 404 && this.sessionId) {
      // The session expired: start a new one once.
      this.sessionId = undefined;
      await this.initializeLegacy();
      response = await this.post({ jsonrpc: '2.0', id, method, params }, { 'MCP-Protocol-Version': this.protocolVersion ?? LEGACY_PROTOCOL_VERSION });
    }
    if (!response.ok) throw new CliError('API_ERROR', `MCP server answered HTTP ${response.status} to ${method}`);
    const message = await readRpc(response, id);
    if (message.error) throw rpcError(message.error);
    return message.result as T;
  }

  private async initializeLegacy(): Promise<{ protocolVersion: string; serverInfo?: { name?: string; title?: string }; instructions?: string }> {
    const id = this.nextId++;
    const response = await this.post({
      jsonrpc: '2.0', id, method: 'initialize',
      params: { protocolVersion: LEGACY_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'agentio', version: agentioVersion() } },
    }, {});
    if (!response.ok) {
      throw new CliError('CONFIG_ERROR', `MCP server rejected initialize (HTTP ${response.status})`, 'agentio supports Streamable HTTP servers only; the deprecated HTTP+SSE transport is not supported');
    }
    const session = response.headers.get('mcp-session-id');
    if (session) this.sessionId = session;
    const message = await readRpc(response, id);
    if (message.error) throw rpcError(message.error);
    const result = message.result as { protocolVersion: string; serverInfo?: { name?: string; title?: string }; instructions?: string };
    this.era = 'legacy';
    this.protocolVersion = result.protocolVersion ?? LEGACY_PROTOCOL_VERSION;
    const ack = await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'MCP-Protocol-Version': this.protocolVersion });
    await ack.body?.cancel();
    return result;
  }

  async connect(): Promise<{ era: McpEra; protocolVersion: string; serverInfo?: { name?: string; title?: string }; instructions?: string }> {
    if (this.era === 'legacy') {
      const init = await this.initializeLegacy();
      return { era: 'legacy', protocolVersion: required(this.protocolVersion), serverInfo: init.serverInfo, instructions: init.instructions };
    }
    let attempt = await this.modern<{ supportedVersions?: string[]; serverInfo?: { name?: string; title?: string }; instructions?: string }>('server/discover', {});
    if (!attempt.ok && attempt.error && MODERN_ERROR_CODES.has(attempt.error.code)) {
      // Modern server that wants another version: take one it lists.
      const supported = (attempt.error.data as { supported?: string[] } | undefined)?.supported ?? [];
      if (supported.length > 0) {
        this.era = 'modern';
        this.protocolVersion = supported[0];
        attempt = await this.modern('server/discover', {});
      }
    }
    if (attempt.ok) {
      this.era = 'modern';
      const versions = attempt.value.supportedVersions;
      this.protocolVersion = versions?.includes(MODERN_PROTOCOL_VERSION) || !versions?.length ? (this.protocolVersion ?? MODERN_PROTOCOL_VERSION) : versions[0];
      return { era: 'modern', protocolVersion: this.protocolVersion, serverInfo: attempt.value.serverInfo, instructions: attempt.value.instructions };
    }
    // Anything else is a legacy server.
    const init = await this.initializeLegacy();
    return { era: 'legacy', protocolVersion: required(this.protocolVersion), serverInfo: init.serverInfo, instructions: init.instructions };
  }

  async request<T = unknown>(method: string, params: Record<string, unknown> = {}, name?: string): Promise<T> {
    if (!this.era) await this.connect();
    if (this.era === 'legacy') {
      if (!this.sessionId && this.protocolVersion === undefined) await this.initializeLegacy();
      return this.legacy<T>(method, params);
    }
    const result = await this.modern<T>(method, params, name);
    if (result.ok) return result.value;
    if (result.error) throw rpcError(result.error);
    throw new CliError('API_ERROR', `MCP server answered HTTP ${result.status} to ${method}`);
  }

  async close(): Promise<void> {
    if (!this.sessionId) return;
    const headers: Record<string, string> = { 'Mcp-Session-Id': this.sessionId, ...(this.options.headers ?? {}) };
    const token = this.options.token?.();
    if (token) headers.Authorization = `Bearer ${token}`;
    try {
      const response = await this.fetchImpl(this.options.url, { method: 'DELETE', headers, signal: AbortSignal.timeout(5_000) });
      await response.body?.cancel();
    } catch { /* best effort */ }
    this.sessionId = undefined;
  }
}

export function rpcError(error: { code: number; message: string }): CliError {
  if (error.code === -32602) return new CliError('INVALID_PARAMS', `MCP server: ${error.message}`);
  if (error.code === -32601) return new CliError('NOT_FOUND', `MCP server: ${error.message}`, 'If the server changed its tools, run: agentio mcp profile refresh <cmd>');
  return new CliError('API_ERROR', `MCP server error ${error.code}: ${error.message}`);
}

/** List every tool, following nextCursor. */
export async function listAllTools(transport: McpTransport): Promise<{ tools: Array<Record<string, unknown>>; ttlMs?: number }> {
  const tools: Array<Record<string, unknown>> = [];
  let cursor: string | undefined;
  let ttlMs: number | undefined;
  for (let page = 0; page < 100; page++) {
    const result = await transport.request<{ tools?: Array<Record<string, unknown>>; nextCursor?: string; ttlMs?: number }>('tools/list', cursor ? { cursor } : {});
    tools.push(...(result.tools ?? []));
    if (typeof result.ttlMs === 'number') ttlMs = result.ttlMs;
    if (!result.nextCursor) break;
    cursor = result.nextCursor;
  }
  return { tools, ttlMs };
}
