import { afterEach, describe, expect, test } from 'bun:test';
import { FalcoClient } from '../../../src/plugins/falco/client';
import { fieldsFromOptions, normalizeVat } from '../../../src/plugins/falco/customer-commands';
import type { FalcoCredentials } from '../../../src/plugins/falco/types';
import { CliError } from '../../../src/utils/errors';

const credentials: FalcoCredentials = {
  refreshToken: 'refresh',
  refreshExpiryDate: Date.now() + 86_400_000,
  accessToken: 'access',
  expiryDate: Date.now() + 600_000,
  organizationId: 'org/1',
  userId: 'user-1',
  userEmail: 'pierre@example.com',
};

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

interface Call {
  url: string;
  method: string;
  body: Record<string, unknown>;
}

/** Answer each request with `answer(callIndex)`, recording what was asked. */
function stubFetch(answer: (index: number, call: Call) => Response): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = {
      url: String(input),
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    return answer(calls.length - 1, call);
  }) as typeof fetch;
  return calls;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const customers = (n: number, prefix = 'c') =>
  Array.from({ length: n }, (_, i) => ({ Id: `${prefix}${i}`, Name: `Customer ${i}` }));

async function rejection(promise: Promise<unknown>): Promise<CliError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(CliError);
    return error as CliError;
  }
  throw new Error('expected a rejection');
}

describe('listAllCustomers', () => {
  test('counts pages, not rows, and stops on the first short page', async () => {
    const calls = stubFetch((i) => json({ Customers: i < 2 ? customers(50, `p${i}-`) : customers(3, 'last-') }));
    const all = await new FalcoClient(credentials).listAllCustomers();
    expect(all).toHaveLength(103);
    expect(calls.map((c) => c.body.Offset)).toEqual([0, 1, 2]);
  });

  test('an exact multiple of 50 needs one empty page to finish', async () => {
    const calls = stubFetch((i) => json({ Customers: i === 0 ? customers(50) : [] }));
    expect(await new FalcoClient(credentials).listAllCustomers()).toHaveLength(50);
    expect(calls).toHaveLength(2);
  });

  test('an empty or missing body is an empty list, not a crash', async () => {
    stubFetch(() => new Response('', { status: 200 }));
    expect(await new FalcoClient(credentials).listAllCustomers()).toEqual([]);
  });

  test('a server that never runs out of pages is cut off', async () => {
    stubFetch(() => json({ Customers: customers(50) }));
    const error = await rejection(new FalcoClient(credentials).listAllCustomers());
    expect(error.code).toBe('API_ERROR');
  });

  test('escapes the organization ID in the path and passes the filter', async () => {
    const calls = stubFetch(() => json({ Customers: [] }));
    await new FalcoClient(credentials).listAllCustomers('acme');
    expect(calls[0].url).toEndWith('/api.billing/customers/org%2F1/page');
    expect(calls[0].body.FilterGlobal).toBe('acme');
  });
});

describe('checkVatNumber', () => {
  test('an unknown number is null, though the server answers 400', async () => {
    stubFetch(() => json({ Details: 'No result provided for vat: BE0000000000' }, 400));
    expect(await new FalcoClient(credentials).checkVatNumber('BE0000000000')).toBeNull();
  });

  test('any other 400 is still an error', async () => {
    stubFetch(() => json({ Details: 'Malformed VAT' }, 400));
    const error = await rejection(new FalcoClient(credentials).checkVatNumber('XX'));
    expect(error.code).not.toBe('NOT_FOUND');
  });

  test('a server error is not mistaken for "not found"', async () => {
    stubFetch(() => new Response('No result provided', { status: 500 }));
    // The text matches, but a 500 is a failure, not an answer.
    const error = await rejection(new FalcoClient(credentials).checkVatNumber('BE1'));
    expect(error.message).toContain('HTTP 500');
  });
});

describe('createCustomer', () => {
  test('sends the organization and asks the server to store the Peppol ID', async () => {
    const calls = stubFetch(() => json({ Id: 'new', Name: 'Acme' }));
    await new FalcoClient(credentials).createCustomer({ Name: 'Acme', OrganizationId: 'someone-else' });
    expect(calls[0].method).toBe('POST');
    expect(calls[0].body.OrganizationId).toBe('org/1');
    expect(calls[0].body.UpdatePeppolIdentifier).toBe(true);
  });

  test('a 200 without a customer is an error, not a silent success', async () => {
    stubFetch(() => new Response('', { status: 200 }));
    const error = await rejection(new FalcoClient(credentials).createCustomer({ Name: 'Acme' }));
    expect(error.code).toBe('API_ERROR');
  });

  test('surfaces the server reason when it refuses', async () => {
    stubFetch(() => json({ Details: "The language code can't be null or empty" }, 400));
    const error = await rejection(new FalcoClient(credentials).createCustomer({ Name: 'Acme' }));
    expect(error.message).toContain('language code');
  });
});

describe('getCustomer', () => {
  test('an empty answer is NOT_FOUND', async () => {
    stubFetch(() => new Response('', { status: 200 }));
    expect((await rejection(new FalcoClient(credentials).getCustomer('x'))).code).toBe('NOT_FOUND');
  });
});

describe('normalizeVat', () => {
  test('strips spaces, dots and dashes, and upper-cases', () => {
    expect(normalizeVat(' be 0403.170-701 ')).toBe('BE0403170701');
  });
});

describe('fieldsFromOptions', () => {
  test('no options means no fields, so an update changes nothing else', () => {
    expect(fieldsFromOptions({})).toEqual({});
  });

  test('an empty or blank name is refused', () => {
    expect(() => fieldsFromOptions({ name: '' })).toThrow(CliError);
    expect(() => fieldsFromOptions({ name: '   ' })).toThrow(CliError);
  });

  test('a country must be a two-letter code', () => {
    expect(fieldsFromOptions({ country: 'be' }).CountryCode).toBe('BE');
    for (const bad of ['Belgium', 'B', 'B1', '']) {
      expect(() => fieldsFromOptions({ country: bad })).toThrow(CliError);
    }
  });

  test('--vat-liable accepts yes/no words only', () => {
    expect(fieldsFromOptions({ vatLiable: 'NO' }).IsVatLiable).toBe(false);
    expect(fieldsFromOptions({ vatLiable: 'yes' }).IsVatLiable).toBe(true);
    expect(() => fieldsFromOptions({ vatLiable: 'maybe' })).toThrow(CliError);
  });

  test('--cc drops empty entries and joins with semicolons', () => {
    expect(fieldsFromOptions({ cc: ' a@x.be, ,b@x.be;;c@x.be ' }).AdditionalEmails).toBe('a@x.be;b@x.be;c@x.be');
  });

  test('an empty --peppol-id clears the Peppol recipient', () => {
    expect(fieldsFromOptions({ peppolId: '' })).toEqual({ PeppolIdentifier: null, IsPeppolRecipient: false });
    expect(fieldsFromOptions({ peppolId: '0208:0403170701' }).IsPeppolRecipient).toBe(true);
  });

  test('an unknown language is refused', () => {
    expect(fieldsFromOptions({ language: 'NL' }).LanguageCode).toBe('nl');
    expect(() => fieldsFromOptions({ language: 'es' })).toThrow(CliError);
  });
});
