import { expect, spyOn, test } from 'bun:test';
import { fakeSetupContext } from '../../helpers/setup-context';
import { CONNECTION_INPUT, DEFAULT_CLOUD_URL, elasticProfileAdd } from '../../../src/plugins/elastic/commands';
import { fakeElastic } from './fake-elastic';

const fake = fakeElastic();
const KEY = 'SECRETKEY==';
const CONNECTION = 'What do you want to connect?';

async function refusal(promise: Promise<unknown>, code = 'INVALID_PARAMS'): Promise<{ message: string; suggestion?: string }> {
  const err = (await promise.catch((e) => e)) as { code: string; message: string; suggestion?: string };
  expect(err).toMatchObject({ code });
  return err;
}

test('a profile with no connection at all is refused, whether asked or given by flags', async () => {
  const asked = fakeSetupContext({ [CONNECTION]: 'several', 'Elasticsearch URL': '', 'Kibana URL': '', 'Elastic Cloud API key': '' });
  expect((await refusal(elasticProfileAdd({}, asked))).message).toContain('No connection');
  await refusal(elasticProfileAdd({ esUrl: '' }, fakeSetupContext({})));
  expect(fake.seen).toEqual([]);
});

test('an API key without its URL is refused, and the key is never repeated', async () => {
  for (const options of [{ esApiKey: KEY }, { kibanaApiKey: KEY }, { esUrl: '', esApiKey: KEY }]) {
    const err = await refusal(elasticProfileAdd(options, fakeSetupContext({})));
    expect(`${err.message} ${err.suggestion ?? ''}`).not.toContain(KEY);
  }
});

test('a cloud URL without a cloud key is refused rather than dropped', async () => {
  await refusal(elasticProfileAdd({ esUrl: fake.url('es'), esApiKey: KEY, cloudUrl: fake.url('cloud') }, fakeSetupContext({})));
  expect(fake.seen).toEqual([]);
});

test('a URL that is not http(s) is refused, from a flag or an answer', async () => {
  await refusal(elasticProfileAdd({ esUrl: 'ftp://es.example.com', esApiKey: KEY }, fakeSetupContext({})));
  await refusal(elasticProfileAdd({ cloudApiKey: KEY, cloudUrl: 'file:///etc/passwd' }, fakeSetupContext({})));
  await refusal(elasticProfileAdd({}, fakeSetupContext({ [CONNECTION]: 'elasticsearch', 'Elasticsearch URL': 'javascript:alert(1)' })));
});

test('an empty key for a given URL is refused, not saved', async () => {
  await refusal(elasticProfileAdd({ esUrl: fake.url('es'), esApiKey: '   ' }, fakeSetupContext({})));
});

test('once a flag is given, nothing else is asked: a script is never stopped by a question', async () => {
  const context = fakeSetupContext({});
  const result = await elasticProfileAdd({ esUrl: fake.url('es'), esApiKey: KEY }, context);
  expect(context.asked).toEqual([]);
  expect(result.credentials).toEqual({ elasticsearch: { url: fake.url('es'), apiKey: KEY } });
});

test('a URL given alone has its key asked, so the key stays out of shell history', async () => {
  const context = fakeSetupContext({ 'Elasticsearch API key': ` ${KEY}\n` });
  const result = await elasticProfileAdd({ esUrl: fake.url('es') }, context);
  expect(context.asked.map((s) => [s.label, s.kind])).toEqual([['Elasticsearch API key', 'secret']]);
  expect(result.credentials.elasticsearch?.apiKey).toBe(KEY);
});

test('every connection is checked with its own key before anything is saved', async () => {
  const context = fakeSetupContext({ [CONNECTION]: 'several', 'Elasticsearch URL': fake.url('es'), 'Elasticsearch API key': 'ES-SECRET', 'Kibana URL': fake.url('kb'), 'Kibana API key': 'KB-SECRET', 'Elastic Cloud API key': '' });
  const result = await elasticProfileAdd({}, context);
  expect(fake.seen.map((r) => [r.method, r.url, r.authorization])).toEqual([
    ['GET', '/es/_security/_authenticate', 'ApiKey ES-SECRET'],
    ['GET', '/kb/api/status', 'ApiKey KB-SECRET'],
  ]);
  expect(result.info ?? '').not.toMatch(/SECRET/);
});

test('the cloud key goes to the public Cloud API unless --cloud-url names another', async () => {
  const result = await elasticProfileAdd({ cloudApiKey: KEY, cloudUrl: fake.url('cloud') }, fakeSetupContext({}));
  expect(result.credentials.cloud).toEqual({ url: fake.url('cloud'), apiKey: KEY });
  expect(fake.seen.map((r) => r.url)).toEqual(['/cloud/api/v1/deployments']);
  expect(DEFAULT_CLOUD_URL).toBe('https://api.elastic-cloud.com');
});

