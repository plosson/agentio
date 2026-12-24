import { createHash } from 'node:crypto';
import type { JsonSchema, McpTool, McpToolAnnotations } from './types';

/** Subcommand names the plugin itself uses. */
export const RESERVED_TOOL_SLUGS = new Set(['profile', 'call', 'tools', 'refresh', 'help']);

export function kebab(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase() || 'tool';
}

export function hashTools(tools: Array<Record<string, unknown>>): string {
  return createHash('sha256').update(JSON.stringify(tools)).digest('hex');
}

/**
 * Turn the server's tools into stored catalog entries. A tool is read only when it
 * says readOnlyHint true, or the profile allowed it by name; everything else is write.
 * With a previous catalog, a tool that newly claims to be read stays held (write)
 * until the change is accepted.
 */
export function buildCatalog(
  raw: Array<Record<string, unknown>>,
  options: { previous?: McpTool[]; accept?: boolean } = {},
): McpTool[] {
  const used = new Set<string>();
  const previous = new Map((options.previous ?? []).map((tool) => [tool.name, tool]));
  const tools: McpTool[] = [];
  for (const entry of raw) {
    const name = typeof entry.name === 'string' ? entry.name : '';
    if (!name) continue;
    let base = kebab(name);
    if (RESERVED_TOOL_SLUGS.has(base)) base += '-tool';
    let slug = base;
    for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`;
    used.add(slug);
    const annotations = (entry.annotations ?? undefined) as McpToolAnnotations | undefined;
    const access: 'read' | 'write' = annotations?.readOnlyHint === true ? 'read' : 'write';
    const before = previous.get(name);
    const held = !options.accept && options.previous !== undefined && access === 'read'
      && (!before || (before.access === 'write' && !before.held) || before.held === true);
    tools.push({
      name,
      slug,
      title: typeof entry.title === 'string' ? entry.title : annotations?.title,
      description: typeof entry.description === 'string' ? entry.description : undefined,
      inputSchema: (entry.inputSchema ?? { type: 'object' }) as JsonSchema,
      outputSchema: entry.outputSchema as JsonSchema | undefined,
      annotations,
      access,
      ...(held ? { held: true } : {}),
    });
  }
  return tools;
}

/** The access a call needs, with the profile's --allow-tool list applied. */
export function effectiveAccess(tool: McpTool, allowTools: readonly string[] = []): 'read' | 'write' {
  if (allowTools.includes(tool.name) || allowTools.includes(tool.slug)) return 'read';
  return tool.access === 'read' && !tool.held ? 'read' : 'write';
}

export interface CatalogDiff { added: string[]; removed: string[]; changed: string[]; held: string[] }

export function diffCatalog(before: McpTool[], after: McpTool[]): CatalogDiff {
  const old = new Map(before.map((tool) => [tool.name, tool]));
  const now = new Map(after.map((tool) => [tool.name, tool]));
  const added = after.filter((tool) => !old.has(tool.name)).map((tool) => tool.name);
  const removed = before.filter((tool) => !now.has(tool.name)).map((tool) => tool.name);
  const changed = after.filter((tool) => {
    const prev = old.get(tool.name);
    return prev && JSON.stringify([prev.inputSchema, prev.annotations, prev.description]) !== JSON.stringify([tool.inputSchema, tool.annotations, tool.description]);
  }).map((tool) => tool.name);
  return { added, removed, changed, held: after.filter((tool) => tool.held).map((tool) => tool.name) };
}
