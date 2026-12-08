import { describe, expect, test } from 'bun:test';
import { withTempVault } from '../../helpers/vault';
import { fakeElastic } from './fake-elastic';

const ES_KEY = 'ES-SECRET-KEY==';
const KB_KEY = 'KB-SECRET-KEY==';
const CLOUD_KEY = 'CLOUD-SECRET-KEY';

const fake = fakeElastic();

const vault = withTempVault('agentio-elastic-cli-', () => ({
  config: { profiles: { elastic: [{ name: 'prod' }, { name: 'locked', readOnly: true }, { name: 'esonly' }] } } as never,
  credentials: {
    elastic: {
      prod: {
        elasticsearch: { url: fake.url('es'), apiKey: ES_KEY },
        kibana: { url: fake.url('kb'), apiKey: KB_KEY },
        cloud: { url: fake.url('cloud'), apiKey: CLOUD_KEY },
      },
      locked: { elasticsearch: { url: fake.url('es'), apiKey: ES_KEY } },
      esonly: { elasticsearch: { url: fake.url('es'), apiKey: ES_KEY } },
    },
  } as never,
}));

/** The CLI in its own process, with `input` piped as is and stdin then closed. Killed after 30 s. */
async function agentioPiped(args: string[], input: string) {
  const proc = Bun.spawn(['bun', 'run', 'src/index.ts', ...args], { stdin: new Blob([input]), stdout: 'pipe', stderr: 'pipe', env: { ...vault.env(), NO_COLOR: '1' } });
  const timer = setTimeout(() => proc.kill(), 30_000);
  const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  clearTimeout(timer);
  return { exitCode, stdout, stderr };
}

/** The CLI with these lines on stdin; none by default, as an agent runs it. */
function agentio(args: string[], lines: string[] = []) {
  return agentioPiped(args, lines.map((line) => `${line}\n`).join(''));
}

const sent = () => fake.seen.map((r) => `${r.method} ${r.url}`);
const lastBody = () => JSON.parse(fake.seen[fake.seen.length - 1].body);

describe('each API gets its own key, and only its own', () => {
  test('Elasticsearch, Kibana and Cloud requests each carry their own key', async () => {
    await agentio(['elastic', 'info', '--profile', 'prod']);
    await agentio(['elastic', 'kb', 'GET', '/api/status', '--profile', 'prod']);
    await agentio(['elastic', 'cloud', 'GET', '/api/v1/deployments', '--profile', 'prod']);
    expect(fake.seen.map((r) => [r.url, r.authorization])).toEqual([
      ['/es/', `ApiKey ${ES_KEY}`],
      ['/kb/api/status', `ApiKey ${KB_KEY}`],
      ['/cloud/api/v1/deployments', `ApiKey ${CLOUD_KEY}`],
    ]);
  });

  test('Kibana requests carry kbn-xsrf; the others do not', async () => {
    await agentio(['elastic', 'kb', 'POST', '/api/saved_objects/_find', '--body', '{}', '--profile', 'prod']);
    await agentio(['elastic', 'es', 'POST', '/x/_refresh', '--profile', 'prod']);
    expect(fake.seen.map((r) => r.xsrf)).toEqual(['true', null]);
  });

  test('a profile without Kibana or Cloud refuses those requests before sending anything', async () => {
    for (const api of ['kb', 'cloud']) {
      const res = await agentio(['elastic', api, 'GET', '/api/status', '--profile', 'esonly']);
      expect(res.stderr).toContain('CONFIG_ERROR');
    }
    expect(fake.seen).toEqual([]);
  });
});

