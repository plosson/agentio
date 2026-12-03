import { describe, expect, test } from 'bun:test';
import { CliError } from '../../src/utils/errors';
import {
  descriptionSuffix,
  formatProfileListing,
  listProfileListings,
  strictListingFailure,
  updateProfile,
} from '../../src/utils/profile-commands';
import { withTempVault } from '../helpers/vault';
import { loadVault } from '../../src/vault/vault';

withTempVault('agentio-profile-commands-test-', () => ({
  config: { profiles: { gmail: [{ name: 'work', description: 'Work mail' }, { name: 'home' }] } },
}));

const expired = (name: string) =>
  new CliError('TOKEN_EXPIRED', `Token refresh failed for gmail profile "${name}": invalid_grant`, 'Reauth the profile');

describe('listProfileListings', () => {
  test('sorts profiles by name', async () => {
    const listings = await listProfileListings([{ name: 'zed' }, { name: 'alice' }, { name: 'mike' }]);
    expect(listings.map((l) => l.name)).toEqual(['alice', 'mike', 'zed']);
  });

  test('a profile that fails carries its error and the profiles after it are still described', async () => {
    const listings = await listProfileListings(
      [{ name: 'b@x' }, { name: 'leo@x' }, { name: 'a@x' }, { name: 'z@x', readOnly: true }],
      async (name) => {
        if (name === 'leo@x') throw expired(name);
        return ` - ${name}`;
      },
    );
    expect(listings).toEqual([
      { name: 'a@x', readOnly: undefined, info: ' - a@x' },
      { name: 'b@x', readOnly: undefined, info: ' - b@x' },
      {
        name: 'leo@x',
        readOnly: undefined,
        info: '',
        error: { code: 'TOKEN_EXPIRED', message: 'Token refresh failed for gmail profile "leo@x": invalid_grant' },
      },
      { name: 'z@x', readOnly: true, info: ' - z@x' },
    ]);
  });

  test('an error that is not a CliError is reported as UNKNOWN_ERROR', async () => {
    const [listing] = await listProfileListings([{ name: 'p' }], async () => {
      throw new Error('socket hang up');
    });
    expect(listing.error).toEqual({ code: 'UNKNOWN_ERROR', message: 'socket hang up' });
  });

  test('without a describer no credentials are read', async () => {
    const listings = await listProfileListings([{ name: 'p' }]);
    expect(listings).toEqual([{ name: 'p', readOnly: undefined, info: '' }]);
  });
});

describe('formatProfileListing', () => {
  test('prints the name, read-only marker and extra info', () => {
    expect(formatProfileListing({ name: 'work', readOnly: true, info: ' - w@x' })).toBe('work [read-only] - w@x');
  });

  test('ends with the description, after the extra info and after an error', () => {
    expect(formatProfileListing({ name: 'work', readOnly: true, info: ' - w@x', description: 'Work mail' }))
      .toBe('work [read-only] - w@x — Work mail');
    expect(formatProfileListing({ name: 'w', info: '', description: 'Work', error: { code: 'TOKEN_EXPIRED', message: 'reauth' } }))
      .toBe('w - ERROR TOKEN_EXPIRED: reauth — Work');
  });

  test('prints a failed profile with its error code and message on its own line', () => {
    const line = formatProfileListing({
      name: 'leo@x',
      info: '',
      error: { code: 'TOKEN_EXPIRED', message: 'reauth needed' },
    });
    expect(line).toBe('leo@x - ERROR TOKEN_EXPIRED: reauth needed');
  });
});

describe('strictListingFailure', () => {
  test('is null when every profile was listed', () => {
    expect(strictListingFailure('gmail', [{ name: 'a', info: '' }])).toBeNull();
  });

  test('names the failed profiles and carries the first failure code', () => {
    const failure = strictListingFailure('gmail', [
      { name: 'a', info: '' },
      { name: 'b', info: '', error: { code: 'TOKEN_EXPIRED', message: 'x' } },
      { name: 'c', info: '', error: { code: 'NETWORK_ERROR', message: 'y' } },
    ]);
    expect(failure?.code).toBe('TOKEN_EXPIRED');
    expect(failure?.message).toBe('2 of 3 gmail profiles failed: b, c');
  });
});

describe('descriptionSuffix', () => {
  test('is empty without a description', () => {
    expect(descriptionSuffix(undefined)).toBe('');
    expect(descriptionSuffix('')).toBe('');
  });
});

describe('listProfileListings descriptions', () => {
  test('each listing carries its profile\'s description, even when describing it failed', async () => {
    const listings = await listProfileListings(
      [{ name: 'work', description: 'Work mail' }, { name: 'home' }],
      async (name) => { if (name === 'work') throw new Error('boom'); return ' - h@x'; },
    );
    expect(listings).toEqual([
      { name: 'home', readOnly: undefined, description: undefined, info: ' - h@x' },
      { name: 'work', readOnly: undefined, description: 'Work mail', info: '', error: { code: 'UNKNOWN_ERROR', message: 'boom' } },
    ]);
  });
});

describe('updateProfile', () => {
  const gmail = async () => (await loadVault()).config.profiles.gmail;

  test('refuses a call that changes nothing', async () => {
    await expect(updateProfile('gmail', 'work', {})).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  });

  test('sets the description and says so', async () => {
    expect(await updateProfile('gmail', 'home', { description: 'Personal mail' })).toEqual(['Profile "home" description set']);
    expect(await gmail()).toEqual([{ name: 'work', description: 'Work mail' }, { name: 'home', description: 'Personal mail' }]);
  });

  test('an empty description clears it and says so', async () => {
    expect(await updateProfile('gmail', 'work', { description: '' })).toEqual(['Profile "work" description cleared']);
    expect(await gmail()).toEqual([{ name: 'work' }, { name: 'home' }]);
  });

  test('changes the flag and the description in one call', async () => {
    expect(await updateProfile('gmail', 'work', { readOnly: true, description: 'Work, read only' })).toEqual([
      'Profile "work" is now read-only',
      'Profile "work" description set',
    ]);
    expect(await gmail()).toEqual([{ name: 'work', readOnly: true, description: 'Work, read only' }, { name: 'home' }]);
  });

  test('a missing profile is PROFILE_NOT_FOUND', async () => {
    await expect(updateProfile('gmail', 'nope', { description: 'x' })).rejects.toMatchObject({ code: 'PROFILE_NOT_FOUND' });
  });

  test('an invalid description changes nothing, the flag included', async () => {
    await expect(updateProfile('gmail', 'work', { readOnly: true, description: 'a\nb' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(await gmail()).toEqual([{ name: 'work', description: 'Work mail' }, { name: 'home' }]);
  });
});
