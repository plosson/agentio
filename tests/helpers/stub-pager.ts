import { required } from '../../src/utils/required';
/** A local stand-in for Pocket Pager: records every POST and answers with `status` (202 accepts). */
export interface StubPager {
  server: ReturnType<typeof Bun.serve>;
  hits: Array<{ path: string; body: Record<string, unknown> }>;
  status: number;
  port: number;
  stop(): void;
}

export function startStubPager(): StubPager {
  const stub: StubPager = {
    hits: [],
    status: 202,
    port: 0,
    stop: () => stub.server.stop(true),
    server: undefined as unknown as ReturnType<typeof Bun.serve>,
  };
  stub.server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      stub.hits.push({ path: new URL(req.url).pathname, body: await req.json().catch(() => null) });
      return stub.status === 202
        ? Response.json({ id: 'p1', status: 'accepted', view_url: 'http://127.0.0.1/v/p1' }, { status: 202 })
        : new Response('{}', { status: stub.status });
    },
  });
  stub.port = required(stub.server.port);
  return stub;
}