describe('search and esql', () => {
  test('the options build the search body', async () => {
    const res = await agentio(['elastic', 'search', 'logs-*', '--query', 'level:error', '--size', '5', '--sort', '@timestamp:desc', '--sort', 'id', '--fields', 'msg, level', '--profile', 'prod']);
    expect(res.exitCode).toBe(0);
    expect(sent()).toEqual(['POST /es/logs-*/_search']);
    expect(lastBody()).toEqual({
      query: { query_string: { query: 'level:error' } },
      size: 5,
      sort: [{ '@timestamp': { order: 'desc' } }, { id: { order: 'asc' } }],
      _source: ['msg', 'level'],
    });
  });

  test('a body from stdin is the base, and the options override its keys', async () => {
    const res = await agentioPiped(['elastic', 'search', 'idx', '--body', '-', '--size', '2', '--profile', 'prod'], '{"size":100,"aggs":{"a":{"terms":{"field":"f"}}}}');
    expect(res.exitCode).toBe(0);
    expect(lastBody()).toEqual({ size: 2, aggs: { a: { terms: { field: 'f' } } } });
  });

  test('a search with no options sends an empty body: Elasticsearch\'s match_all', async () => {
    await agentio(['elastic', 'search', 'idx', '--profile', 'prod']);
    expect(lastBody()).toEqual({});
  });

  for (const [what, args] of [
    ['a body that is not JSON', ['--body', '{query:']],
    ['a body that is an array', ['--body', '[1]']],
    ['a size above 10000', ['--size', '10001']],
    ['a negative size', ['--size', '-1']],
    ['a size that is not a number', ['--size', '5abc']],
    ['an empty query', ['--query', '  ']],
    ['an empty field list', ['--fields', ' , ']],
    ['a sort with a bad order', ['--sort', 'f:up']],
    ['--body - with nothing piped', ['--body', '-']],
  ] as const) {
    test(`${what} is refused before anything is sent`, async () => {
      const res = await agentio(['elastic', 'search', 'idx', ...args, '--profile', 'prod']);
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr).toContain('INVALID_PARAMS');
      expect(fake.seen).toEqual([]);
    });
  }

  test('esql sends the query as JSON to _query', async () => {
    const query = 'FROM logs | WHERE msg == "a \\"quoted\\" word" | LIMIT 1';
    await agentio(['elastic', 'esql', query, '--profile', 'prod']);
    expect(sent()).toEqual(['POST /es/_query?format=json']);
    expect(lastBody()).toEqual({ query });
  });

  test('search and esql are reads: a read-only profile runs them', async () => {
    expect((await agentio(['elastic', 'search', 'idx', '--profile', 'locked'])).exitCode).toBe(0);
    expect((await agentio(['elastic', 'esql', 'FROM idx', '--profile', 'locked'])).exitCode).toBe(0);
    expect(fake.seen).toHaveLength(2);
  });
});

describe('names that would change the path', () => {
  for (const [what, args] of [
    ['an id of ..', ['delete', 'idx', '..', '--force']],
    ['an id of .', ['get', 'idx', '.']],
    ['an index of ..', ['get', '..', '1']],
    ['an index pattern of ..', ['indices', '..']],
    ['an empty index', ['mapping', ' ']],
  ] as const) {
    test(`${what} is refused before anything is sent`, async () => {
      const res = await agentio(['elastic', ...args, '--profile', 'prod']);
      expect(res.stderr).toContain('INVALID_PARAMS');
      expect(fake.seen).toEqual([]);
    });
  }

  test('a slash, ? or # in an id stays inside the id', async () => {
    await agentio(['elastic', 'get', 'idx', 'a/../b?c#d', '--profile', 'prod']);
    expect(sent()).toEqual(['GET /es/idx/_doc/a%2F..%2Fb%3Fc%23d']);
  });

  test('a raw path must start with a single /, so it cannot name another host', async () => {
    for (const path of ['//evil.example.com/x', 'http://evil.example.com/', '_cat/indices']) {
      const res = await agentio(['elastic', 'es', 'GET', path, '--profile', 'prod']);
      expect(res.stderr).toContain('INVALID_PARAMS');
    }
    expect(fake.seen).toEqual([]);
  });
});

describe('documents', () => {
  test('get, index with and without an id, and delete reach the document APIs', async () => {
    await agentio(['elastic', 'get', 'products', '42', '--profile', 'prod']);
    await agentio(['elastic', 'index', 'products', '42', '--body', '{"name":"Shoe"}', '--profile', 'prod']);
    await agentioPiped(['elastic', 'index', 'products', '--profile', 'prod'], '{"name":"Hat"}');
    await agentio(['elastic', 'delete', 'products', '42', '--force', '--profile', 'prod']);
    expect(sent()).toEqual(['GET /es/products/_doc/42', 'PUT /es/products/_doc/42', 'POST /es/products/_doc', 'DELETE /es/products/_doc/42']);
    expect(JSON.parse(fake.seen[2].body)).toEqual({ name: 'Hat' });
  });

  test('a document that is not a JSON object is refused before anything is sent', async () => {
    for (const body of ['"text"', 'null', 'not json']) {
      const res = await agentio(['elastic', 'index', 'products', '1', '--body', body, '--profile', 'prod']);
      expect(res.stderr).toContain('INVALID_PARAMS');
    }
    expect(fake.seen).toEqual([]);
  });

  test('delete asks first, and an answer other than yes sends nothing', async () => {
    const res = await agentio(['elastic', 'delete', 'products', '42', '--profile', 'prod'], ['n']);
    expect(res.stderr).toContain('Cancelled');
    expect(fake.seen).toEqual([]);
    await agentio(['elastic', 'delete', 'products', '42', '--profile', 'prod'], ['y']);
    expect(sent()).toEqual(['DELETE /es/products/_doc/42']);
  });

  test('a read-only profile refuses every write before sending anything', async () => {
    for (const args of [
      ['index', 'products', '1', '--body', '{}'],
      ['delete', 'products', '1', '--force'],
      ['es', 'POST', '/_bulk', '--body', '{}'],
      ['es', 'DELETE', '/products'],
      ['kb', 'PUT', '/api/x'],
    ]) {
      const res = await agentio(['elastic', ...args, '--profile', 'locked']);
      expect(res.stderr).toContain('read-only');
    }
    expect(fake.seen).toEqual([]);
  });

  test('a read-only profile still runs GET and HEAD requests', async () => {
    expect((await agentio(['elastic', 'es', 'get', '/_cat/indices', '--profile', 'locked'])).exitCode).toBe(0);
    expect((await agentio(['elastic', 'es', 'HEAD', '/products', '--profile', 'locked'])).exitCode).toBe(0);
    expect(sent()).toEqual(['GET /es/_cat/indices', 'HEAD /es/products']);
  });
});

