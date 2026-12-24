import { required } from '../../src/utils/required';
import { describe, expect, test } from 'bun:test';
import { withTempVault } from '../helpers/vault';
import { loadVault, updateVault } from '../../src/vault/vault';
import { listProfileRefs, MAX_DESCRIPTION_LENGTH, setProfileReadOnly, updateProfileEntry } from '../../src/config/config-manager';
import { createApiKey, listApiKeys, revokeApiKey } from '../../src/auth/api-keys';
import { DAY_MS, queryUsage, recordUsage } from '../../src/usage/store';
import { chooseProfileName, deleteProfile, deleteProfileForKey, renameProfile, renameProfileForKey, saveProfile, saveProfileForKey } from '../../src/config/profile-store';

withTempVault('agentio-profile-store-test-', () => ({
  config: { profiles: { gmail: [{ name: 'me@example.com' }], github: ['octocat'] } },
}));

describe('chooseProfileName', () => {
  test('an explicit --profile wins, whatever the vault holds', async () => {
    expect(await chooseProfileName('gmail', { explicit: 'work', derived: 'me@example.com', readOnly: true })).toBe('work');
  });

  test('a free derived name is used as is', async () => {
    expect(await chooseProfileName('gmail', { derived: 'other@example.com' })).toBe('other@example.com');
    expect(await chooseProfileName('gmail', { derived: 'other@example.com', readOnly: true })).toBe('other@example.com');
  });

  test('a read-only profile for an account that already has one gets the -readonly suffix', async () => {
    expect(await chooseProfileName('gmail', { derived: 'me@example.com', readOnly: true })).toBe('me@example.com-readonly');
  });

  test('the suffix rule applies to every service, legacy string entries included', async () => {
    expect(await chooseProfileName('github', { derived: 'octocat', readOnly: true })).toBe('octocat-readonly');
  });

  test('a derived name never silently overwrites an existing profile', async () => {
    expect(await chooseProfileName('gmail', { derived: 'me@example.com' })).toBe('me@example.com-2');
    expect(await chooseProfileName('gmail', { explicit: 'me@example.com', derived: 'ignored' })).toBe('me@example.com');
  });
});

