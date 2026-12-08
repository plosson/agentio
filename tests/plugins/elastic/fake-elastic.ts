import { afterAll, beforeAll, beforeEach } from 'bun:test';

export interface SeenRequest {
  method: string;
  /** Path and query string, as the server received them. */
  url: string;
  authorization: string | null;
  xsrf: string | null;
  contentType: string | null;
  body: string;
}

type Responder = (request: SeenRequest) => Response | undefined;

/**
 * A local stand-in for Elasticsearch (under /es), Kibana (/kb) and the Cloud API (/cloud). It records
 * every request; `respond` decides the answer, else a small JSON echo. Fresh records for every test.
 */
export function fakeElastic() {
  let server: ReturnType<typeof Bun.serve>;
  const seen: SeenRequest[] = [];
  let responder: Responder = () => undefined;

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const request: SeenRequest = {
          method: req.method,
          url: url.pathname + url.search,
          authorization: req.headers.get('authorization'),
          xsrf: req.headers.get('kbn-xsrf'),
          contentType: req.headers.get('content-type'),
          body: await req.text(),
        };
        seen.push(request);
        return responder(request) ?? Response.json({ ok: true, method: request.method, url: request.url });
      },
    });
  });
  afterAll(() => server.stop(true));
  beforeEach(() => {
    seen.length = 0;
    responder = () => undefined;
  });

  return {
    seen,
    url: (prefix: 'es' | 'kb' | 'cloud') => `http://127.0.0.1:${server.port}/${prefix}`,
    respond(next: Responder) { responder = next; },
  };
}