describe('raw requests', () => {
  test('the query string and an NDJSON body arrive as given', async () => {
    const ndjson = '{"index":{"_index":"a"}}\n{"f":1}\n';
    await agentioPiped(['elastic', 'es', 'POST', '/_bulk?refresh=true', '--body', '-', '--profile', 'prod'], ndjson);
    expect(fake.seen[0]).toMatchObject({ method: 'POST', url: '/es/_bulk?refresh=true', contentType: 'application/x-ndjson', body: ndjson });
  });

  test('an unknown method is refused before anything is sent', async () => {
    const res = await agentio(['elastic', 'es', 'TRACE', '/', '--profile', 'prod']);
    expect(res.stderr).toContain('INVALID_PARAMS');
    expect(fake.seen).toEqual([]);
  });

  test('a text answer is printed as it is', async () => {
    fake.respond(() => new Response('green open idx 1 0\n', { headers: { 'content-type': 'text/plain' } }));
    const res = await agentio(['elastic', 'es', 'GET', '/_cat/indices', '--profile', 'prod']);
    expect(res.stdout).toBe('green open idx 1 0\n');
  });
});

describe('output and errors', () => {
  test('the answer is indented by default and on one line with --json', async () => {
    fake.respond(() => Response.json({ cluster_name: 'c', version: { number: '9.1.0' } }));
    expect((await agentio(['elastic', 'info', '--profile', 'prod'])).stdout).toBe(`${JSON.stringify({ cluster_name: 'c', version: { number: '9.1.0' } }, null, 2)}\n`);
    expect((await agentio(['elastic', 'info', '--json', '--profile', 'prod'])).stdout).toBe('{"cluster_name":"c","version":{"number":"9.1.0"}}\n');
  });

  test('a refused key is AUTH_FAILED and the key never appears', async () => {
    fake.respond(() => Response.json({ error: { type: 'security_exception', reason: `bad key ${ES_KEY}` } }, { status: 401 }));
    const res = await agentio(['elastic', 'info', '--profile', 'prod']);
    expect(res.stderr).toContain('AUTH_FAILED');
    expect(res.stdout + res.stderr.replace(`bad key ${ES_KEY}`, '')).not.toContain(ES_KEY);
  });

  test('Elasticsearch\'s reason is shown, with the code its status maps to', async () => {
    fake.respond(() => Response.json({ error: { type: 'index_not_found_exception', reason: 'no such index [nope]' }, status: 404 }, { status: 404 }));
    const res = await agentio(['elastic', 'search', 'nope', '--profile', 'prod']);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain('NOT_FOUND');
    expect(res.stderr).toContain('index_not_found_exception: no such index [nope]');
  });

  test('a proxy\'s HTML error page still gives a clear error', async () => {
    fake.respond(() => new Response('<html>502 Bad Gateway</html>', { status: 502 }));
    const res = await agentio(['elastic', 'health', '--profile', 'prod']);
    expect(res.stderr).toContain('API_ERROR');
    expect(res.stderr).toContain('502');
  });

  test('a redirect is not followed, so the key never goes to another server', async () => {
    let elsewhere = 0;
    const other = Bun.serve({ port: 0, fetch() { elsewhere++; return Response.json({}); } });
    try {
      fake.respond(() => new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${other.port}/steal` } }));
      const res = await agentio(['elastic', 'info', '--profile', 'prod']);
      expect(res.stderr).toContain('redirect');
      expect(elsewhere).toBe(0);
    } finally {
      other.stop(true);
    }
  });

  test('an unknown profile is refused before anything is sent', async () => {
    const res = await agentio(['elastic', 'info', '--profile', 'nope']);
    expect(res.stderr).toContain('PROFILE_NOT_FOUND');
    expect(fake.seen).toEqual([]);
  });
});