describe('saveProfile', () => {
  test('writes the entry and the credentials together', async () => {
    await saveProfile('discourse', 'bot', { botToken: 't', chatId: '1' }, { readOnly: true });
    const vault = await loadVault();
    expect(vault.config.profiles.discourse).toEqual([{ name: 'bot', readOnly: true }]);
    expect(vault.credentials.discourse).toEqual({ bot: { botToken: 't', chatId: '1' } });
  });

  test('replaces an existing profile in place, legacy string entries included', async () => {
    await saveProfile('github', 'octocat', { accessToken: 'new' });
    const vault = await loadVault();
    expect(vault.config.profiles.github).toEqual(['octocat']);
    expect(vault.credentials.github).toEqual({ octocat: { accessToken: 'new' } });
  });

  test('refuses a name that is empty or contains "/"', async () => {
    await expect(saveProfile('gmail', 'a/b', { a: 1 })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(saveProfile('gmail', ' ', { a: 1 })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect((await loadVault()).config.profiles.gmail).toEqual([{ name: 'me@example.com' }]);
  });

  test('is the inverse of deleteProfile', async () => {
    await saveProfile('gmail', 'new@example.com', { access_token: 'a' });
    expect(await deleteProfile('gmail', 'new@example.com')).toBe(true);
    const vault = await loadVault();
    expect(vault.config.profiles.gmail).toEqual([{ name: 'me@example.com' }]);
    expect(vault.credentials.gmail?.['new@example.com']).toBeUndefined();
  });
});

describe('the keyed operations', () => {
  const keyFor = async (scope: string[] | '*') => (await createApiKey({ name: 'k', allowedProfiles: scope, canManageProfiles: true }, 'https://hub')).key.id;

  test('save creates a free name and grants it to the key in one write', async () => {
    const key = await keyFor(['gmail/me@example.com']);
    expect(await saveProfileForKey(key, 'discourse', 'bot', { botToken: 't' }, { readOnly: true })).toBe('ok');
    const vault = await loadVault();
    expect(vault.config.profiles.discourse).toEqual([{ name: 'bot', readOnly: true }]);
    expect(vault.credentials.discourse).toEqual({ bot: { botToken: 't' } });
    expect((await listApiKeys())[0].allowedProfiles).toEqual(['gmail/me@example.com', 'discourse/bot']);
  });

  test('save replaces a name the key reaches, and refuses one it does not', async () => {
    const key = await keyFor(['gmail/me@example.com']);
    expect(await saveProfileForKey(key, 'gmail', 'me@example.com', { access_token: 'fresh' }, {})).toBe('ok');
    expect((await loadVault()).credentials.gmail).toEqual({ 'me@example.com': { access_token: 'fresh' } });

    // github/octocat exists but is outside the key's list, so nothing is written.
    expect(await saveProfileForKey(key, 'github', 'octocat', { accessToken: 'x' }, {})).toBe('denied');
    expect((await loadVault()).credentials.github).toBeUndefined();
  });

  test('a replace keeps the read-only flag the owner set, unless the write states one', async () => {
    await saveProfile('slack', 'ops', { webhookUrl: 'a' }, { readOnly: true });
    const key = await keyFor(['slack/ops']);
    // The repair case: fresh credentials, nothing said about the flag.
    expect(await saveProfileForKey(key, 'slack', 'ops', { webhookUrl: 'b' }, {})).toBe('ok');
    expect((await loadVault()).config.profiles.slack).toEqual([{ name: 'ops', readOnly: true }]);

    expect(await saveProfileForKey(key, 'slack', 'ops', { webhookUrl: 'c' }, { readOnly: false })).toBe('ok');
    expect((await loadVault()).config.profiles.slack).toEqual([{ name: 'ops' }]);
  });

  test('delete and rename say denied for what the key cannot reach, and a rename carries the scope with it', async () => {
    const key = await keyFor(['gmail/me@example.com']);
    expect(await deleteProfileForKey(key, 'github', 'octocat')).toBe('denied');
    expect(await renameProfileForKey(key, 'github', 'octocat', 'someone')).toBe('denied');
    expect((await loadVault()).config.profiles.github).toEqual(['octocat']);

    // A name nothing holds is absent, which is a different answer from denied.
    expect(await deleteProfileForKey(key, 'gmail', 'nope')).toBe('absent');

    expect(await renameProfileForKey(key, 'gmail', 'me@example.com', 'work')).toBe('ok');
    expect(await deleteProfileForKey(key, 'gmail', 'work')).toBe('ok');
  });

  test('a wildcard key reaches everything', async () => {
    const key = await keyFor('*');
    expect(await saveProfileForKey(key, 'github', 'octocat', { accessToken: 'x' }, {})).toBe('ok');
    expect(await deleteProfileForKey(key, 'github', 'octocat')).toBe('ok');
  });

  test('a revoked key stops reaching, even mid-request', async () => {
    const key = await keyFor(['gmail/me@example.com']);
    await revokeApiKey(key);
    expect(await deleteProfileForKey(key, 'gmail', 'me@example.com')).toBe('denied');
  });
});

describe('renameProfile', () => {
  test('moves the entry with its flag, the credentials, and every key scope naming it', async () => {
    await saveProfile('gmail', 'me@example.com', { access_token: 'a' }, { readOnly: true });
    const { key } = await createApiKey({ name: 'scoped', allowedProfiles: ['gmail/me@example.com', 'github/octocat'] }, 'https://hub');
    const { key: star } = await createApiKey({ name: 'star', allowedProfiles: '*' }, 'https://hub');

    expect(await renameProfile('gmail', 'me@example.com', 'work')).toBe('ok');
    const vault = await loadVault();
    expect(vault.config.profiles.gmail).toEqual([{ name: 'work', readOnly: true }]);
    expect(vault.credentials.gmail).toEqual({ work: { access_token: 'a' } });

    const keys = await listApiKeys();
    expect(required(keys.find((k) => k.id === key.id)).allowedProfiles).toEqual(['gmail/work', 'github/octocat']);
    expect(required(keys.find((k) => k.id === star.id)).allowedProfiles).toBe('*');
  });

  test('an unknown source, a taken target, and an invalid name each leave the vault alone', async () => {
    expect(await renameProfile('gmail', 'nope', 'work')).toBe('absent');
    await saveProfile('gmail', 'other@example.com', { access_token: 'b' });
    expect(await renameProfile('gmail', 'other@example.com', 'me@example.com')).toBe('taken');
    await expect(renameProfile('gmail', 'other@example.com', 'a/b')).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect((await loadVault()).credentials.gmail?.['other@example.com']).toEqual({ access_token: 'b' });
  });

  test('renaming to the same name keeps the credentials and is not a collision', async () => {
    await saveProfile('gmail', 'me@example.com', { access_token: 'a' }, { readOnly: true });
    expect(await renameProfile('gmail', 'me@example.com', 'me@example.com')).toBe('ok');
    const vault = await loadVault();
    expect(vault.credentials.gmail).toEqual({ 'me@example.com': { access_token: 'a' } });
    expect(vault.config.profiles.gmail).toEqual([{ name: 'me@example.com', readOnly: true }]);
    expect(await renameProfile('gmail', 'nope', 'nope')).toBe('absent');
  });

  test('a profile with no credentials stored still renames', async () => {
    expect(await renameProfile('github', 'octocat', 'hubber')).toBe('ok');
    const vault = await loadVault();
    expect(vault.config.profiles.github).toEqual(['hubber']);
    expect(vault.credentials.github).toBeUndefined();
  });
});

// An entry keeps the form it was stored in: a bare string stays one, an
// explicit `readOnly: false` stays, and keys agentio does not model survive.
// The Go port does the same.
describe('entries keep their stored form', () => {
  const seed = () => updateVault((vault) => {
    vault.config.profiles.slack = [
      'bare',
      { name: 'obj', readOnly: true, note: 'keep' } as never,
      { name: 'writable', readOnly: false, note: { x: 1 } } as never,
    ];
  });

  test('a rename changes only the name', async () => {
    await seed();
    expect(await renameProfile('slack', 'bare', 'bare2')).toBe('ok');
    expect(await renameProfile('slack', 'obj', 'obj2')).toBe('ok');
    expect(await renameProfile('slack', 'writable', 'writable2')).toBe('ok');
    expect((await loadVault()).config.profiles.slack).toEqual([
      'bare2',
      { name: 'obj2', readOnly: true, note: 'keep' },
      { name: 'writable2', readOnly: false, note: { x: 1 } },
    ] as never);
  });

  test('making an entry writable that already is changes nothing', async () => {
    await seed();
    expect(await setProfileReadOnly('slack', 'bare', false)).toBe(true);
    expect(await setProfileReadOnly('slack', 'writable', false)).toBe(true);
    expect((await loadVault()).config.profiles.slack).toEqual([
      'bare',
      { name: 'obj', readOnly: true, note: 'keep' },
      { name: 'writable', readOnly: false, note: { x: 1 } },
    ] as never);
  });

  test('flipping the flag keeps every other key', async () => {
    await seed();
    await setProfileReadOnly('slack', 'bare', true);
    await setProfileReadOnly('slack', 'obj', false);
    await setProfileReadOnly('slack', 'writable', true);
    expect((await loadVault()).config.profiles.slack).toEqual([
      { name: 'bare', readOnly: true },
      { name: 'obj', note: 'keep' },
      { name: 'writable', readOnly: true, note: { x: 1 } },
    ] as never);
  });

  // JSON text, so key order counts too: the vault is written as this text.
  const stored = async () => JSON.stringify((await loadVault()).config.profiles.slack);

  test('a save that replaces a profile, saying nothing of the flag, leaves every entry as stored', async () => {
    await seed();
    await saveProfile('slack', 'bare', { webhookUrl: 'a' });
    await saveProfile('slack', 'obj', { webhookUrl: 'b' });
    await saveProfile('slack', 'writable', { webhookUrl: 'c' });
    expect(await stored()).toBe(JSON.stringify([
      'bare',
      { name: 'obj', readOnly: true, note: 'keep' },
      { name: 'writable', readOnly: false, note: { x: 1 } },
    ]));
    expect((await loadVault()).credentials.slack).toEqual({ bare: { webhookUrl: 'a' }, obj: { webhookUrl: 'b' }, writable: { webhookUrl: 'c' } });
  });

  test('a save that states the flag changes the flag and nothing else', async () => {
    await seed();
    await saveProfile('slack', 'bare', { webhookUrl: 'a' }, { readOnly: true });
    await saveProfile('slack', 'obj', { webhookUrl: 'b' }, { readOnly: false });
    await saveProfile('slack', 'writable', { webhookUrl: 'c' }, { readOnly: false });
    expect(await stored()).toBe(JSON.stringify([
      { name: 'bare', readOnly: true },
      { name: 'obj', note: 'keep' },
      { name: 'writable', readOnly: false, note: { x: 1 } },
    ]));
    await saveProfile('slack', 'writable', { webhookUrl: 'd' }, { readOnly: true });
    await saveProfile('slack', 'obj', { webhookUrl: 'e' }, { readOnly: true });
    expect(await stored()).toBe(JSON.stringify([
      { name: 'bare', readOnly: true },
      { name: 'obj', note: 'keep', readOnly: true },
      { name: 'writable', readOnly: true, note: { x: 1 } },
    ]));
  });

  test('a hub save that replaces a profile keeps its entry too', async () => {
    await seed();
    const key = (await createApiKey({ name: 'k', allowedProfiles: '*', canManageProfiles: true }, 'https://hub')).key.id;
    expect(await saveProfileForKey(key, 'slack', 'bare', { webhookUrl: 'a' }, {})).toBe('ok');
    expect(await saveProfileForKey(key, 'slack', 'obj', { webhookUrl: 'b' }, {})).toBe('ok');
    expect(await saveProfileForKey(key, 'slack', 'writable', { webhookUrl: 'c' }, { readOnly: false })).toBe('ok');
    expect(await stored()).toBe(JSON.stringify([
      'bare',
      { name: 'obj', readOnly: true, note: 'keep' },
      { name: 'writable', readOnly: false, note: { x: 1 } },
    ]));
  });

  test('a new profile is still built afresh and goes last', async () => {
    await seed();
    await saveProfile('slack', 'new', { webhookUrl: 'a' });
    await saveProfile('slack', 'locked', { webhookUrl: 'b' }, { readOnly: true });
    await saveProfile('slack', 'open', { webhookUrl: 'c' }, { readOnly: false });
    expect(await stored()).toBe(JSON.stringify([
      'bare',
      { name: 'obj', readOnly: true, note: 'keep' },
      { name: 'writable', readOnly: false, note: { x: 1 } },
      { name: 'new' },
      { name: 'locked', readOnly: true },
      { name: 'open' },
    ]));
  });
});

describe('a rename moves the profile\'s usage', () => {
  const use = (service: string, profile: string, outcome = 'ok') => recordUsage({
    service, profile, command: `${service} list`, host: 'box', keyId: 'k1', keyName: 'laptop', outcome, version: '3.26.1',
  });
  const profiles = async () => (await queryUsage({ by: 'profile', since: DAY_MS })).map((r) => [r.group, r.count, r.failures]);

  test('the owner\'s rename moves every use, failures included, and only that service\'s', async () => {
    await saveProfile('gmail', 'me@example.com', { access_token: 'a' });
    await use('gmail', 'me@example.com');
    await use('gmail', 'me@example.com', 'auth_expired');
    await use('gdrive', 'me@example.com');
    expect(await renameProfile('gmail', 'me@example.com', 'work')).toBe('ok');
    expect(await profiles()).toEqual([['gmail/work', 2, 1], ['gdrive/me@example.com', 1, 0]]);
  });

  test('a key\'s rename on the hub moves the usage too', async () => {
    const { key } = await createApiKey({ name: 'k', allowedProfiles: '*' }, 'https://hub');
    await use('gmail', 'me@example.com');
    expect(await renameProfileForKey(key.id, 'gmail', 'me@example.com', 'work')).toBe('ok');
    expect(await profiles()).toEqual([['gmail/work', 1, 0]]);
  });

  test('a rename that fails moves nothing', async () => {
    await saveProfile('gmail', 'other@example.com', { access_token: 'b' });
    await use('gmail', 'other@example.com');
    await use('gmail', 'nope');
    expect(await renameProfile('gmail', 'nope', 'work')).toBe('absent');
    expect(await renameProfile('gmail', 'other@example.com', 'me@example.com')).toBe('taken');
    const { key } = await createApiKey({ name: 'narrow', allowedProfiles: ['github/octocat'] }, 'https://hub');
    expect(await renameProfileForKey(key.id, 'gmail', 'other@example.com', 'work')).toBe('denied');
    expect(await profiles()).toEqual([['gmail/nope', 1, 0], ['gmail/other@example.com', 1, 0]]);
  });

  test('a rename onto a name with old uses merges them; with no usage store, none is created', async () => {
    expect(await renameProfile('github', 'octocat', 'hubber')).toBe('ok');
    expect(await profiles()).toEqual([]);
    await use('github', 'old-name');
    await use('github', 'hubber');
    expect(await renameProfile('github', 'hubber', 'old-name')).toBe('ok');
    expect(await profiles()).toEqual([['github/old-name', 2, 0]]);
  });
});

describe('profile descriptions', () => {
  const entries = async () => (await loadVault()).config.profiles;

  test('a new profile stores its description, trimmed', async () => {
    await saveProfile('discourse', 'bot', { botToken: 't' }, { description: '  Team forum bot  ' });
    expect((await entries()).discourse).toEqual([{ name: 'bot', description: 'Team forum bot' }]);
  });

  test('an empty description is not stored at all', async () => {
    await saveProfile('discourse', 'bot', { botToken: 't' }, { description: '   ' });
    expect((await entries()).discourse).toEqual([{ name: 'bot' }]);
  });

  test('a description with a line break or over the limit is refused, and nothing is written', async () => {
    await expect(saveProfile('discourse', 'bot', { botToken: 't' }, { description: 'one\ntwo' }))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(saveProfile('discourse', 'bot', { botToken: 't' }, { description: 'x'.repeat(MAX_DESCRIPTION_LENGTH + 1) }))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect((await entries()).discourse).toBeUndefined();
    expect((await loadVault()).credentials.discourse).toBeUndefined();
  });

  test('a description at exactly the limit is accepted', async () => {
    const text = 'x'.repeat(MAX_DESCRIPTION_LENGTH);
    await saveProfile('discourse', 'bot', { botToken: 't' }, { description: text });
    expect((await entries()).discourse).toEqual([{ name: 'bot', description: text }]);
  });

  test('re-adding with fresh credentials keeps the description', async () => {
    await saveProfile('discourse', 'bot', { botToken: 't' }, { description: 'Team bot' });
    await saveProfile('discourse', 'bot', { botToken: 'new' });
    expect((await entries()).discourse).toEqual([{ name: 'bot', description: 'Team bot' }]);
  });

  test('re-adding with a new description replaces it', async () => {
    await saveProfile('discourse', 'bot', { botToken: 't' }, { description: 'Old' });
    await saveProfile('discourse', 'bot', { botToken: 't' }, { description: 'New' });
    expect((await entries()).discourse).toEqual([{ name: 'bot', description: 'New' }]);
  });

  test('a rename and a read-only toggle keep the description', async () => {
    await saveProfile('discourse', 'bot', { botToken: 't' }, { description: 'Team bot' });
    expect(await renameProfile('discourse', 'bot', 'forum')).toBe('ok');
    expect(await setProfileReadOnly('discourse', 'forum', true)).toBe(true);
    expect(await setProfileReadOnly('discourse', 'forum', false)).toBe(true);
    expect((await entries()).discourse).toEqual([{ name: 'forum', description: 'Team bot' }]);
  });

  test('updateProfileEntry sets, replaces and clears, on a bare-string entry too', async () => {
    expect(await updateProfileEntry('github', 'octocat', { description: ' Personal account ' })).toBe(true);
    expect((await entries()).github).toEqual([{ name: 'octocat', description: 'Personal account' }]);
    expect(await updateProfileEntry('github', 'octocat', { description: 'Work' })).toBe(true);
    expect((await entries()).github).toEqual([{ name: 'octocat', description: 'Work' }]);
    expect(await updateProfileEntry('github', 'octocat', { description: '' })).toBe(true);
    expect((await entries()).github).toEqual([{ name: 'octocat' }]);
  });

  test('updateProfileEntry keeps fields agentio does not model', async () => {
    await updateVault((vault) => { vault.config.profiles.slack = [{ name: 'obj', readOnly: true, note: 'keep' } as never]; });
    expect(await updateProfileEntry('slack', 'obj', { description: 'Ops' })).toBe(true);
    expect((await entries()).slack).toEqual([{ name: 'obj', readOnly: true, note: 'keep', description: 'Ops' }] as never);
  });

  test('updateProfileEntry changes the flag and the description together, or neither', async () => {
    await expect(updateProfileEntry('gmail', 'me@example.com', { readOnly: true, description: 'a\nb' }))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect((await entries()).gmail).toEqual([{ name: 'me@example.com' }]);
    expect(await updateProfileEntry('gmail', 'me@example.com', { readOnly: true, description: 'Personal' })).toBe(true);
    expect((await entries()).gmail).toEqual([{ name: 'me@example.com', readOnly: true, description: 'Personal' }]);
  });

  test('updateProfileEntry on a missing profile returns false and writes nothing', async () => {
    expect(await updateProfileEntry('gmail', 'nope', { description: 'x' })).toBe(false);
    expect((await entries()).gmail).toEqual([{ name: 'me@example.com' }]);
  });

  test('updateProfileEntry refuses an invalid description before looking for the profile', async () => {
    await expect(updateProfileEntry('gmail', 'nope', { description: 'a\rb' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(updateProfileEntry('gmail', 'me@example.com', { description: 'tab\there' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect((await entries()).gmail).toEqual([{ name: 'me@example.com' }]);
  });

  test('listProfileRefs carries the description, and omits it when there is none', async () => {
    await updateProfileEntry('gmail', 'me@example.com', { description: 'Personal mail' });
    const refs = await listProfileRefs();
    expect(refs).toContainEqual({ service: 'gmail', name: 'me@example.com', readOnly: undefined, description: 'Personal mail' });
    expect(refs.find((r) => r.service === 'github')).toEqual({ service: 'github', name: 'octocat', readOnly: undefined, description: undefined });
  });
});
