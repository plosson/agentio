import { describe, expect, test } from 'bun:test';
import { logReason, readJson } from '../../src/daemon/http';
import { CliError } from '../../src/utils/errors';

const request = (body: string) => new Request('http://hub/x', { method: 'POST', body });

async function codeOf(body: string): Promise<string | undefined> {
  try {
    await readJson(request(body));
  } catch (err) {
    expect(err).toBeInstanceOf(CliError);
    return (err as CliError).code;
  }
  return undefined;
}

describe('readJson', () => {
  test('a JSON object comes back as is, empty or not', async () => {
    expect(await readJson<object>(request('{}'))).toEqual({});
    expect(await readJson<object>(request('{"a":[1,null],"b":{"c":"d"}}'))).toEqual({ a: [1, null], b: { c: 'd' } });
  });

  test('anything but a JSON object is INVALID_PARAMS, never a TypeError later', async () => {
    for (const body of ['null', '42', '0', '-1.5', 'true', 'false', '"text"', '""', '[]', '[{}]', '[1,2]']) {
      expect(await codeOf(body)).toBe('INVALID_PARAMS');
    }
  });

  test('a body that is not JSON, or none at all, is INVALID_PARAMS', async () => {
    for (const body of ['', 'not json', '{', '{"a":}', "{'a':1}", 'undefined', 'NaN']) {
      expect(await codeOf(body)).toBe('INVALID_PARAMS');
    }
  });
});

describe('logReason', () => {
  test('an Error gives its message cut to 200 characters; anything else gives the fallback', () => {
    expect(logReason(new Error('short'), 'fb')).toBe('short');
    expect(logReason(new Error('x'.repeat(500)), 'fb')).toBe('x'.repeat(200));
    expect(logReason(new Error(''), 'fb')).toBe('');
    for (const thrown of ['a string', 42, null, undefined, { message: 'not an Error' }]) {
      expect(logReason(thrown, 'fb')).toBe('fb');
    }
  });
});
