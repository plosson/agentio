export const ARTIFACT_TOKEN = 'sk-ant-oat01-TEST-ARTIFACT-CREDENTIAL';
export const ARTIFACT_INFO = { slug: '11111111-2222-4333-8444-555555555555', title: 'Infra plan', version: 'v1', read: 'users' };
export const ARTIFACT_HTML = `<!doctype html>\n<title>Infra plan</title>\n<p>${'Liège 🐢 '.repeat(12_000)}</p>`;

export class FakeArtifacts {
  readonly log: Array<{ name: string; arguments: Record<string, unknown> }> = [];
  info = { ...ARTIFACT_INFO, url: `https://claude.ai/code/artifact/${ARTIFACT_INFO.slug}` };
  html = ARTIFACT_HTML;
  /** Entries list_artifacts returns instead of the single fake artifact. */
  listed?: Array<Record<string, unknown>>;
  private version = 1;
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor() {
    this.server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async (req) => {
      if (req.headers.get('authorization') !== `Bearer ${ARTIFACT_TOKEN}`) return new Response('bad token', { status: 401 });
      const body = await req.json() as { id: number; method: string; params: { name: string; arguments: Record<string, unknown> } };
      const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id: body.id, result });
      const text = (value: unknown) => ({ type: 'text', text: JSON.stringify(value) });
      const fail = (status: number, message: string) => reply({ isError: true, content: [{ type: 'text', text: `write failed (HTTP ${status}): ${message}` }] });
      if (body.method === 'tools/list') return reply({ tools: ['read_artifact', 'delete_artifact', 'publish_version', 'edit_version'].map((name) => ({ name, inputSchema: { type: 'object' } })) });
      this.log.push(body.params);
      const { name, arguments: args } = body.params;
      if (name === 'get_artifact') return reply({ content: [text(this.info)] });
      if (name === 'list_artifacts') return reply({ content: [text({ artifacts: this.listed ?? [this.info], next_cursor: args.cursor ? null : 'next-page' })] });
      if (name === 'list_files') return reply({ content: [text({ slug: this.info.slug, version: this.info.version, files: [{ path: 'index.html', content_type: 'text/html' }] })] });
      if (name === 'read_file') {
        const uri = `artifact://${this.info.slug}/index.html`;
        return reply({ content: [text({ version: this.info.version, files: [{ uri, path: 'index.html', size: Buffer.byteLength(this.html) }] }), { type: 'resource', resource: { uri, mimeType: 'text/html', blob: Buffer.from(this.html).toString('base64') } }] });
      }
      if (name === 'publish_version' || name === 'edit_version') {
        if (args.slug) {
          if (args.slug !== this.info.slug || args.base_version !== this.info.version) return fail(409, 'version conflict');
          if (this.info.read !== 'owner' && args.shared_live !== this.info.read) return fail(409, 'visibility changed');
          if (this.info.read === 'public' && args.artifact_title !== this.info.title) return fail(400, 'current public title required');
        } else if (name === 'edit_version') return fail(400, 'slug required');
        if (name === 'publish_version') {
          if (typeof args.content !== 'string') return fail(400, 'HTML content required');
          this.html = args.content;
          if (!args.slug) {
            this.info = { ...this.info, slug: '22222222-3333-4444-8555-666666666666', read: 'owner', title: String(args.title) };
            this.info.url = `https://claude.ai/code/artifact/${this.info.slug}`;
          }
        } else {
          let edited = this.html;
          for (const edit of args.edits as Array<{ old_text: string; new_text: string }>) {
            const at = edited.indexOf(edit.old_text);
            if (at < 0 || edited.indexOf(edit.old_text, at + 1) >= 0) return fail(400, 'old_text must occur exactly once');
            edited = edited.slice(0, at) + edit.new_text + edited.slice(at + edit.old_text.length);
          }
          this.html = edited;
        }
        if (typeof args.title === 'string') this.info.title = args.title;
        this.info.version = `v${++this.version}`;
        return reply({ content: [text(this.info)] });
      }
      if (name === 'delete_artifact') return reply({ content: [text({ deleted: true })] });
      return reply({ isError: true, content: [{ type: 'text', text: 'Unknown test tool' }] });
    } });
  }

  get url(): string { return `http://127.0.0.1:${this.server.port}`; }
  stop(): void { this.server.stop(true); }
}
