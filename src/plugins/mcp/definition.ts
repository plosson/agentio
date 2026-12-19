import { CliError } from '../../utils/errors';
import type { McpServerEntry, McpTool, McpToolAnnotations } from './types';

/** Past these, a definition is not a real server's: refuse rather than store it. */
export const MAX_DEFINITION_BYTES = 2 * 1024 * 1024;
export const MAX_TOOLS = 2000;

const SLUG = /^[a-z][a-z0-9-]*$/;

/** MCP servers are reached over https; plain http only on this machine. */
export function checkMcpUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CliError('INVALID_PARAMS', 'Not a URL: ' + url);
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname))) {
    throw new CliError('INVALID_PARAMS', 'MCP servers must use https (http only for localhost)');
  }
}

const bad = (what: string) => new CliError('INVALID_PARAMS', 'Invalid MCP definition: ' + what);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function text(value: unknown, what: string, max: number, { empty = false } = {}): string {
  if (typeof value !== 'string' || value.length > max || (!empty && value.trim() === '')) throw bad(what);
  return value;
}

function optionalText(value: unknown, what: string, max: number): string | undefined {
  return value === undefined ? undefined : text(value, what, max, { empty: true });
}

function annotations(value: unknown, where: string): McpToolAnnotations | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw bad(where + ' annotations');
  const out: McpToolAnnotations = {};
  for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
    if (value[hint] === undefined) continue;
    if (typeof value[hint] !== 'boolean') throw bad(where + ' ' + hint);
    out[hint] = value[hint];
  }
  const title = optionalText(value.title, where + ' annotation title', 256);
  if (title !== undefined) out.title = title;
  return out;
}

function tool(value: unknown, index: number): McpTool {
  const where = 'tool ' + index;
  if (!isObject(value)) throw bad(where);
  if (value.access !== 'read' && value.access !== 'write') throw bad(where + ' access');
  if (value.held !== undefined && typeof value.held !== 'boolean') throw bad(where + ' held');
  if (!isObject(value.inputSchema)) throw bad(where + ' inputSchema');
  if (value.outputSchema !== undefined && !isObject(value.outputSchema)) throw bad(where + ' outputSchema');
  const slug = text(value.slug, where + ' slug', 64);
  if (!SLUG.test(slug)) throw bad(where + ' slug');
  const out: McpTool = { name: text(value.name, where + ' name', 256), slug, inputSchema: value.inputSchema, access: value.access };
  const title = optionalText(value.title, where + ' title', 256);
  const description = optionalText(value.description, where + ' description', 20_000);
  const hints = annotations(value.annotations, where);
  if (title !== undefined) out.title = title;
  if (description !== undefined) out.description = description;
  if (value.outputSchema !== undefined) out.outputSchema = value.outputSchema as McpTool['outputSchema'];
  if (hints) out.annotations = hints;
  if (value.held) out.held = true;
  return out;
}

/**
 * A definition that came from outside the vault (a remote machine), checked
 * field by field and rebuilt from the known fields only, so nothing else is
 * ever stored. Throws INVALID_PARAMS naming the first bad field.
 */
export function parseMcpDefinition(value: unknown): McpServerEntry {
  if (JSON.stringify(value ?? null).length > MAX_DEFINITION_BYTES) throw bad('too large');
  if (!isObject(value) || value.v !== 1) throw bad('v must be 1');
  const url = text(value.url, 'url', 2048);
  checkMcpUrl(url);
  const catalog = value.catalog;
  if (!isObject(catalog) || !Array.isArray(catalog.tools) || catalog.tools.length > MAX_TOOLS) throw bad('catalog');
  if (catalog.ttlMs !== undefined && (typeof catalog.ttlMs !== 'number' || !Number.isFinite(catalog.ttlMs) || catalog.ttlMs < 0)) throw bad('catalog ttlMs');
  const tools = catalog.tools.map(tool);
  if (new Set(tools.map((t) => t.slug)).size !== tools.length) throw bad('duplicate tool slugs');
  let era: McpServerEntry['era'];
  if (value.era !== undefined) {
    const raw = value.era;
    if (!isObject(raw) || (raw.kind !== 'modern' && raw.kind !== 'legacy')) throw bad('era');
    era = { kind: raw.kind, protocolVersion: text(raw.protocolVersion, 'era protocolVersion', 64), checkedAt: text(raw.checkedAt, 'era checkedAt', 64) };
  }
  const instructions = optionalText(catalog.instructions, 'catalog instructions', 100_000);
  // The same fields, in the same order, as a definition this CLI stores itself.
  const entry: McpServerEntry = {
    v: 1,
    url,
    displayName: text(value.displayName, 'displayName', 200),
    ...(era ? { era } : {}),
    catalog: {
      fetchedAt: text(catalog.fetchedAt, 'catalog fetchedAt', 64),
      fromProfile: text(catalog.fromProfile, 'catalog fromProfile', 128),
      hash: text(catalog.hash, 'catalog hash', 128),
      ...(catalog.ttlMs !== undefined ? { ttlMs: catalog.ttlMs as number } : {}),
      ...(instructions !== undefined ? { instructions } : {}),
      tools,
    },
  };
  return entry;
}
