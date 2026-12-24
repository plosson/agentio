import { required } from '../../utils/required';
import { CliError, httpStatusToErrorCode, redact } from '../../utils/errors';
import type { ClaudeCredentials } from './types';

/** Observed in Claude Code 2.1.346. This is a private API, not the inference API. */
export const ARTIFACTS_MCP_URL = 'https://api.anthropic.com/api/artifacts/mcp';
export const ARTIFACTS_PROTOCOL = '2025-11-25';
const CLIENT_USER_AGENT = 'claude-code/2.1.346 (cli)';
const AUTH_HELP = 'The token is invalid or expired. Sign in with your Claude account, which renews itself: agentio claude profile add --method account, or agentio profile reauth claude <profile>.';
const WRITE_OUTCOME_HELP = 'The write may have completed. Inspect artifact list/info before retrying; writes are not retried automatically.';
const WRITE_TOOLS = new Set(['publish_version', 'edit_version', 'delete_artifact']);
export const MAX_ARTIFACT_HTML_BYTES = 16 * 1024 * 1024;

interface Content {
  type: string;
  text?: string;
  resource?: { uri?: string; mimeType?: string; text?: string; blob?: string };
}

interface ToolResult {
  content: Content[];
  isError?: boolean;
}

export interface ArtifactInfo extends Record<string, unknown> {
  slug: string;
  version: string;
  title: string;
  url?: string;
  read?: string;
}

export interface ArtifactList extends Record<string, unknown> {
  artifacts: Array<Record<string, unknown>>;
  next_cursor?: string | null;
}

export interface ArtifactListOptions {
  query?: string;
  limit?: number;
  cursor?: string;
  sharedOnly?: boolean;
  all?: boolean;
}

export interface ArtifactDocument {
  info: ArtifactInfo;
  data: Buffer;
}

export interface ArtifactCreateOptions {
  title: string;
  icon?: string;
  label?: string;
}

export interface ArtifactWriteOptions {
  baseVersion: string;
  title?: string;
  label?: string;
}

export interface ArtifactEdit {
  old_text: string;
  new_text: string;
}

export interface ArtifactEditOptions extends ArtifactWriteOptions {
  path?: string;
}

export function validateArtifactHtml(content: string): void {
  if (typeof content !== 'string' || !/^\s*<!doctype\s+html(?:\s[^>]*)?>/i.test(content)) {
    throw new CliError('INVALID_PARAMS', 'An artifact must be a complete HTML document beginning with <!DOCTYPE html>');
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_ARTIFACT_HTML_BYTES) throw new CliError('INVALID_PARAMS', 'Artifact HTML exceeds the service limit of 16 MiB');
}

export function validateArtifactTitle(title: string): string {
  if (typeof title !== 'string' || !title.trim()) throw new CliError('INVALID_PARAMS', 'Artifact title must not be empty');
  return title.trim();
}

export function validateArtifactBaseVersion(value: string, wholeDocument = false): string {
  if (typeof value !== 'string' || !value.trim()) throw new CliError('INVALID_PARAMS', 'A base version is required');
  if (wholeDocument && value.trim().endsWith('#part')) throw new CliError('INVALID_PARAMS', 'A partial-document version cannot replace the whole page', 'Read the complete document and use the version from artifact info');
  return value.trim();
}

export function validateArtifactEdits(value: unknown): ArtifactEdit[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64) throw new CliError('INVALID_PARAMS', 'Edits must be a JSON array containing 1–64 replacements');
  let bytes = 0;
  const edits: ArtifactEdit[] = [];
  for (const edit of value) {
    if (!record(edit) || typeof edit.old_text !== 'string' || edit.old_text === '' || typeof edit.new_text !== 'string' || Object.keys(edit).some((k) => k !== 'old_text' && k !== 'new_text')) {
      throw new CliError('INVALID_PARAMS', 'Each edit must contain a nonempty old_text string and a new_text string (which may be empty)');
    }
    bytes += Buffer.byteLength(edit.old_text, 'utf8');
    edits.push({ old_text: edit.old_text, new_text: edit.new_text });
  }
  if (bytes > 64 * 1024) throw new CliError('INVALID_PARAMS', 'All old_text strings together must fit within 64 KiB');
  return edits;
}

export function validateArtifactEditOptions(options: ArtifactEditOptions): void {
  validateArtifactBaseVersion(options.baseVersion);
  if (options.title !== undefined) validateArtifactTitle(options.title);
  if (options.path !== undefined && !options.path.trim()) throw new CliError('INVALID_PARAMS', 'The served file path must not be empty');
  if (options.path !== undefined && options.title !== undefined) throw new CliError('INVALID_PARAMS', '--path cannot be combined with --title');
}

