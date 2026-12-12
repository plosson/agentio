import { expect, test } from 'bun:test';
import { buildDocument, checkIdempotencyKey, checkPeppolAddress, defaultIdempotencyKey, nextInSequence, parseInvoiceReference, parseLine } from '../../../src/plugins/recommand/document-builder';

test('nextInSequence counts on the last run of digits and keeps its width', () => {
  expect(nextInSequence('INV-2026-0912')).toBe('INV-2026-0913');
  expect(nextInSequence('2026/099')).toBe('2026/100');
  expect(nextInSequence('F-999')).toBe('F-1000');
  expect(nextInSequence('7')).toBe('8');
  expect(nextInSequence('ABC')).toBeUndefined();
});

test('a line keeps commas inside values and maps its keys', () => {
  const line = parseLine('name=Support, December,quantity=2,price=900,vat=21');
  expect(line).toMatchObject({ name: 'Support, December', quantity: '2', netPriceAmount: '900' });
  expect(() => parseLine('name=X,price=abc')).toThrow();
  expect(() => parseLine('colour=blue')).toThrow();
});

test('an invoice reference takes an optional date', () => {
  expect(parseInvoiceReference('INV-1@2026-11-30')).toMatchObject({ id: 'INV-1', issueDate: '2026-11-30' });
  expect(parseInvoiceReference('INV-1')).toMatchObject({ id: 'INV-1' });
});

test('buildDocument needs a complete buyer and a line, and refuses a conflicting number', () => {
  const flags = { number: 'INV-1', buyerName: 'B', buyerStreet: 'S 1', buyerCity: 'C', buyerPostalCode: '1000', buyerCountry: 'BE', line: ['name=X,price=10,vat=21'] };
  const document = buildDocument('invoice', {}, flags, []);
  expect(document.invoiceNumber).toBe('INV-1');
  expect(() => buildDocument('invoice', {}, { ...flags, buyerCity: undefined }, [])).toThrow();
  expect(() => buildDocument('invoice', {}, { ...flags, line: [] }, [])).toThrow();
  expect(() => buildDocument('invoice', { invoiceNumber: 'OTHER' }, flags, [])).toThrow();
});

test('Peppol addresses and idempotency keys are checked', () => {
  expect(checkPeppolAddress('0208:0477889997')).toBe('0208:0477889997');
  expect(() => checkPeppolAddress('0477889997')).toThrow();
  expect(defaultIdempotencyKey('c_1', 'invoice', 'INV-1')).toBe('agentio:c_1:invoice:INV-1');
  expect(() => checkIdempotencyKey('a"b')).toThrow();
});
