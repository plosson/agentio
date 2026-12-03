import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { withTempVault } from '../helpers/vault';
import { loadVault } from '../../src/vault/vault';
import { addProfileWithSetup } from '../../src/plugins/profile-host';
import { encodeToken } from '../../src/auth/token';
import { resetRemoteCache } from '../../src/auth/remote';

withTempVault('agentio-profile-host-test-', () => ({ config: { profiles: {} } }));

let setupRuns = 0;
const setup = async () => {
  setupRuns++;
  return { credentials: { botToken: 't' }, suggestedProfileName: 'bot' };
};
const originalLog = console.log;

beforeEach(() => {
  setupRuns = 0;
  console.log = () => {};
});
afterEach(() => {
  console.log = originalLog;
  delete process.env.AGENTIO_TOKEN;
  resetRemoteCache();
});

describe('profile add --description', () => {
  test('the description is saved with the new profile', async () => {
    await addProfileWithSetup('discourse', setup, { description: 'Team forum bot' });
    expect((await loadVault()).config.profiles.discourse).toEqual([{ name: 'bot', description: 'Team forum bot' }]);
  });

  test('an invalid description is refused before setup runs, so no sign-in is wasted', async () => {
    await expect(addProfileWithSetup('discourse', setup, { description: 'a\nb' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(addProfileWithSetup('discourse', setup, { description: 'x'.repeat(301) })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(setupRuns).toBe(0);
    expect((await loadVault()).config.profiles.discourse).toBeUndefined();
  });

  test('in remote mode a description is refused before setup runs: only the hub owner sets one', async () => {
    process.env.AGENTIO_TOKEN = encodeToken({ url: 'http://127.0.0.1:1', kid: 'kid', secret: 'secret' });
    resetRemoteCache();
    await expect(addProfileWithSetup('discourse', setup, { description: 'Team bot' })).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    expect(setupRuns).toBe(0);
  });
});
