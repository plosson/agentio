import { required } from '../../../src/utils/required';
/**
 * An in-process Kite server for tests, on 127.0.0.1 with a random port. It
 * answers every route the plugin uses with Kite's status codes and error
 * envelope, as docs/plans/kite-service-integration.md §3–4 states them. The
 * opt-in contract test keeps it honest against a real Kite.
 */

import { expect } from 'bun:test';
import { CliError } from '../../../src/utils/errors';

/** The CliError a promise rejects with; fails the test when it resolves or throws anything else. */
export async function caught(p: Promise<unknown>): Promise<CliError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(CliError);
    return e as CliError;
  }
  throw new Error('expected a CliError, got success');
}

export interface LoggedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
  rawBody: string;
}

interface Device {
  deviceCode: string;
  userCode: string;
  state: 'pending' | 'approved' | 'denied' | 'expired' | 'claimed';
  email?: string;
  polls: number;
  approveAfterPolls?: number;
}

interface Doc {
  id: string;
  slug: string;
  owner: string;
  type: string;
  title: string;
  description: string | null;
  summary: string | null;
  summaryVersion: number | null;
  content: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  isPublic: boolean;
  expiresAt: string | null;
  people: Array<{ id: string; email: string; pending: boolean; createdAt: string }>;
  domains: Array<{ id: string; domain: string; createdAt: string }>;
  /** Where each reader sorted it: email to workspace id. Absent means inbox. */
  placements: Map<string, string>;
  /** Every version, oldest first, as Kite keeps them. */
  history: Array<{ version: number; type: string; title: string; content: string; createdAt: string }>;
  /** Opens, oldest first. A null viewer is a signed-out reader of a public link. */
  opens: Array<{ viewer: string | null; version: number; client: 'browser' | 'api' | 'mcp'; at: string }>;
}

interface Workspace {
  id: string;
  owner: string;
  name: string;
  description: string;
}

interface Thread {
  id: string;
  docId: string;
  author: string;
  status: 'open' | 'resolved';
  anchor: unknown;
  createdAt: string;
  resolvedAt: string | null;
  comments: Array<{ id: string; author: string; body: string; createdAt: string }>;
}

type Canned = { status: number; body?: unknown; text?: string; headers?: Record<string, string> };

const PUBLIC_PROVIDERS = new Set(['gmail.com', 'outlook.com', 'yahoo.com', 'hotmail.com']);

export class FakeKite {
  readonly log: LoggedRequest[] = [];
  /** Tokens the server accepts, and whose they are. */
  readonly tokens = new Map<string, string>();
  readonly devices = new Map<string, Device>();
  readonly docs = new Map<string, Doc>();
  readonly threads = new Map<string, Thread>();
  readonly workspaces = new Map<string, Workspace>();
  maxBytes = 5 * 1024 * 1024;
  intervalSeconds = 2;
  expiresInSeconds = 600;
  /** Where the start answer sends the browser; defaults to this server. */
  verificationOrigin?: string;
  /** False plays a Kite older than 1.3.0, which has no version history. */
  versionsApi = true;
  /** False plays a Kite older than 1.4.0, which has no canvases. */
  canvasApi = true;
  /** False plays a Kite older than 1.6.0, which cannot draw a canvas as an image. */
  canvasImageApi = true;
  /** False plays a Kite older than 1.2.0, which has no view tracking. */
  viewsApi = true;
  /** Applied to the next device started. */
  nextDeviceApproval?: { afterPolls: number; email: string };

  private server: ReturnType<typeof Bun.serve>;
  private queued: Canned[] = [];
  private hooks: Array<{ match: (r: LoggedRequest) => boolean; run: () => void }> = [];
  private seq = 0;
  private clock = Date.parse('2026-01-01T00:00:00Z');

