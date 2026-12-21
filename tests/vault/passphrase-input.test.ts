import { describe, expect, test } from 'bun:test';
import { MIN_PASSPHRASE_LEN, validatePassphrase } from '../../src/vault/passphrase-input';
import { CliError } from '../../src/utils/errors';

function refused(passphrase: string): CliError {
  try {
    validatePassphrase(passphrase);
  } catch (err) {
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).code).toBe('INVALID_PARAMS');
    return err as CliError;
  }
  throw new Error(`accepted ${JSON.stringify(passphrase)}`);
}

describe('validatePassphrase: a new passphrase must hold up to guessing', () => {
  test('the minimum is 16 characters', () => {
    expect(MIN_PASSPHRASE_LEN).toBe(16);
    refused('fifteen-chars-x');
    expect(() => validatePassphrase('sixteen-chars-xy')).not.toThrow();
  });

  test('length is counted in characters, not UTF-16 units: 8 emoji are 8, not 16', () => {
    refused('🔑'.repeat(8));
    expect(() => validatePassphrase('🔑🔒🗝️🛡️ vault is ok')).not.toThrow();
  });

  test('padding does not count: surrounding spaces are not characters of the passphrase', () => {
    refused(`   ${'short-one'}        `);
  });

  test('a long run of few distinct characters is refused', () => {
    for (const weak of ['a'.repeat(40), 'abababababababababab', '1234512345123451234', '            !            ']) refused(weak);
  });

  test('four ordinary words pass', () => {
    expect(() => validatePassphrase('correct horse battery staple')).not.toThrow();
    expect(() => validatePassphrase('tidy-otter-maple-crane')).not.toThrow();
  });

  test('the message says what is needed', () => {
    expect(refused('short').message).toContain('16');
  });
});
