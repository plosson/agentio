import { required } from '../../../src/utils/required';
import { describe, expect, test } from 'bun:test';
import {
  computeDocument,
  computeDueDate,
  div,
  format,
  parseDueDateFormat,
  parseFixed,
  round,
  structuredReference,
  type LineInput,
} from '../../../src/plugins/falco/billing-math';
import { CliError } from '../../../src/utils/errors';

const f = (s: string) => parseFixed(s, 'test');
const line = (unitPrice: string, vat = '21', quantity = '1', extra: Partial<LineInput> = {}): LineInput => ({
  label: 'x',
  unitPrice: f(unitPrice),
  vatPercent: f(vat),
  quantity: f(quantity),
  ...extra,
});
const money = (doc: ReturnType<typeof computeDocument>) => ({
  excl: format(doc.totalWithoutVat, 2),
  tax: format(doc.totalTax, 2),
  incl: format(doc.totalWithVat, 2),
});

describe('fixed-point helpers', () => {
  test('rejects what is not a plain decimal number', () => {
    for (const bad of ['', 'abc', '1,5', '1e3', '0x10', '1.123456789', 'NaN', '--1', '1.']) {
      expect(() => parseFixed(bad, 'price')).toThrow(CliError);
    }
  });

  test('rounds half away from zero, like decimal.js ROUND_HALF_UP', () => {
    expect(format(round(f('0.125'), 2), 2)).toBe('0.13');
    expect(format(round(f('-0.125'), 2), 2)).toBe('-0.13');
    expect(format(round(f('0.12499999'), 2), 2)).toBe('0.12');
  });

  test('division rounds the same way and refuses zero', () => {
    expect(format(div(f('200'), f('1.21'), 4), 4)).toBe('165.2893');
    expect(format(div(f('-200'), f('1.21'), 2), 2)).toBe('-165.29');
    expect(() => div(f('1'), 0n, 2)).toThrow(CliError);
  });
});

describe('computeDocument, against invoices Falco produced', () => {
  test('100.00 excluding VAT at 21 % (invoice 2026101)', () => {
    const doc = computeDocument([line('100')], false);
    expect(money(doc)).toEqual({ excl: '100.00', tax: '21.00', incl: '121.00' });
    expect(format(doc.lines[0].unitPriceWithVat, 4)).toBe('121.0000');
  });

  test('200.00 including VAT at 21 %: one line, so no rounding difference to absorb', () => {
    // The app keeps the unit price at 165.2893 here; the server stores it as sent (checked live).
    // Invoice 2026100 shows 165.2900 because an earlier app version wrote it.
    const doc = computeDocument([line('200')], true);
    expect(money(doc)).toEqual({ excl: '165.29', tax: '34.71', incl: '200.00' });
    expect(format(doc.lines[0].unitPriceWithoutVat, 4)).toBe('165.2893');
    expect(format(doc.lines[0].amountWithoutVat, 2)).toBe('165.29');
  });

  test('850.00 including VAT gives 702.48 (invoice 2026097)', () => {
    expect(money(computeDocument([line('850')], true))).toEqual({ excl: '702.48', tax: '147.52', incl: '850.00' });
  });
});

describe('computeDocument, edge cases', () => {
  test('VAT-included lines whose rounded bases miss the total: the largest line absorbs the cent', () => {
    // Three lines of 0.10 incl. 21 %: each base rounds to 0.08 (0.24 total), but 0.30 / 1.21 = 0.25.
    const doc = computeDocument([line('0.10'), line('0.10'), line('0.10')], true);
    expect(format(doc.vatEntries[0].base, 2)).toBe('0.25');
    const bases = doc.lines.map((l) => format(l.amountWithoutVat, 2));
    expect(bases).toEqual(['0.09', '0.08', '0.08']);
    const sum = doc.lines.reduce((s, l) => s + l.amountWithoutVat, 0n);
    expect(sum).toBe(doc.vatEntries[0].base);
  });

  test('VAT is computed once per rate on the summed amounts, not per line', () => {
    // 3 × 0.05 excl. at 21 %: per-line tax would be 3 × 0.01 = 0.03; on the sum it is 0.15 × 0.21 = 0.03.
    // 7 × 0.03: per line 7 × 0.01 = 0.07; on the sum 0.21 × 0.21 = 0.04.
    const doc = computeDocument(Array.from({ length: 7 }, () => line('0.03')), false);
    expect(format(doc.totalTax, 2)).toBe('0.04');
  });

  test('mixed rates keep one entry each, in first-seen order', () => {
    const doc = computeDocument([line('100', '6'), line('100', '21'), line('50', '6')], false);
    expect(doc.vatEntries.map((e) => [format(e.vatRate, 4), format(e.base, 2), format(e.tax, 2)])).toEqual([
      ['0.0600', '150.00', '9.00'],
      ['0.2100', '100.00', '21.00'],
    ]);
    expect(money(doc)).toEqual({ excl: '250.00', tax: '30.00', incl: '280.00' });
  });

  test('0 % VAT has no tax', () => {
    expect(money(computeDocument([line('99.99', '0')], false))).toEqual({ excl: '99.99', tax: '0.00', incl: '99.99' });
  });

  test('discounts are taken before rounding the line', () => {
    const doc = computeDocument([line('33.33', '21', '3', { discountPercent: f('10') })], false);
    // 99.99 - 9.999 = 89.991 → 89.99
    expect(format(doc.lines[0].amountWithoutVat, 2)).toBe('89.99');
    expect(format(required(doc.lines[0].discountAmount), 2)).toBe('10.00');
  });

  test('fractional quantities are kept to four decimals', () => {
    const doc = computeDocument([line('80', '21', '7.5')], false);
    expect(format(doc.totalWithoutVat, 2)).toBe('600.00');
  });

  test('refuses an empty document, a zero quantity, and impossible rates', () => {
    expect(() => computeDocument([], false)).toThrow(CliError);
    expect(() => computeDocument([line('10', '21', '0')], false)).toThrow(CliError);
    expect(() => computeDocument([line('10', '-1')], false)).toThrow(CliError);
    expect(() => computeDocument([line('10', '121')], false)).toThrow(CliError);
    expect(() => computeDocument([line('10', '21', '1', { discountPercent: f('150') })], false)).toThrow(CliError);
  });
});