test('a refused key is reported as AUTH_FAILED, and the profile is not saved', async () => {
  fake.respond(() => Response.json({ error: { type: 'security_exception', reason: 'unable to authenticate with provided credentials' }, status: 401 }, { status: 401 }));
  const err = await refusal(elasticProfileAdd({ esUrl: fake.url('es'), esApiKey: KEY }, fakeSetupContext({})), 'AUTH_FAILED');
  expect(err.message).toContain('unable to authenticate');
  expect(`${err.message} ${err.suggestion ?? ''}`).not.toContain(KEY);
});

test('a connection that does not answer is refused, even when another one does', async () => {
  const err = await refusal(elasticProfileAdd({ esUrl: fake.url('es'), esApiKey: KEY, kibanaUrl: 'http://127.0.0.1:1', kibanaApiKey: KEY }, fakeSetupContext({})), 'NETWORK_ERROR');
  expect(err.message).toContain('Kibana');
});

test('in a terminal, the kind of connection is asked first, each choice saying what it is for', () => {
  expect(CONNECTION_INPUT.label).toBe(CONNECTION);
  expect(CONNECTION_INPUT.kind).toBe('choice');
  expect(CONNECTION_INPUT.choices?.map((c) => c.value)).toEqual(['elasticsearch', 'cloud', 'kibana', 'several']);
  expect(CONNECTION_INPUT.choices?.find((c) => c.value === 'elasticsearch')?.label).toContain('Elastic Cloud');
});

test('choosing the Elastic Cloud API asks for its key only, and checks it against the public Cloud API', async () => {
  // A stubbed fetch: a test never reaches the real Cloud API.
  const calls: string[] = [];
  const stub = spyOn(globalThis, 'fetch').mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
    calls.push(`${String(input)} ${new Headers(init?.headers).get('authorization')}`);
    return Response.json({ deployments: [] });
  }) as typeof fetch);
  try {
    const context = fakeSetupContext({ [CONNECTION]: 'cloud', 'Elastic Cloud API key': KEY });
    const result = await elasticProfileAdd({}, context);
    expect(context.asked.map((s) => s.label)).toEqual([CONNECTION, 'Elastic Cloud API key']);
    expect(context.asked[1].required).not.toBe(false);
    expect(result.credentials).toEqual({ cloud: { url: DEFAULT_CLOUD_URL, apiKey: KEY } });
    expect(calls).toEqual([`${DEFAULT_CLOUD_URL}/api/v1/deployments ApiKey ${KEY}`]);
  } finally {
    stub.mockRestore();
  }
});

test('choosing Elasticsearch asks its URL and key only; the URL cannot be left empty', async () => {
  const context = fakeSetupContext({ [CONNECTION]: 'elasticsearch', 'Elasticsearch URL': fake.url('es'), 'Elasticsearch API key': KEY });
  const result = await elasticProfileAdd({}, context);
  expect(context.asked.map((s) => s.label)).toEqual([CONNECTION, 'Elasticsearch URL', 'Elasticsearch API key']);
  expect(context.asked[1].help).not.toContain('skip');
  expect(result.credentials).toEqual({ elasticsearch: { url: fake.url('es'), apiKey: KEY } });
  await refusal(elasticProfileAdd({}, fakeSetupContext({ [CONNECTION]: 'elasticsearch', 'Elasticsearch URL': '' })));
});

test('an empty cloud key is refused when the Elastic Cloud API was chosen', async () => {
  await refusal(elasticProfileAdd({}, fakeSetupContext({ [CONNECTION]: 'cloud', 'Elastic Cloud API key': '  ' })));
});

test('an answer that is not one of the choices is refused', async () => {
  await refusal(elasticProfileAdd({}, fakeSetupContext({ [CONNECTION]: 'everything' })));
  expect(fake.seen).toEqual([]);
});

test('a key without the cluster monitor privilege is accepted: only the key itself is checked', async () => {
  // As Elasticsearch answers a key limited to some indices: GET / is refused, _authenticate is not.
  fake.respond((r) => (r.url === '/es/_security/_authenticate'
    ? Response.json({ username: 'u', authentication_type: 'api_key' })
    : Response.json({ error: { type: 'security_exception', reason: 'action [cluster:monitor/main] is unauthorized' } }, { status: 403 })));
  const result = await elasticProfileAdd({ esUrl: fake.url('es'), esApiKey: KEY }, fakeSetupContext({}));
  expect(result.credentials.elasticsearch).toEqual({ url: fake.url('es'), apiKey: KEY });
  expect(fake.seen.map((r) => r.url)).toEqual(['/es/_security/_authenticate']);
});
