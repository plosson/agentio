import { required } from '../../../src/utils/required';
import { createHash } from 'node:crypto';

export const TOOLS = [
  {
    name: 'echoText',
    description: 'Echo text back',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, count: { type: 'integer' }, mode: { type: 'string', enum: ['plain', 'loud'] }, json: { type: 'boolean' } }, required: ['text'] },
    annotations: { readOnlyHint: true },
  },
  { name: 'delete_item', description: 'Delete an item', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
];

function call(params: { _meta?: Record<string, unknown>; name: string; arguments?: Record<string, unknown> }) {
  if (params.name === 'echoText') {
    const a = params.arguments ?? {};
    let text = String(a.text).repeat(Number(a.count ?? 1));
    if (a.mode === 'loud') text = text.toUpperCase();
    return { content: [{ type: 'text', text }], structuredContent: { text, json: a.json ?? null } };
  }
  if (params.name === 'delete_item') return { content: [{ type: 'text', text: `deleted ${String(params.arguments?.id)}` }] };
  return { content: [{ type: 'text', text: 'no such tool' }], isError: true };
}

export interface MockState { modernMeta: number; legacySessions: Set<string>; deletes: number; tokens: number; refreshes: number; registrations: number; lastResource?: string }

export function startMock() {
  const state: MockState = { modernMeta: 0, legacySessions: new Set(), deletes: 0, tokens: 0, refreshes: 0, registrations: 0 };
  const challenges = new Map<string, string>();
  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    port: 0,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const base: string = `http://localhost:${server.port}`;
      const json = (body: unknown, init: ResponseInit = {}) => Response.json(body, init);
      // Modern era: stateless, server/discover.
      if (url.pathname === '/modern/mcp') {
        const msg = await req.json() as { id: number; method: string; params: { _meta?: Record<string, unknown>; name: string; arguments?: Record<string, unknown> } };
        if (req.headers.get('mcp-protocol-version') !== '2026-07-28' || !msg.params?._meta?.['io.modelcontextprotocol/protocolVersion']) {
          return json({ jsonrpc: '2.0', id: msg.id, error: { code: -32022, message: 'unsupported', data: { supported: ['2026-07-28'] } } }, { status: 400 });
        }
        state.modernMeta++;
        if (req.headers.get('authorization') !== 'Bearer secret-token') return new Response('nope', { status: 401, headers: { 'WWW-Authenticate': 'Bearer error="invalid_token"' } });
        if (msg.method === 'server/discover') return json({ jsonrpc: '2.0', id: msg.id, result: { supportedVersions: ['2026-07-28'], serverInfo: { name: 'mock-modern' }, capabilities: { tools: {} } } });
        if (msg.method === 'tools/list') return json({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
        if (msg.method === 'tools/call') {
          if (req.headers.get('mcp-name') !== msg.params.name) return json({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Mcp-Name mismatch' } });
          return json({ jsonrpc: '2.0', id: msg.id, result: call(msg.params) });
        }
        return json({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no method' } });
      }
      // Legacy era: initialize + Mcp-Session-Id, SSE answers.
      if (url.pathname === '/legacy/mcp' || url.pathname === '/oauth/mcp') {
        if (url.pathname === '/oauth/mcp') {
          const auth = req.headers.get('authorization');
          if (auth !== 'Bearer at-1' && auth !== 'Bearer at-2') {
            return new Response('', { status: 401, headers: { 'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/oauth/mcp", scope="tools:read"` } });
          }
        }
        if (req.method === 'DELETE') { state.deletes++; state.legacySessions.delete(req.headers.get('mcp-session-id') ?? ''); return new Response(null, { status: 200 }); }
        const msg = await req.json() as { id?: number; method: string; params: { _meta?: Record<string, unknown>; name: string; arguments?: Record<string, unknown> } };
        if (msg.method === 'initialize') {
          const session = crypto.randomUUID();
          state.legacySessions.add(session);
          return json({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25', serverInfo: { name: 'mock-legacy' }, capabilities: { tools: {} } } }, { headers: { 'Mcp-Session-Id': session } });
        }
        const session = req.headers.get('mcp-session-id');
        if (!session || !state.legacySessions.has(session)) return new Response('Bad Request: no session', { status: 400 });
        if (msg.method === 'notifications/initialized') return new Response(null, { status: 202 });
        let result: unknown;
        if (msg.method === 'tools/list') result = { tools: TOOLS };
        else if (msg.method === 'tools/call') result = call(msg.params);
        else return json({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'no method' } });
        const sse = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`;
        return new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } });
      }
      // OAuth 2.1 authorization server.
      if (url.pathname === '/.well-known/oauth-protected-resource/oauth/mcp') return json({ resource: `${base}/oauth/mcp`, authorization_servers: [base] });
      if (url.pathname === '/.well-known/oauth-authorization-server') {
        return json({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true });
      }
      if (url.pathname === '/register') {
        const body = await req.json() as { redirect_uris: string[]; token_endpoint_auth_method: string; application_type: string };
        if (body.token_endpoint_auth_method !== 'none' || body.application_type !== 'native') return json({ error: 'invalid_client_metadata' }, { status: 400 });
        state.registrations++;
        return json({ client_id: 'dyn-client', redirect_uris: body.redirect_uris }, { status: 201 });
      }
      if (url.pathname === '/authorize') {
        const p = url.searchParams;
        if (p.get('code_challenge_method') !== 'S256' || p.get('client_id') !== 'dyn-client' || p.get('resource') !== `${base}/oauth/mcp`) return new Response('bad authorize', { status: 400 });
        challenges.set('code-1', required(p.get('code_challenge')));
        const back = new URL(required(p.get('redirect_uri')));
        back.searchParams.set('code', 'code-1');
        back.searchParams.set('state', required(p.get('state')));
        back.searchParams.set('iss', base);
        return Response.redirect(back.href, 302);
      }
      if (url.pathname === '/token') {
        const form = new URLSearchParams(await req.text());
        state.lastResource = form.get('resource') ?? undefined;
        if (form.get('resource') !== `${base}/oauth/mcp`) return json({ error: 'invalid_target' }, { status: 400 });
        if (form.get('grant_type') === 'authorization_code') {
          const expected = challenges.get(form.get('code') ?? '');
          const actual = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
          if (!expected || expected !== actual) return json({ error: 'invalid_grant' }, { status: 400 });
          state.tokens++;
          return json({ access_token: 'at-1', token_type: 'Bearer', expires_in: 1, refresh_token: 'rt-1' });
        }
        if (form.get('grant_type') === 'refresh_token' && form.get('refresh_token') === 'rt-1') {
          state.refreshes++;
          return json({ access_token: 'at-2', token_type: 'Bearer', expires_in: 3600, refresh_token: 'rt-2' });
        }
        return json({ error: 'invalid_grant' }, { status: 400 });
      }
      return new Response('not found', { status: 404 });
    },
  });
  return { server, state, base: `http://localhost:${server.port}` };
}
