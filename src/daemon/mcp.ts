import { getPluginRegistry } from '../plugins/registry';
import { json } from './http';
import { installGuide, requestOrigin } from './install-guide';

/** MCP protocol versions this endpoint speaks, newest first; the first is the fallback. */
export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;

export const INSTALL_TOOL_NAME = 'install_agentio';

/** The endpoint's one tool. It reads nothing and changes nothing: it returns the install guide. */
export const INSTALL_TOOL = {
  name: INSTALL_TOOL_NAME,
  title: 'Install agentio',
  description: 'How to install the agentio CLI on this machine and connect it to this hub. Call it when `agentio --version` fails.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
} as const;

/** Claude Code truncates server instructions at about this length (observed 2026-12-02). */
export const MCP_INSTRUCTIONS_MAX_CHARS = 4096;

/**
 * What the model reads at `initialize`: agentio exists, what it covers, and that the CLI does
 * the work. Built from the active plugin registry so a new service needs no edit here. Generic
 * on purpose: the endpoint is public, so nothing from the vault goes in.
 */
export function mcpInstructions(): string {
  const services = getPluginRegistry().plugins
    .map((plugin) => `- ${plugin.id} (${plugin.displayName})`)
    .join('\n');
  return `agentio is a command-line tool that can give you access to the user's accounts on the services below. Their credentials stay in an encrypted vault; you use them through named profiles.

Always use the \`agentio\` CLI, from a shell, to work with these services. This MCP server has no tool for them: it exists only so you know agentio is available.

- \`agentio status\` lists the profiles you may use.
- \`agentio skill <service>\` (for example \`agentio skill gmail\`) or \`agentio <service> --help\` lists a service's commands.
- If \`agentio --version\` fails, or \`agentio status\` says no vault is configured, call the \`${INSTALL_TOOL_NAME}\` tool and follow its steps: it installs agentio if needed and connects this machine to the hub. Do not run \`agentio vault init\`.

Services (\`agentio skill <service>\` describes each):
${services}
`;
}

/** The client's version when this endpoint speaks it, else the newest one it does. */
export function negotiateVersion(requested: unknown): string {
  return typeof requested === 'string' && (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
    ? requested
    : MCP_PROTOCOL_VERSIONS[0];
}

/** A request larger than this is refused unread: every real MCP request is a few hundred bytes. */
export const MCP_MAX_BODY_BYTES = 65_536;

type RpcId = string | number;

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isId = (value: unknown): value is RpcId =>
  typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));

/** The request's id when it is usable in a reply, else null, as JSON-RPC asks. */
const idOf = (message: unknown): RpcId | null => (isObject(message) && isId(message.id) ? message.id : null);

const result = (id: RpcId, value: unknown): Response => json({ jsonrpc: '2.0', id, result: value });

const failure = (id: RpcId | null, code: number, message: string, status = 200): Response =>
  json({ jsonrpc: '2.0', id, error: { code, message } }, status);

/** Notifications and client responses are acknowledged with no body. */
const accepted = (): Response => new Response(null, { status: 202 });

/**
 * POST /mcp: MCP over Streamable HTTP, stateless, JSON responses only. Public like
 * /install.md: it holds no secret, and answers while the vault is locked.
 */
export async function handleMcp(request: Request, version: string): Promise<Response> {
  const origin = requestOrigin(request);
  if (!origin) return new Response('Bad host\n', { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  // Refuses cross-origin browser requests. Not a DNS-rebinding defence (that needs a host allowlist), but the content is public, so rebinding exposes nothing.
  const from = request.headers.get('origin');
  if (from !== null && from !== origin) return json({ error: 'Origin not allowed', code: 'PERMISSION_DENIED' }, 403);
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });

  if (Number(request.headers.get('content-length') ?? 0) > MCP_MAX_BODY_BYTES) {
    return failure(null, INVALID_REQUEST, 'Request too large', 413);
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > MCP_MAX_BODY_BYTES) return failure(null, INVALID_REQUEST, 'Request too large', 413);

  let message: unknown;
  try {
    message = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return failure(null, PARSE_ERROR, 'Parse error', 400);
  }
  if (Array.isArray(message)) return failure(null, INVALID_REQUEST, 'Batches are not supported', 400);
  if (!isObject(message) || message.jsonrpc !== '2.0') return failure(idOf(message), INVALID_REQUEST, 'Invalid Request', 400);
  // A response to a request this server never sends: nothing to answer.
  if (!('method' in message) && ('result' in message || 'error' in message)) return accepted();
  if (typeof message.method !== 'string' || ('params' in message && !isObject(message.params))) {
    return failure(idOf(message), INVALID_REQUEST, 'Invalid Request', 400);
  }
  if (!('id' in message)) return accepted();
  if (!isId(message.id)) return failure(null, INVALID_REQUEST, 'Invalid Request', 400);

  const id = message.id;
  const params = isObject(message.params) ? message.params : {};
  switch (message.method) {
    case 'initialize':
      return result(id, {
        protocolVersion: negotiateVersion(params.protocolVersion),
        capabilities: { tools: {} },
        serverInfo: {
          name: 'agentio',
          version,
          // PNG is what icon-drawing clients must support; SVG only should.
          icons: [
            { src: `${origin}/ui/icon.png`, mimeType: 'image/png', sizes: ['256x256'] },
            { src: `${origin}/ui/icon.svg`, mimeType: 'image/svg+xml', sizes: ['any'] },
          ],
        },
        instructions: mcpInstructions(),
      });
    case 'ping':
      return result(id, {});
    case 'tools/list':
      return result(id, { tools: [INSTALL_TOOL] });
    case 'tools/call':
      if (params.name !== INSTALL_TOOL_NAME) {
        // Only a string is echoed: String() on an arbitrary object can throw.
        const name = typeof params.name === 'string' ? `: ${params.name}` : '';
        return failure(id, INVALID_PARAMS, `Unknown tool${name}`);
      }
      return result(id, { content: [{ type: 'text', text: installGuide(origin) }] });
    default:
      return failure(id, METHOD_NOT_FOUND, `Method not found: ${message.method}`);
  }
}