  constructor() {
    this.server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => this.handle(req),
    });
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  stop(): void {
    this.server.stop(true);
  }

  // --- Controls

  /** A signed-in user with a CLI token; returns the token. */
  issueToken(email: string): string {
    const token = `cli_${email.replace(/\W/g, '')}_${++this.seq}`;
    this.tokens.set(token, email);
    return token;
  }

  revoke(token: string): void {
    this.tokens.delete(token);
  }

  approve(userCode: string, email: string): void {
    const d = this.device(userCode);
    if (d?.state === 'pending') Object.assign(d, { state: 'approved', email });
  }

  deny(userCode: string): void {
    const d = this.device(userCode);
    if (d) d.state = 'denied';
  }

  expire(userCode: string): void {
    const d = this.device(userCode);
    if (d) d.state = 'expired';
  }

  private device(userCode: string): Device | undefined {
    return [...this.devices.values()].find((d) => d.userCode === userCode);
  }

  /** The next request, whatever it is, gets this answer instead. */
  failNext(status: number, body?: unknown, headers?: Record<string, string>): void {
    this.queued.push({ status, body, headers });
  }

  /** Like failNext, with a body that is not JSON. */
  failNextText(status: number, text: string, headers?: Record<string, string>): void {
    this.queued.push({ status, text, headers });
  }

  rateLimitNext(seconds: number): void {
    this.failNext(429, { error: { code: 'rate_limited', message: 'Too many requests.' } }, { 'Retry-After': String(seconds) });
  }

  /** Run `fn` once, right after the first request that matches has been answered. */
  after(match: (r: LoggedRequest) => boolean, fn: () => void): void {
    this.hooks.push({ match, run: fn });
  }

  /** Create a document directly, owned by `email`. */
  seedDoc(email: string, fields: Partial<Doc> = {}): Doc {
    const doc = this.newDoc(email, fields.type ?? 'markdown', fields.content ?? '# Hello', fields.title ?? 'Hello');
    Object.assign(doc, fields);
    doc.history = [{ version: doc.version, type: doc.type, title: doc.title, content: doc.content, createdAt: doc.createdAt }];
    this.docs.set(doc.id, doc);
    return doc;
  }

  /** A new version of a seeded document, as an edit in the app would write it. */
  seedEdit(doc: Doc, content: string, title = doc.title): void {
    const at = this.now();
    Object.assign(doc, { content, title, version: doc.version + 1, updatedAt: at });
    doc.history.push({ version: doc.version, type: doc.type, title, content, createdAt: at });
  }

  /** Somebody opened a document; `viewer` null is a signed-out reader. */
  seedOpen(doc: Doc, viewer: string | null, version = doc.version, client: 'browser' | 'api' | 'mcp' = 'browser'): void {
    doc.opens.push({ viewer, version, client, at: this.now() });
  }

  /** Create a workspace directly, owned by `email`. */
  seedWorkspace(email: string, name: string, description = `About ${name}.`): Workspace {
    const workspace = { id: this.id('wsp'), owner: email, name, description };
    this.workspaces.set(workspace.id, workspace);
    return workspace;
  }

  requests(method?: string, pathPrefix?: string): LoggedRequest[] {
    return this.log.filter((r) => (!method || r.method === method) && (!pathPrefix || r.path.startsWith(pathPrefix)));
  }

  // --- Server

  private now(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  private id(prefix: string): string {
    return `${prefix}_${(++this.seq).toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  }

  private newDoc(owner: string, type: string, content: string, title: string): Doc {
    const at = this.now();
    return {
      id: this.id('art'), slug: this.id('s').replace('_', ''), owner, type, title, content, version: 1,
      description: 'Seeded.', summary: 'Seeded.', summaryVersion: 1,
      createdAt: at, updatedAt: at, isPublic: false, expiresAt: null, people: [], domains: [], placements: new Map(),
      history: [{ version: 1, type, title, content, createdAt: at }], opens: [],
    };
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const rawBody = await req.text();
    let body: unknown ;
    if (rawBody) {
      try { body = JSON.parse(rawBody); } catch { body = rawBody; }
    }
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => { headers[k] = v; });
    const entry: LoggedRequest = {
      method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers, body, rawBody,
    };
    this.log.push(entry);

    let response: Response;
    const canned = this.queued.shift();
    if (canned) {
      response = canned.text !== undefined
        ? new Response(canned.text, { status: canned.status, headers: canned.headers })
        : json(canned.status, canned.body, canned.headers);
    } else {
      response = this.route(entry);
    }
    const i = this.hooks.findIndex((h) => h.match(entry));
    if (i !== -1) this.hooks.splice(i, 1)[0].run();
    return response;
  }

  private route(r: LoggedRequest): Response {
    const { method, path } = r;
    const b = (r.body ?? {}) as RequestBody;

    if (method === 'POST' && path === '/api/auth/device') return this.deviceStart(b);
    if (method === 'POST' && path === '/api/auth/device/token') return this.devicePoll(b);

    const bearer = /^Bearer (.+)$/.exec(r.headers.authorization ?? '')?.[1];
    const me = bearer ? this.tokens.get(bearer) : undefined;
    if (!me) return err(401, 'unauthenticated', 'Your session has ended. Start the Kite sign-in again.');

    if (method === 'GET' && path === '/api/auth/me') {
      return json(200, { id: `usr_${me}`, email: me, displayName: me.split('@')[0], createdAt: '2025-01-01T00:00:00Z', connectedApps: [] });
    }
    if (path === '/api/artifacts') {
      if (method === 'GET') {
        const mine = [...this.docs.values()].filter((d) => d.owner === me).reverse();
        return json(200, { artifacts: mine.map((d) => ({ ...this.view(d, false), workspaceId: d.placements.get(me) ?? 'inbox' })) });
      }
      if (method === 'POST') return this.publish(me, b);
    }
    if (path === '/api/views' && method === 'GET') {
      if (!this.viewsApi) return err(404, 'not_found', 'No such endpoint.');
      return json(200, this.viewsSummary(me));
    }
    if (path === '/api/workspaces') {
      if (method === 'GET') return json(200, { workspaces: this.workspaceList(me) });
      if (method === 'POST') return this.createWorkspace(me, b);
    }
    let m = /^\/api\/artifacts\/by-slug\/([^/]+)$/.exec(path);
    if (m && method === 'GET') {
      const doc = [...this.docs.values()].find((d) => d.slug === decodeURIComponent(required(m)[1]));
      if (!doc || !this.canRead(doc, me)) return err(404, 'not_found', 'No such artifact.');
      if (this.expired(doc)) return err(410, 'gone', 'This artifact link has expired.', { expiredAt: doc.expiresAt });
      return json(200, { ...this.view(doc, true), ownerName: doc.owner.split('@')[0], ownerEmail: doc.owner, youMay: { comment: true } });
    }
    m = /^\/api\/artifacts\/([^/]+)(\/.*)?$/.exec(path);
    if (m) {
      const doc = this.docs.get(decodeURIComponent(m[1]));
      const rest = m[2] ?? '';
      if (rest === '/comments') return this.comments(doc, me, r, b);
      if (rest === '/workspace' && method === 'PUT') return this.place(doc, me, b);
      if (!doc || doc.owner !== me) return err(404, 'not_found', 'No such artifact.');
      if (rest === '') return this.document(doc, method, r, b);
      if (rest === '/views' && method === 'GET') {
        if (!this.viewsApi) return err(404, 'not_found', 'No such endpoint.');
        return json(200, this.documentViews(doc));
      }
      const v = /^\/versions(?:\/([^/]+))?$/.exec(rest);
      if (v && method === 'GET') {
        if (!this.versionsApi) return err(404, 'not_found', 'No such endpoint.');
        return this.versions(doc, v[1], r.query.record !== 'false');
      }
      if (rest.startsWith('/canvas')) {
        if (!this.canvasApi) return err(404, 'not_found', 'No such endpoint.');
        return this.canvas(doc, method, rest.slice('/canvas'.length), r, b);
      }
      if (rest.startsWith('/sharing')) return this.sharing(doc, method, rest.slice('/sharing'.length), b);
    }
    m = /^\/api\/comments\/threads\/([^/]+)\/(replies|status)$/.exec(path);
    if (m) {
      const thread = this.threads.get(decodeURIComponent(m[1]));
      const doc = thread && this.docs.get(thread.docId);
      if (!thread || !doc || !this.canRead(doc, me)) return err(404, 'not_found', 'No such thread.');
      if (m[2] === 'replies' && method === 'POST') {
        if (typeof b.body !== 'string' || !b.body.trim()) return err(400, 'validation_failed', 'Comment body is required.');
        const c = { id: this.id('cmt'), author: me, body: b.body, createdAt: this.now() };
        thread.comments.push(c);
        return json(201, { ...this.commentView(c), mentions: { notified: [], shared: [], awaitingAccess: [] } });
      }
      if (m[2] === 'status' && method === 'PUT') {
        if (b.status !== 'open' && b.status !== 'resolved') return err(400, 'validation_failed', 'Invalid status.');
        if (thread.author !== me && doc.owner !== me) return err(403, 'forbidden', 'Only the thread author or the artifact owner may do this.');
        thread.status = b.status;
        thread.resolvedAt = b.status === 'resolved' ? this.now() : null;
        return json(200, this.threadView(thread));
      }
    }
    return err(404, 'not_found', 'Not found.');
  }

  private deviceStart(b: RequestBody): Response {
    if (typeof b.label !== 'string' || b.label.length > 80) return err(400, 'validation_failed', 'Invalid label.');
    const d: Device = { deviceCode: this.id('dev'), userCode: `CODE-${++this.seq}`, state: 'pending', polls: 0 };
    if (this.nextDeviceApproval) {
      d.approveAfterPolls = this.nextDeviceApproval.afterPolls;
      d.email = this.nextDeviceApproval.email;
      this.nextDeviceApproval = undefined;
    }
    this.devices.set(d.deviceCode, d);
    return json(200, {
      deviceCode: d.deviceCode,
      userCode: d.userCode,
      verificationUrl: `${this.verificationOrigin ?? this.url}/auth/device?code=${d.userCode}`,
      expiresInSeconds: this.expiresInSeconds,
      intervalSeconds: this.intervalSeconds,
    });
  }

  private devicePoll(b: RequestBody): Response {
    const d = this.devices.get(b.deviceCode);
    if (!d || d.state === 'claimed') return err(401, 'unauthenticated', 'Unknown or used sign-in code. Start the Kite sign-in again.');
    d.polls++;
    if (d.state === 'pending' && d.approveAfterPolls !== undefined && d.polls >= d.approveAfterPolls) d.state = 'approved';
    switch (d.state) {
      case 'pending': return json(202, { state: 'pending' });
      case 'denied': return json(403, { state: 'denied' });
      case 'expired': return json(410, { state: 'expired' });
      default: {
        d.state = 'claimed';
        const token = this.issueToken(required(d.email));
        return json(200, { state: 'approved', token, expiresAt: '2026-04-01T00:00:00Z' });
      }
    }
  }

  /** The checks publish and update share; undefined when the body is acceptable. */
  private invalidDocument(b: RequestBody): Response | undefined {
    if (b.type === 'canvas' && !this.canvasApi) return err(400, 'validation_failed', 'Artifacts can be "markdown" or "html". Got "canvas".');
    if (b.type === 'canvas') {
      try {
        const c = JSON.parse(b.content);
        if (!Array.isArray(c.nodes ?? []) || !Array.isArray(c.edges ?? [])) throw new Error('shape');
      } catch {
        return err(400, 'validation_failed', 'This is not a JSON Canvas document.');
      }
    } else if (b.type !== 'markdown' && b.type !== 'html') {
      return err(400, 'unsupported_type', 'Only markdown and html artifacts are supported.');
    }
    if (typeof b.content !== 'string' || b.content.length === 0) return err(400, 'validation_failed', 'Artifact content must not be empty.');
    if (Buffer.byteLength(b.content) > this.maxBytes) return err(413, 'payload_too_large', 'Artifact too large.', { maxBytes: this.maxBytes });
    return undefined;
  }

  /** Kite's rules for what a publisher says about a document; undefined when they hold. */
  private invalidDescription(b: RequestBody, required: boolean): Response | undefined {
    for (const field of ['description', 'summary'] as const) {
      if (b[field] === undefined) {
        if (required) return err(400, 'validation_failed', `${field} is required and must be text.`);
        continue;
      }
      if (typeof b[field] !== 'string' || !b[field].trim()) return err(400, 'validation_failed', `${field} cannot be blank.`);
    }
    if (typeof b.description === 'string' && (/[\r\n]/.test(b.description.trim()) || b.description.trim().length > 160)) {
      return err(400, 'validation_failed', 'description must be a single line of at most 160 characters.');
    }
    if (typeof b.summary === 'string' && (b.summary.trim().split('\n').length > 10 || b.summary.trim().length > 1200)) {
      return err(400, 'validation_failed', 'summary is at most 10 lines and 1200 characters.');
    }
    return undefined;
  }

  private publish(me: string, b: RequestBody): Response {
    const invalid = this.invalidDocument(b) ?? this.invalidDescription(b, true);
    if (invalid) return invalid;
    const doc = this.newDoc(me, b.type, b.content, typeof b.title === 'string' ? b.title : 'Untitled');
    Object.assign(doc, { description: b.description.trim(), summary: b.summary.trim(), summaryVersion: 1 });
    this.docs.set(doc.id, doc);
    return json(201, this.view(doc, true));
  }

  private workspaceList(me: string) {
    const mine = [...this.workspaces.values()].filter((w) => w.owner === me).sort((a, b) => a.name.localeCompare(b.name));
    const count = (id: string) => [...this.docs.values()].filter((d) => this.canRead(d, me) && (d.placements.get(me) ?? 'inbox') === id).length;
    return [
      { id: 'inbox', name: 'Inbox', description: 'Kites that are not sorted into a workspace yet.', count: count('inbox') },
      ...mine.map((w) => ({ id: w.id, name: w.name, description: w.description, count: count(w.id) })),
    ];
  }

  private createWorkspace(me: string, b: RequestBody): Response {
    if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 60) return err(400, 'validation_failed', 'name is required, at most 60 characters.');
    if (typeof b.description !== 'string' || !b.description.trim() || b.description.length > 500) {
      return err(400, 'validation_failed', 'description is required, at most 500 characters.');
    }
    const taken = (n: string) => n.trim().toLowerCase();
    if (taken(b.name) === 'inbox' || [...this.workspaces.values()].some((w) => w.owner === me && taken(w.name) === taken(b.name))) {
      return err(409, 'name_taken', `You already have a workspace called ${b.name}.`);
    }
    const w = this.seedWorkspace(me, b.name.trim(), b.description.trim());
    return json(201, { id: w.id, name: w.name, description: w.description, count: 0 });
  }

  /** Placement needs only that you can see the document, as in Kite. */
  private place(doc: Doc | undefined, me: string, b: RequestBody): Response {
    if (!doc || !this.canRead(doc, me)) return err(404, 'not_found', 'No such artifact.');
    if (typeof b.workspaceId !== 'string' || !b.workspaceId) return err(400, 'validation_failed', 'workspaceId is required.');
    if (b.workspaceId === 'inbox') {
      doc.placements.delete(me);
      return json(200, { workspaceId: 'inbox' });
    }
    const w = this.workspaces.get(b.workspaceId);
    if (!w || w.owner !== me) return err(404, 'not_found', 'No such workspace.');
    doc.placements.set(me, w.id);
    return json(200, { workspaceId: w.id });
  }

  private document(doc: Doc, method: string, r: LoggedRequest, b: RequestBody): Response {
    if (method === 'GET') {
      if (this.expired(doc)) return err(410, 'gone', 'This artifact link has expired.', { expiredAt: doc.expiresAt });
      return json(200, this.view(doc, true));
    }
    if (method === 'PUT') {
      const invalid = this.invalidDocument(b) ?? this.invalidDescription(b, false);
      if (invalid) return invalid;
      if (b.baseVersion !== doc.version) {
        return err(409, 'version_conflict', 'The artifact changed.', { currentVersion: doc.version, baseVersion: b.baseVersion });
      }
      Object.assign(doc, { type: b.type, content: b.content, version: doc.version + 1, updatedAt: this.now() });
      if (typeof b.title === 'string') doc.title = b.title;
      doc.history.push({ version: doc.version, type: doc.type, title: doc.title, content: doc.content, createdAt: doc.updatedAt });
      if (typeof b.description === 'string') doc.description = b.description.trim();
      if (typeof b.summary === 'string') Object.assign(doc, { summary: b.summary.trim(), summaryVersion: doc.version });
      return json(200, this.view(doc, true));
    }
    if (method === 'PATCH') {
      if (b.title === undefined && b.description === undefined && b.summary === undefined) {
        return err(400, 'validation_failed', 'Send at least one of title, description or summary.');
      }
      if (b.title !== undefined && (typeof b.title !== 'string' || !b.title.trim())) return err(400, 'validation_failed', 'title cannot be blank.');
      const invalid = this.invalidDescription(b, false);
      if (invalid) return invalid;
      if (typeof b.title === 'string') doc.title = b.title.trim();
      if (typeof b.description === 'string') doc.description = b.description.trim();
      if (typeof b.summary === 'string') Object.assign(doc, { summary: b.summary.trim(), summaryVersion: doc.version });
      return json(200, this.view(doc, true));
    }
    if (method === 'DELETE') {
      if (r.query.confirm !== 'true') return err(400, 'validation_failed', 'Pass confirm=true to delete an artifact.');
      this.docs.delete(doc.id);
      return new Response(null, { status: 204 });
    }
    return err(404, 'not_found', 'Not found.');
  }

  private sharing(doc: Doc, method: string, rest: string, b: RequestBody): Response {
    const state = () => ({
      artifactId: doc.id, isPublic: doc.isPublic, people: doc.people, domains: doc.domains, expiresAt: doc.expiresAt,
    });
    if (rest === '' && method === 'GET') return json(200, state());
    if (rest === '/people' && method === 'POST') {
      if (typeof b.email !== 'string' || !/^[^@\s]+@[^@\s]+$/.test(b.email)) return err(400, 'validation_failed', 'Invalid email.');
      if (doc.people.some((p) => p.email === b.email)) return json(200, { ...state(), notified: false });
      doc.people.push({ id: this.id('shr'), email: b.email, pending: true, createdAt: this.now() });
      return json(201, { ...state(), notified: true });
    }
    if (rest === '/domains' && method === 'POST') {
      if (typeof b.domain !== 'string' || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(b.domain)) return err(400, 'validation_failed', 'Invalid domain.');
      if (PUBLIC_PROVIDERS.has(b.domain.toLowerCase())) return err(400, 'validation_failed', `${b.domain} is a public email provider and cannot be shared with.`);
      if (doc.domains.some((d) => d.domain === b.domain)) return json(200, state());
      doc.domains.push({ id: this.id('dom'), domain: b.domain, createdAt: this.now() });
      return json(201, state());
    }
    let m = /^\/people\/(.+)$/.exec(rest);
    if (m && method === 'DELETE') {
      const email = decodeURIComponent(m[1]);
      const i = doc.people.findIndex((p) => p.email === email);
      if (i === -1) return err(404, 'not_found', 'Not shared with that person.');
      doc.people.splice(i, 1);
      return json(200, state());
    }
    m = /^\/domains\/(.+)$/.exec(rest);
    if (m && method === 'DELETE') {
      const domain = decodeURIComponent(m[1]);
      const i = doc.domains.findIndex((d) => d.domain === domain);
      if (i === -1) return err(404, 'not_found', 'Not shared with that domain.');
      doc.domains.splice(i, 1);
      return json(200, state());
    }
    if (rest === '/public' && method === 'PUT') {
      if (typeof b.isPublic !== 'boolean') return err(400, 'validation_failed', 'isPublic must be a boolean.');
      doc.isPublic = b.isPublic;
      return json(200, state());
    }
    if (rest === '/expiry' && method === 'PUT') {
      const m2 = /^(\d+)([hd])$/.exec(String(b.expiresIn));
      if (b.expiresIn === 'forever') doc.expiresAt = null;
      else if (m2) doc.expiresAt = new Date(this.clock + Number(m2[1]) * (m2[2] === 'h' ? 3600e3 : 86400e3)).toISOString();
      else return err(400, 'validation_failed', 'Invalid expiresIn.');
      return json(200, state());
    }
    return err(404, 'not_found', 'Not found.');
  }

  private comments(doc: Doc | undefined, me: string, r: LoggedRequest, b: RequestBody): Response {
    if (!doc || !this.canRead(doc, me)) return err(404, 'not_found', 'No such artifact.');
    if (r.method === 'GET') {
      if (r.query.status && r.query.status !== 'open' && r.query.status !== 'resolved') return err(400, 'validation_failed', 'Invalid status.');
      const since = r.query.since ? Date.parse(r.query.since) : undefined;
      if (since !== undefined && Number.isNaN(since)) return err(400, 'validation_failed', 'Invalid since.');
      const threads = [...this.threads.values()]
        .filter((t) => t.docId === doc.id)
        .filter((t) => !r.query.status || t.status === r.query.status)
        .filter((t) => since === undefined || Date.parse(t.comments[t.comments.length - 1].createdAt) > since);
      return json(200, { threads: threads.map((t) => this.threadView(t)) });
    }
    if (r.method === 'POST') {
      if (typeof b.body !== 'string' || !b.body.trim()) return err(400, 'validation_failed', 'Comment body is required.');
      const pos = b.position as Record<string, unknown> | undefined;
      if (pos?.snippet !== undefined && (typeof pos.snippet !== 'string' || pos.snippet.length < 8 || pos.snippet.length > 2000)) {
        return err(400, 'validation_failed', 'The snippet must be 8 to 2000 characters of the rendered artifact.');
      }
      const at = this.now();
      const t: Thread = {
        id: this.id('thr'), docId: doc.id, author: me, status: 'open', anchor: pos ?? null, createdAt: at, resolvedAt: null,
        comments: [{ id: this.id('cmt'), author: me, body: b.body, createdAt: at }],
      };
      this.threads.set(t.id, t);
      return json(201, { ...this.threadView(t), mentions: { notified: [], shared: [], awaitingAccess: [] } });
    }
    return err(404, 'not_found', 'Not found.');
  }

  /** The canvas a document holds, for the canvas routes. */
  canvasOf(doc: Doc): { nodes: FakeNode[]; edges: FakeEdge[]; kite?: { theme?: Record<string, unknown>; assets?: Record<string, { svg: string; type: string; name?: string }> } } {
    const c = JSON.parse(doc.content);
    return { nodes: c.nodes ?? [], edges: c.edges ?? [], ...(c.kite ? { kite: c.kite } : {}) };
  }

  /**
   * Kite's canvas image, with its checks and headers. The body is not a real
   * drawing: it names what was asked for after the format's first bytes, so a
   * test can see what reached the server and what was written.
   */
  private canvasImage(doc: Doc, r: LoggedRequest): Response {
    if (!this.canvasImageApi) return err(404, 'not_found', 'No such endpoint.');
    const q = r.query;
    const format = q.format ?? 'png';
    if (format !== 'png' && format !== 'svg') return err(400, 'validation_failed', 'format must be "png" or "svg".');
    if (q.scale !== undefined && !(Number(q.scale) >= 1 && Number(q.scale) <= 3)) return err(400, 'validation_failed', 'scale must be a number from 1 to 3.');
    let version = doc.version;
    let content = doc.content;
    if (q.version !== undefined) {
      const old = doc.history.find((h) => h.version === Number(q.version));
      if (!old) return err(404, 'not_found', `No version ${q.version} of this artifact.`);
      version = old.version;
      content = old.content;
    }
    if (q.node !== undefined && !(JSON.parse(content).nodes ?? []).some((n: { id: string }) => n.id === q.node)) {
      return err(400, 'validation_failed', `This canvas has no node "${q.node}" at version ${version}.`);
    }
    const asked = JSON.stringify({ format, version, node: q.node, scale: q.scale, padding: q.padding, background: q.background });
    const body = format === 'png'
      ? new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new TextEncoder().encode(asked)])
      : new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg"><!--${asked}--></svg>`);
    const name = `${doc.title.replace(/[/\\:*?"<>|]/g, ' ').trim() || 'canvas'}.${format}`;
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': format === 'png' ? 'image/png' : 'image/svg+xml',
        'Content-Disposition': `inline; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        'X-Canvas-Origin': '-32,-32',
        'X-Artifact-Version': String(version),
        ETag: '"fake"',
      },
    });
  }

  /** Kite's three canvas routes, enough of them to drive the plugin: reads, the outline, and ops. */
  private canvas(doc: Doc, method: string, rest: string, r: LoggedRequest, b: RequestBody): Response {
    if (doc.type !== 'canvas') {
      return err(400, 'validation_failed', `This is a ${doc.type} document, not a canvas. Read it with GET /api/artifacts/:id instead.`);
    }
    const c = this.canvasOf(doc);
    const header = { 'X-Artifact-Version': String(doc.version) };
    if (method === 'GET' && rest === '') {
      if (r.query.format === 'jsoncanvas-strict') {
        return json(200, { nodes: c.nodes.map(({ kite: _k, ...n }) => n), edges: c.edges.map(({ kite: _k, ...e }) => e) }, header);
      }
      return json(200, { ...c, kite: { ...(c.kite ?? {}), format: 'kite-canvas', formatVersion: 1, docId: doc.id, version: doc.version } }, header);
    }
    if (method === 'GET' && rest === '/image') return this.canvasImage(doc, r);
    if (method === 'GET' && rest === '/outline') {
      let nodes = c.nodes;
      if (r.query.frame) {
        const frame = nodes.find((n) => n.id === r.query.frame && n.type === 'group');
        if (!frame) return err(404, 'not_found', `No group "${r.query.frame}" on this canvas.`);
        nodes = nodes.filter((n) => n !== frame && n.x >= frame.x && n.y >= frame.y);
      }
      const tree = nodes.map((n) => ({
        id: n.id, type: n.type, summary: n.text ?? n.label ?? n.url ?? n.file ?? '', x: n.x, y: n.y, width: n.width, height: n.height,
      }));
      const right = Math.max(0, ...c.nodes.map((n) => n.x + n.width));
      return json(200, {
        docId: doc.id, version: doc.version,
        counts: { nodes: c.nodes.length, edges: c.edges.length, groups: c.nodes.filter((n) => n.type === 'group').length },
        bounds: c.nodes.length ? { x: 0, y: 0, width: right, height: 200 } : null,
        tree, freeSlot: { x: c.nodes.length ? right + 40 : 0, y: 0 },
      }, header);
    }
    if (method === 'POST' && rest === '/ops') {
      if (typeof b.baseVersion !== 'number') return err(400, 'validation_failed', 'baseVersion is required.');
      if (b.baseVersion !== doc.version) {
        return err(409, 'version_conflict', 'This artifact changed since the version you sent.', { currentVersion: doc.version, baseVersion: b.baseVersion });
      }
      if (!Array.isArray(b.ops) || b.ops.length === 0) return err(400, 'validation_failed', 'ops must be a non-empty list.');
      const ids: Record<string, string> = {};
      const touched: string[] = [];
      const resolve = (x: string) => ids[x] ?? x;
      const node = (id: string) => c.nodes.find((n) => n.id === resolve(id));
      for (const [i, op] of (b.ops as FakeOp[]).entries()) {
        const bad = (why: string) => err(400, 'validation_failed', `Operation ${i + 1} (${op.op}): ${why}`);
        if (op.op === 'add') {
          const id = this.id('n');
          const near = op.near ? node(op.near) : undefined;
          if (op.near && !near) return bad(`no node "${op.near}".`);
          const added = structuredClone({ x: near ? near.x + near.width + 40 : 0, y: near?.y ?? 0, width: 260, height: 140, ...op.node, id });
          if (added.kite?.icon?.name?.startsWith('asset:')) added.kite.icon.name = `asset:${resolve(added.kite.icon.name.slice(6))}`;
          c.nodes.push(added);
          if (op.tempId) ids[op.tempId] = id;
          touched.push(id);
        } else if (op.op === 'connect') {
          if (!node(op.from) || !node(op.to)) return bad('both ends must be nodes on the canvas.');
          const id = this.id('e');
          const { op: _o, tempId, from, to, ...rest } = op;
          c.edges.push({ ...rest, id, fromNode: resolve(from), toNode: resolve(to) });
          if (tempId) ids[tempId] = id;
          touched.push(id);
        } else if (op.op === 'disconnect') {
          const at = c.edges.findIndex((e) => e.id === op.id);
          if (at === -1) return bad(`no edge "${op.id}".`);
          c.edges.splice(at, 1);
          touched.push(op.id);
        } else if (op.op === 'delete') {
          const id = resolve(op.id);
          const before = c.nodes.length + c.edges.length;
          c.nodes = c.nodes.filter((n) => n.id !== id);
          c.edges = c.edges.filter((e) => e.id !== id && e.fromNode !== id && e.toNode !== id);
          if (c.nodes.length + c.edges.length === before) return bad(`no node or edge "${op.id}".`);
          touched.push(id);
        } else if (op.op === 'move' || op.op === 'resize' || op.op === 'update') {
          const target = node(op.id) ?? c.edges.find((e) => e.id === op.id);
          if (!target) return bad(`no node or edge "${op.id}".`);
          if (op.op === 'move') Object.assign(target, { x: op.x, y: op.y });
          if (op.op === 'resize') Object.assign(target, { width: op.width, height: op.height });
          if (op.op === 'update') {
            const { kite, ...set } = op.set ?? {};
            Object.assign(target, set);
            for (const key of op.unset ?? []) delete target[key];
            if (kite) {
              // Like Kite: a style merges key by key (null removes), an icon replaces.
              const next = { ...(target.kite ?? {}) };
              if (kite.style === null) delete next.style;
              else if (kite.style) {
                const style = { ...(next.style ?? {}), ...kite.style };
                for (const [k, v] of Object.entries(style)) if (v === null) delete style[k];
                next.style = style;
              }
              if (kite.icon === null) delete next.icon;
              else if (kite.icon) next.icon = { ...kite.icon, name: kite.icon.name.replace(/^asset:(.*)$/, (_: string, ref: string) => `asset:${resolve(ref)}`) };
              target.kite = next;
            }
          }
          touched.push(target.id);
        } else if (op.op === 'theme') {
          c.kite = { ...(c.kite ?? {}) };
          if (op.set === null) delete c.kite.theme;
          else c.kite.theme = { ...(c.kite.theme ?? {}), ...op.set };
        } else if (op.op === 'addAsset') {
          if (typeof op.svg !== 'string' || !op.svg.includes('<svg')) return bad('that is not an SVG.');
          const id = this.id('a');
          // The real Kite sanitises here; the fake keeps it as sent.
          c.kite = { ...(c.kite ?? {}), assets: { ...(c.kite?.assets ?? {}), [id]: { type: 'svg', svg: op.svg, ...(op.name ? { name: op.name } : {}) } } };
          if (op.tempId) ids[op.tempId] = id;
        } else {
          return bad('unknown operation.');
        }
      }
      if (b.dryRun === true) return json(200, { id: doc.id, version: doc.version, dryRun: true, applied: b.ops.length, ids, touched });
      this.seedEdit(doc, JSON.stringify(c));
      return json(200, { id: doc.id, version: doc.version, dryRun: false, applied: b.ops.length, ids, touched });
    }
    return err(404, 'not_found', 'No such endpoint.');
  }

  /** Kite 1.3.0's two version routes: the list, and one version shaped like the document. */
  private versions(doc: Doc, wanted: string | undefined, record = true): Response {
    const browserViews = (version: number) => {
      const opens = doc.opens.filter((o) => o.client === 'browser' && o.version === version);
      const ownerViews = opens.filter((o) => o.viewer === doc.owner).length;
      return { views: opens.length, ownerViews, otherViews: opens.length - ownerViews };
    };
    if (wanted === undefined) {
      return json(200, {
        artifactId: doc.id, slug: doc.slug, url: `${this.url}/a/${doc.slug}`, currentVersion: doc.version,
        publishedBy: { email: doc.owner, displayName: null }, retentionDays: 180,
        versions: [...doc.history].reverse().map((h) => ({
          version: h.version, createdAt: h.createdAt, kind: h.version === 1 ? 'published' : 'edited', type: h.type,
          title: h.title, bytes: Buffer.byteLength(h.content), isCurrent: h.version === doc.version, views: browserViews(h.version),
        })),
      });
    }
    if (!/^\d+$/.test(wanted) || Number(wanted) < 1) return err(400, 'validation_failed', 'version must be a whole number from 1 up.');
    const h = doc.history.find((x) => x.version === Number(wanted));
    if (!h) {
      return err(404, 'not_found', `This artifact has no version ${wanted}. It is at version ${doc.version}.`, { currentVersion: doc.version });
    }
    if (record) doc.opens.push({ viewer: doc.owner, version: h.version, client: 'api', at: this.now() });
    return json(200, {
      ...this.view(doc, true), type: h.type, title: h.title, content: h.content, version: h.version, updatedAt: h.createdAt,
      currentVersion: doc.version, isCurrent: h.version === doc.version,
    });
  }

  private viewer(email: string | null) {
    return email === null ? { kind: 'anonymous', id: 'anon_1' } : { kind: 'user', email, displayName: null };
  }

  /** Kite 1.2.1's GET /api/artifacts/:id/views, from the seeded opens. */
  private documentViews(doc: Doc) {
    const browser = doc.opens.filter((o) => o.client === 'browser');
    const ownerViews = browser.filter((o) => o.viewer === doc.owner).length;
    const readers = [...new Set(browser.map((o) => o.viewer))];
    const last = browser[browser.length - 1];
    return {
      artifactId: doc.id, version: doc.version, latestVersionAt: doc.updatedAt, retentionDays: 180,
      totals: {
        views: browser.length, uniqueViewers: readers.length, anonymousViewers: readers.filter((v) => v === null).length,
        ownerViews, otherViews: browser.length - ownerViews, otherViewers: readers.filter((v) => v !== doc.owner).length,
        agentFetches: doc.opens.length - browser.length,
      },
      lastViewedAt: last?.at ?? null, lastViewedVersion: last?.version ?? null,
      openedSinceLatestVersion: browser.some((o) => o.version === doc.version),
      viewers: readers.map((who) => {
        const mine = browser.filter((o) => o.viewer === who);
        return {
          viewer: this.viewer(who), isOwner: who === doc.owner, access: who === doc.owner ? 'owner' : 'public', views: mine.length,
          firstViewedAt: mine[0].at, lastViewedAt: mine[mine.length - 1].at, lastVersion: Math.max(...mine.map((o) => o.version)),
        };
      }),
      recent: [...doc.opens].reverse().map((o) => ({
        viewedAt: o.at, version: o.version, viewer: this.viewer(o.viewer), access: o.viewer === doc.owner ? 'owner' : 'public', client: o.client,
      })),
    };
  }

  private viewsSummary(me: string) {
    const artifacts = [...this.docs.values()].filter((d) => d.owner === me).map((d) => {
      const v = this.documentViews(d);
      return {
        artifactId: d.id, slug: d.slug, title: d.title, url: `${this.url}/a/${d.slug}`, version: d.version, latestVersionAt: d.updatedAt,
        views: v.totals.views, uniqueViewers: v.totals.uniqueViewers, ownerViews: v.totals.ownerViews, otherViews: v.totals.otherViews,
        lastViewedAt: v.lastViewedAt, lastViewedVersion: v.lastViewedVersion, openedSinceLatestVersion: v.openedSinceLatestVersion,
        agentFetches: v.totals.agentFetches,
      };
    });
    const opened = artifacts.filter((a) => a.views > 0).length;
    return {
      retentionDays: 180,
      totals: {
        documents: artifacts.length, opened, neverOpened: artifacts.length - opened,
        notOpenedSinceLatestVersion: artifacts.filter((a) => !a.openedSinceLatestVersion).length,
        views: artifacts.reduce((n, a) => n + a.views, 0),
      },
      artifacts,
    };
  }

  private canRead(doc: Doc, me: string): boolean {
    return doc.owner === me || doc.isPublic || doc.people.some((p) => p.email === me);
  }

  private expired(doc: Doc): boolean {
    return doc.expiresAt !== null && Date.parse(doc.expiresAt) < this.clock;
  }

  private view(doc: Doc, withContent: boolean) {
    const { content, owner, people, domains, placements, history, opens, ...rest } = doc;
    return {
      ...rest, ownerId: `usr_${owner}`, isPublic: doc.isPublic ? 1 : 0, url: `${this.url}/a/${doc.slug}`,
      ...(withContent ? { content } : {}),
    };
  }

  private commentView(c: Thread['comments'][number]) {
    return { id: c.id, author: { email: c.author, displayName: c.author.split('@')[0] }, body: c.body, createdAt: c.createdAt, deleted: false };
  }

  private threadView(t: Thread) {
    return {
      id: t.id, status: t.status, anchor: t.anchor, anchorLost: false, anchorDrifted: false,
      createdAt: t.createdAt, resolvedAt: t.resolvedAt, comments: t.comments.map((c) => this.commentView(c)),
    };
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function err(status: number, code: string, message: string, details?: Record<string, unknown>): Response {
  return json(status, { error: { code, message, ...(details ? { details } : {}) } });
}

interface RequestBody {
  [key: string]: unknown;
  type: string;
  name: string;
  title: string;
  description: string;
  summary: string;
  content: string;
  body: string;
  deviceCode: string;
  email: string;
  domain: string;
  expiresIn: string;
  label: string;
  status: string;
  workspaceId: string;
  isPublic: boolean;
  baseVersion: number;
}

type Style = { style?: Record<string, unknown> | null; icon?: { name: string } | null };
type FakeElement = { id: string; kite?: Style; [key: string]: unknown };
type FakeNode = FakeElement & { x: number; y: number; width: number; height: number };
type FakeEdge = FakeElement & { fromNode: string; toNode: string };
interface FakeOp {
  op: string;
  id: string;
  tempId: string;
  near: string;
  node: Partial<FakeNode>;
  from: string;
  to: string;
  set: { kite?: Style; [key: string]: unknown };
  unset: string[];
  name: string;
  svg: string;
  x: number;
  y: number;
  width: number;
  height: number;
}