describe('structuredReference, against references Falco produced', () => {
  test.each([
    ['invoice', 2026101, '+++100/2026/10196+++'],
    ['invoice', 2026100, '+++100/2026/10095+++'],
    ['invoice', 2026096, '+++100/2026/09691+++'],
    ['credit-note', 2026001, '+++200/2026/00130+++'],
  ] as const)('%s %d → %s', (kind, number, expected) => {
    expect(structuredReference(kind, number)).toBe(expected);
  });

  test('a check digit of 0 is written 97', () => {
    // The smallest n for which "1" + n on nine digits is a multiple of 97.
    const n = Number((97n - (1_000_000_000n % 97n)) % 97n);
    expect((1_000_000_000n + BigInt(n)) % 97n).toBe(0n);
    expect(structuredReference('invoice', n)).toEndWith('97+++');
  });

  test('refuses numbers that do not fit nine digits', () => {
    expect(() => structuredReference('invoice', 1_000_000_000)).toThrow(CliError);
    expect(() => structuredReference('invoice', -1)).toThrow(CliError);
    expect(() => structuredReference('invoice', 1.5)).toThrow(CliError);
  });
});

describe('due dates', () => {
  const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
  const iso = (d: Date) => d.toISOString().slice(0, 10);

  test('parses the formats Falco stores, and nothing else', () => {
    expect(parseDueDateFormat('30J')).toEqual({ count: 30, unit: 'J', endOfMonth: '' });
    expect(parseDueDateFormat('30d')).toEqual({ count: 30, unit: 'J', endOfMonth: '' });
    expect(parseDueDateFormat('1M')).toEqual({ count: 1, unit: 'M', endOfMonth: '' });
    expect(parseDueDateFormat('30JE')).toEqual({ count: 30, unit: 'J', endOfMonth: 'F' });
    expect(parseDueDateFormat('30Jf')).toEqual({ count: 30, unit: 'J', endOfMonth: 'f' });
    expect(parseDueDateFormat('15')).toEqual({ count: 15, unit: 'J', endOfMonth: '' });
    for (const bad of ['', 'J', '1000J', '30X', '-5J', '30 days']) expect(parseDueDateFormat(bad)).toBeNull();
  });

  test('days, months, and the two end-of-month rules', () => {
    expect(iso(computeDueDate(day('2026-12-10'), required(parseDueDateFormat('30J'))))).toBe('2027-01-09');
    expect(iso(computeDueDate(day('2026-12-10'), required(parseDueDateFormat('30JF'))))).toBe('2027-01-31');
    expect(iso(computeDueDate(day('2026-12-10'), required(parseDueDateFormat('30Jf'))))).toBe('2027-01-30');
    expect(iso(computeDueDate(day('2026-12-10'), required(parseDueDateFormat('0J'))))).toBe('2026-12-10');
  });

  test('adding a month clamps to the end of a shorter month, leap years included', () => {
    expect(iso(computeDueDate(day('2027-01-31'), required(parseDueDateFormat('1M'))))).toBe('2027-02-28');
    expect(iso(computeDueDate(day('2028-01-31'), required(parseDueDateFormat('1M'))))).toBe('2028-02-29');
    expect(iso(computeDueDate(day('2026-11-30'), required(parseDueDateFormat('3M'))))).toBe('2027-02-28');
  });
});
