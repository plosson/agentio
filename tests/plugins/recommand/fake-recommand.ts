import { afterAll, beforeAll, beforeEach } from 'bun:test';

export interface SeenRequest {
  method: string;
  url: string;
  authorization: string | null;
  idempotencyKey: string | null;
  body: string;
}

export const LIVE_KEY = 'key_live';
export const PLAYGROUND_KEY = 'key_play';
export const SECRET = 'secret_DO_NOT_PRINT_42';

const basic = (key: string) => `Basic ${Buffer.from(`${key}:${SECRET}`).toString('base64')}`;

/**
 * A local stand-in for app.recommand.eu. The key decides the team: LIVE_KEY is a live team,
 * PLAYGROUND_KEY a Test Network playground. Records every request; fresh state for every test.
 */
export function fakeRecommand() {
  let server: ReturnType<typeof Bun.serve>;
  const seen: SeenRequest[] = [];
  const state = {
    companies: [{ id: 'c_1', name: 'Acme SRL', vatNumber: 'BE0123456749', enterpriseNumber: '0123456749', isVerified: true, isSmpRecipient: true }] as Record<string, unknown>[],
    documents: [] as Record<string, unknown>[],
  };

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const request: SeenRequest = {
          method: req.method,
          url: url.pathname + url.search,
          authorization: req.headers.get('authorization'),
          idempotencyKey: req.headers.get('idempotency-key'),
          body: await req.text(),
        };
        seen.push(request);
        const live = request.authorization === basic(LIVE_KEY);
        if (!live && request.authorization !== basic(PLAYGROUND_KEY)) {
          return Response.json({ success: false, errors: { root: ['Invalid API key'] } }, { status: 401 });
        }
        const path = url.pathname;
        if (path === '/api/core/auth/verify') return Response.json({ success: true });
        if (path === '/api/v1/playgrounds/current') {
          return live
            ? Response.json({ success: false, errors: { root: ['Not a playground'] } }, { status: 404 })
            : Response.json({ success: true, playground: { id: 'team_1', name: 'Sandbox', isPlayground: true, useTestNetwork: true } });
        }
        if (path === '/api/v1/companies' && req.method === 'GET') return Response.json({ success: true, companies: state.companies });
        if (path === '/api/v1/documents' && req.method === 'GET') {
          const page = Number(url.searchParams.get('page') ?? 1);
          const limit = Number(url.searchParams.get('limit') ?? 10);
          const type = url.searchParams.get('type');
          const list = state.documents.filter((d) => !type || d.type === type);
          return Response.json({ success: true, documents: list.slice((page - 1) * limit, page * limit), pagination: { page, limit, total: list.length, totalPages: Math.max(1, Math.ceil(list.length / limit)) } });
        }
        if (/^\/api\/v1\/documents\/[^/]+$/.test(path) && req.method === 'DELETE') return Response.json({ success: true });
        if (/^\/api\/v1\/c_[^/]+\/send$/.test(path)) return Response.json({ success: true, id: 'doc_new', peppolMessageId: 'msg_1' });
        if (/^\/api\/v1\/c_[^/]+\/generate$/.test(path)) return Response.json({ success: true, xml: '<Invoice/>', documentType: 'invoice' });
        if (path === '/api/v1/webhooks') return Response.json({ success: true, webhooks: [{ id: 'wh_1', url: 'https://example.com/hook', secret: 'whsec_VERY_SECRET' }] });
        return Response.json({ success: false, errors: { root: [`No route ${req.method} ${path}`] } }, { status: 404 });
      },
    });
  });
  afterAll(() => server.stop(true));
  beforeEach(() => {
    seen.length = 0;
    state.documents = [];
  });

  return { seen, state, get url() { return `http://127.0.0.1:${server.port}`; } };
}
