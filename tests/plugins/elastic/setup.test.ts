import { expect, test } from 'bun:test';
import { fakeSetupContext } from '../../helpers/setup-context';
import { DEFAULT_CLOUD_URL, elasticProfileAdd } from '../../../src/plugins/elastic/commands';

const ES = 'https://es.example.com';
const KEY = 'SECRETKEY==';

async function refusal(promise: Promise<unknown>): Promise<{ message: string; suggestion?: string }> {
  const err = (await promise.catch((e) => e)) as { message: string; suggestion?: string };
  expect(err).toMatchObject({ code: 'INVALID_PARAMS' });
  return err;
}

test('a profile with no connection at all is refused, whether asked or given by flags', async () => {
  const asked = fakeSetupContext({ 'Elasticsearch URL': '', 'Kibana URL': '', 'Elastic Cloud API key': '' });
  expect((await refusal(elasticProfileAdd({}, asked))).message).toContain('No connection');
  await refusal(elasticProfileAdd({ esUrl: '' }, fakeSetupContext({})));
});

test('an API key without its URL is refused, and the key is never repeated', async () => {
  for (const options of [{ esApiKey: KEY }, { kibanaApiKey: KEY }, { esUrl: '', esApiKey: KEY }]) {
    const err = await refusal(elasticProfileAdd(options, fakeSetupContext({})));
    expect(`${err.message} ${err.suggestion ?? ''}`).not.toContain(KEY);
  }
});

test('a cloud URL without a cloud key is refused rather than dropped', async () => {
  await refusal(elasticProfileAdd({ esUrl: ES, esApiKey: KEY, cloudUrl: 'https://cloud.example.com' }, fakeSetupContext({})));
});

test('a URL that is not http(s) is refused, from a flag or an answer', async () => {
  await refusal(elasticProfileAdd({ esUrl: 'ftp://es.example.com', esApiKey: KEY }, fakeSetupContext({})));
  await refusal(elasticProfileAdd({ cloudApiKey: KEY, cloudUrl: 'file:///etc/passwd' }, fakeSetupContext({})));
  await refusal(elasticProfileAdd({}, fakeSetupContext({ 'Elasticsearch URL': 'javascript:alert(1)' })));
});

test('once a flag is given, nothing else is asked: a script is never stopped by a question', async () => {
  const context = fakeSetupContext({});
  const result = await elasticProfileAdd({ esUrl: ES, esApiKey: KEY }, context);
  expect(context.asked).toEqual([]);
  expect(result.credentials).toEqual({ elasticsearch: { url: ES, apiKey: KEY } });
});

test('a URL given alone has its key asked, so the key stays out of shell history', async () => {
  const context = fakeSetupContext({ 'Elasticsearch API key': ` ${KEY}\n` });
  const result = await elasticProfileAdd({ esUrl: ES }, context);
  expect(context.asked.map((s) => [s.label, s.kind])).toEqual([['Elasticsearch API key', 'secret']]);
  expect(result.credentials.elasticsearch?.apiKey).toBe(KEY);
});

test('an empty key for a given URL is refused, not saved', async () => {
  await refusal(elasticProfileAdd({ esUrl: ES, esApiKey: '   ' }, fakeSetupContext({})));
});

test('asked in a terminal, skipped connections stay out; the cloud gets the public API URL', async () => {
  const context = fakeSetupContext({ 'Elasticsearch URL': '', 'Kibana URL': 'kb.example.com', 'Kibana API key': 'KIBANA-SECRET', 'Elastic Cloud API key': 'CLOUD-SECRET' });
  const result = await elasticProfileAdd({}, context);
  expect(result.credentials).toEqual({ kibana: { url: 'https://kb.example.com', apiKey: 'KIBANA-SECRET' }, cloud: { url: DEFAULT_CLOUD_URL, apiKey: 'CLOUD-SECRET' } });
  expect(result.info ?? '').not.toMatch(/SECRET/);
});

test('setup never runs elastic: it works with no elastic on PATH', async () => {
  const path = process.env.PATH;
  process.env.PATH = '/nonexistent';
  try {
    expect((await elasticProfileAdd({ cloudApiKey: KEY }, fakeSetupContext({}))).credentials.cloud?.url).toBe(DEFAULT_CLOUD_URL);
  } finally {
    process.env.PATH = path;
  }
});
