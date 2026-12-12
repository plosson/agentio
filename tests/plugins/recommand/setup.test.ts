import { expect, test } from 'bun:test';
import { fakeSetupContext } from '../../helpers/setup-context';
import { recommandProfileAdd, requireYesOnLive } from '../../../src/plugins/recommand/commands';
import { RecommandClient } from '../../../src/plugins/recommand/client';
import { fakeRecommand, LIVE_KEY, PLAYGROUND_KEY, SECRET } from './fake-recommand';

const fake = fakeRecommand();

test('a Test Network playground key is recorded as test-network, with the only company as default', async () => {
  const result = await recommandProfileAdd({ url: fake.url, apiKey: PLAYGROUND_KEY, apiSecret: SECRET }, fakeSetupContext({}));
  expect(result.credentials).toMatchObject({ environment: 'test-network', teamId: 'team_1', teamName: 'Sandbox', defaultCompanyId: 'c_1' });
  expect(result.suggestedProfileName).toBe('sandbox');
});

test('a live key is recorded as live', async () => {
  const result = await recommandProfileAdd({ url: fake.url, apiKey: LIVE_KEY, apiSecret: SECRET }, fakeSetupContext({}));
  expect(result.credentials.environment).toBe('live');
  expect(result.suggestedProfileName).toBe('default');
});

test('the secret is asked when not given, and a wrong key is AUTH_FAILED without echoing it', async () => {
  const context = fakeSetupContext({ 'API secret': 'secret_wrong' });
  const err = (await recommandProfileAdd({ url: fake.url, apiKey: PLAYGROUND_KEY }, context).catch((e) => e)) as { code: string; message: string };
  expect(err.code).toBe('AUTH_FAILED');
  expect(err.message).not.toContain('secret_wrong');
  expect(context.asked.map((s) => s.label)).toEqual(['API secret']);
});

test('requireYesOnLive only stops live teams', () => {
  const client = (environment: 'live' | 'playground' | 'test-network') => new RecommandClient({ url: fake.url, apiKey: 'k', apiSecret: 's', environment });
  expect(() => requireYesOnLive(client('live'), false, 'send')).toThrow('--yes');
  expect(() => requireYesOnLive(client('live'), true, 'send')).not.toThrow();
  expect(() => requireYesOnLive(client('test-network'), false, 'send')).not.toThrow();
  expect(() => requireYesOnLive(client('playground'), undefined, 'send')).not.toThrow();
});