class ToolFailure extends CliError {}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A tool may precede its JSON summary with an authorship notice. */
export function artifactSummary(result: ToolResult): Record<string, unknown> {
  for (const block of result.content) {
    if (block.type !== 'text' || typeof block.text !== 'string') continue;
    try {
      const parsed: unknown = JSON.parse(block.text);
      if (record(parsed)) return parsed;
    } catch { /* An ordinary text block, not the summary. */ }
  }
  throw new CliError('API_ERROR', 'The artifact service returned no JSON summary');
}

function revision(value: unknown): string {
  if (typeof value !== 'string' || value === '') throw new CliError('API_ERROR', 'The artifact service returned no version');
  return value.replace(/#part$/, '');
}

/** Remove only the transport's named envelope, preserving every document byte. */
function documentPart(result: ToolResult, summary: Record<string, unknown>): string {
  const tag = /\btag named (untrusted-document-[A-Za-z0-9-]+)\b/.exec(String(summary.notice ?? ''))?.[1];
  if (!tag) throw new CliError('API_ERROR', 'The artifact service did not identify its document envelope');
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const blocks = result.content.filter((c) => c.type === 'text' && c.text?.startsWith(open) && c.text.endsWith(close));
  if (blocks.length !== 1) throw new CliError('API_ERROR', 'The artifact document envelope is incomplete or ambiguous');
  return required(blocks[0].text).slice(open.length, -close.length);
}

export class ClaudeArtifactsClient {
  private sequence = 0;

  constructor(private readonly credentials: ClaudeCredentials) {
    if ((credentials.kind !== 'oauth' && credentials.kind !== 'account') || !credentials.token?.startsWith('sk-ant-oat')) {
      throw new CliError('AUTH_FAILED', 'Claude artifacts require an account OAuth token', AUTH_HELP);
    }
  }

  private clean(text: string): string {
    return redact(text, [this.credentials.token], '[token]').replace(/\bsk-ant-[\w-]+/g, '[token]').replace(/\bsk=[\w-]+/g, 'sk=[redacted]').slice(0, 1000);
  }

  /** Stateless MCP calls need no model, Claude process, cookies or session creation. */
  private async rpc(method: string, params: Record<string, unknown>, writing = false): Promise<Record<string, unknown>> {
    const id = ++this.sequence;
    let response: Response;
    let text: string;
    try {
      response = await fetch(ARTIFACTS_MCP_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.credentials.token}`,
          'User-Agent': CLIENT_USER_AGENT,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': ARTIFACTS_PROTOCOL,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
      text = await response.text();
    } catch {
      throw new CliError('NETWORK_ERROR', writing ? 'The artifact write could not be confirmed' : 'Cannot reach the Claude artifacts service', writing ? WRITE_OUTCOME_HELP : 'Check your network and retry');
    }
    if (!response.ok) {
      throw new CliError(httpStatusToErrorCode(response.status), `Claude artifacts answered HTTP ${response.status}: ${this.clean(text)}`,
        response.status === 401 || response.status === 403 ? AUTH_HELP : writing && response.status >= 500 ? WRITE_OUTCOME_HELP : undefined);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      // Some Streamable HTTP implementations return an SSE event instead of JSON.
      for (const event of text.split(/\r?\n\r?\n/)) {
        const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
        try {
          const candidate: unknown = JSON.parse(data);
          if (record(candidate) && candidate.id === id) { payload = candidate; break; }
        } catch { /* Not the response to this request. */ }
      }
    }
    if (!record(payload) || payload.id !== id) throw new CliError('API_ERROR', 'Claude artifacts returned an invalid MCP response', writing ? WRITE_OUTCOME_HELP : undefined);
    if (record(payload.error)) {
      throw new CliError('API_ERROR', `Claude artifacts: ${this.clean(String(payload.error.message ?? 'MCP request failed'))}`, writing && payload.error.code === -32603 ? WRITE_OUTCOME_HELP : undefined);
    }
    if (!record(payload.result)) throw new CliError('API_ERROR', 'Claude artifacts returned no MCP result', writing ? WRITE_OUTCOME_HELP : undefined);
    return payload.result;
  }

  private async call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const writing = WRITE_TOOLS.has(name);
    const result = await this.rpc('tools/call', { name, arguments: args }, writing);
    if (!Array.isArray(result.content) || result.content.some((c) => !record(c))) {
      throw new CliError('API_ERROR', 'Claude artifacts returned invalid tool content', writing ? WRITE_OUTCOME_HELP : undefined);
    }
    const tool = result as unknown as ToolResult;
    if (tool.isError) {
      const message = this.clean(tool.content.map((c) => c.text ?? '').join('\n'));
      const status = /\bHTTP (\d{3})\b/.exec(message)?.[1];
      throw new ToolFailure(status ? httpStatusToErrorCode(Number(status)) : 'API_ERROR', message,
        status === '401' || status === '403' ? AUTH_HELP : writing && status !== undefined && Number(status) >= 500 ? WRITE_OUTCOME_HELP : undefined);
    }
    return tool;
  }

  async tools(): Promise<Record<string, unknown>> {
    const tools: unknown[] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = await this.rpc('tools/list', cursor ? { cursor } : {});
      if (!Array.isArray(page.tools)) throw new CliError('API_ERROR', 'Claude artifacts returned no tool list');
      tools.push(...page.tools);
      cursor = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined;
      if (cursor && seen.has(cursor)) throw new CliError('API_ERROR', 'Claude artifacts repeated a tool-list cursor');
      if (cursor) seen.add(cursor);
    } while (cursor);
    return { tools };
  }

  async list(options: ArtifactListOptions = {}): Promise<ArtifactList> {
    const limit = options.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new CliError('INVALID_PARAMS', 'Artifact page size must be an integer from 1 to 100');
    const args = { paged: true, limit, ...(options.query !== undefined ? { query: options.query } : {}), ...(options.sharedOnly ? { shared_only: true } : {}) };
    let cursor = options.cursor;
    let combined: ArtifactList | undefined;
    const seen = new Set<string>(cursor ? [cursor] : []);
    do {
      const page = artifactSummary(await this.call('list_artifacts', { ...args, ...(cursor ? { cursor } : {}) }));
      if (!Array.isArray(page.artifacts) || page.artifacts.some((a) => !record(a))) throw new CliError('API_ERROR', 'Claude artifacts returned an invalid artifact list');
      if (page.next_cursor != null && typeof page.next_cursor !== 'string') throw new CliError('API_ERROR', 'Claude artifacts returned an invalid list cursor');
      if (!combined) combined = { ...page, artifacts: [...page.artifacts] } as ArtifactList;
      else {
        combined.artifacts.push(...page.artifacts);
        combined.next_cursor = page.next_cursor as string | null | undefined;
        if (page.search_incomplete) combined.search_incomplete = page.search_incomplete;
      }
      cursor = typeof page.next_cursor === 'string' && page.next_cursor ? page.next_cursor : undefined;
      if (!options.all) break;
      if (cursor && seen.has(cursor)) throw new CliError('API_ERROR', 'Claude artifacts repeated a list cursor');
      if (cursor) seen.add(cursor);
    } while (cursor);
    return combined;
  }

  async info(artifact: string): Promise<ArtifactInfo> {
    const info = artifactSummary(await this.call('get_artifact', { slug: artifact }));
    if (typeof info.slug !== 'string' || typeof info.title !== 'string' || typeof info.version !== 'string') {
      throw new CliError('API_ERROR', 'Claude artifacts returned incomplete artifact metadata');
    }
    return info as ArtifactInfo;
  }

  async files(artifact: string): Promise<Record<string, unknown>> {
    return artifactSummary(await this.call('list_files', { slug: artifact }));
  }

  /** A successful write may return a text receipt rather than a JSON summary. */
  private writeReceipt(result: ToolResult): Record<string, unknown> {
    try { return artifactSummary(result); }
    catch { return { content: result.content }; }
  }

  private async writeBase(artifact: string, baseVersion: string): Promise<Record<string, unknown>> {
    const info = await this.info(artifact);
    if (revision(info.version) !== revision(baseVersion)) {
      throw new CliError('API_ERROR', 'The artifact has changed since the supplied base version; nothing was published', 'Read the current document before making changes and use its version with --base-version');
    }
    if (!['owner', 'users', 'org', 'public'].includes(String(info.read))) {
      throw new CliError('API_ERROR', 'The artifact service did not confirm the current visibility; nothing was published');
    }
    return {
      slug: info.slug,
      base_version: baseVersion,
      ...(info.read !== 'owner' ? { shared_live: info.read } : {}),
      ...(info.read === 'public' ? { artifact_title: info.title } : {}),
    };
  }

  async create(content: string, options: ArtifactCreateOptions): Promise<Record<string, unknown>> {
    validateArtifactHtml(content);
    const title = validateArtifactTitle(options.title);
    const icon = options.icon === undefined ? 'document' : options.icon.trim();
    if (!icon) throw new CliError('INVALID_PARAMS', 'Artifact icon must not be empty');
    return this.writeReceipt(await this.call('publish_version', { content, title, icon, ...(options.label !== undefined ? { label: options.label } : {}) }));
  }

  async update(artifact: string, content: string, options: ArtifactWriteOptions): Promise<Record<string, unknown>> {
    validateArtifactHtml(content);
    const baseVersion = validateArtifactBaseVersion(options.baseVersion, true);
    const title = options.title === undefined ? undefined : validateArtifactTitle(options.title);
    const base = await this.writeBase(artifact, baseVersion);
    return this.writeReceipt(await this.call('publish_version', { ...base, content, ...(title !== undefined ? { title } : {}), ...(options.label !== undefined ? { label: options.label } : {}) }));
  }

  async edit(artifact: string, value: unknown, options: ArtifactEditOptions): Promise<Record<string, unknown>> {
    validateArtifactEditOptions(options);
    const edits = validateArtifactEdits(value);
    const base = await this.writeBase(artifact, validateArtifactBaseVersion(options.baseVersion));
    return this.writeReceipt(await this.call('edit_version', {
      ...base, edits,
      ...(options.title !== undefined ? { title: validateArtifactTitle(options.title) } : {}),
      ...(options.label !== undefined ? { label: options.label } : {}),
      ...(options.path !== undefined ? { path: options.path } : {}),
    }));
  }

  /** Read all lines, failing if a concurrent edit would mix revisions. */
  private async paginatedDocument(info: ArtifactInfo): Promise<Buffer> {
    const parts: string[] = [];
    let offset = 1;
    for (;;) {
      const result = await this.call('read_artifact', { slug: info.slug, offset });
      const summary = artifactSummary(result);
      if (revision(summary.version) !== revision(info.version)) throw new CliError('API_ERROR', 'The artifact changed while downloading; retry to read a single version');
      const part = documentPart(result, summary);
      parts.push(part);
      if (summary.next_offset == null) return Buffer.from(parts.join(''), 'utf8');
      const next = summary.next_offset;
      if (typeof next !== 'number' || !Number.isInteger(next) || next <= offset || !part.endsWith('\n') || next !== offset + part.split('\n').length - 1) {
        throw new CliError('API_ERROR', 'Claude artifacts returned inconsistent document pagination; no partial file was saved');
      }
      offset = next;
    }
  }

  async document(artifact: string): Promise<ArtifactDocument> {
    const info = await this.info(artifact);
    let result: ToolResult;
    try {
      // Unlike read_artifact, paths returns a whole, unwrapped byte resource (up to 4 MiB).
      result = await this.call('read_file', { slug: info.slug, paths: ['index.html'] });
    } catch (error) {
      // The service can refuse bulk resources on a coauthored page while still
      // allowing read_artifact's text export. That tool enforces its own access.
      if (!(error instanceof ToolFailure) || ['AUTH_FAILED', 'RATE_LIMITED'].includes(error.code)) throw error;
      return { info, data: await this.paginatedDocument(info) };
    }
    const summary = artifactSummary(result);
    if (revision(summary.version) !== revision(info.version)) throw new CliError('API_ERROR', 'The artifact changed while downloading; retry to read a single version');
    const files = summary.files;
    const file = Array.isArray(files) ? files.find((f) => record(f) && f.path === 'index.html') : undefined;
    const resources = result.content.filter((c) => c.type === 'resource' && c.resource?.uri === file?.uri);
    if (!file || resources.length !== 1) throw new CliError('API_ERROR', 'Claude artifacts did not return the complete index.html resource');
    const resource = required(resources[0].resource);
    let data: Buffer;
    if (typeof resource.blob === 'string') {
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(resource.blob)) throw new CliError('API_ERROR', 'Claude artifacts returned invalid base64 data');
      data = Buffer.from(resource.blob, 'base64');
    } else if (typeof resource.text === 'string') data = Buffer.from(resource.text, 'utf8');
    else throw new CliError('API_ERROR', 'Claude artifacts returned no file bytes');
    if (typeof file.size === 'number' && file.size !== data.length) throw new CliError('API_ERROR', 'The downloaded artifact size does not match the server; no partial file was saved');
    return { info, data };
  }

  async delete(artifact: string, confirmTitle: string): Promise<Record<string, unknown>> {
    const info = await this.info(artifact);
    if (info.title !== confirmTitle) throw new CliError('INVALID_PARAMS', 'The confirmation title does not match the artifact\'s current title', 'Read its title with agentio claude artifacts info, then pass --confirm-title with that exact title');
    const result = await this.call('delete_artifact', { slug: info.slug, artifact_title: info.title });
    return { slug: info.slug, title: info.title, deleted: true, result: result.content };
  }
}
