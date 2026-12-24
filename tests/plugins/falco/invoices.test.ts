import { required } from '../../../src/utils/required';
import { describe, expect, test } from 'bun:test';
import { buildDraftPayload } from '../../../src/plugins/falco/billing-document';
import { computeDocument, format, parseFixed } from '../../../src/plugins/falco/billing-math';
import { parseDay, parseLineOption, parseLinesJson } from '../../../src/plugins/falco/invoice-commands';
import type { BillingCustomer, BillingOrganization } from '../../../src/plugins/falco/types';
import { CliError } from '../../../src/utils/errors';

describe('parseLineOption', () => {
  test('reads the numbers from the right, so a label may contain "|"', () => {
    const line = parseLineOption('Design | build|2|450.50|21', 1);
    expect(line.label).toBe('Design | build');
    expect(format(line.quantity, 4)).toBe('2.0000');
    expect(format(line.unitPrice, 2)).toBe('450.50');
    expect(format(line.vatPercent, 0)).toBe('21');
  });

  test('refuses too few parts, an empty label, and non-numbers', () => {
    expect(() => parseLineOption('Consulting|10|850', 1)).toThrow(CliError);
    expect(() => parseLineOption(' |1|10|21', 1)).toThrow(CliError);
    expect(() => parseLineOption('A|ten|10|21', 1)).toThrow(CliError);
    expect(() => parseLineOption('A|1|10,50|21', 1)).toThrow(CliError);
    expect(() => parseLineOption('A|1|10|21%', 1)).toThrow(CliError);
  });
});

describe('parseLinesJson', () => {
  test('accepts numbers or numeric strings, and optional fields', () => {
    const [line] = parseLinesJson('[{"label":"Hosting","quantity":"12","unitPrice":25,"vat":21,"discount":10,"unit":"month"}]');
    expect(line.unit).toBe('month');
    expect(format(required(line.discountPercent), 0)).toBe('10');
  });

  test('refuses what is not an array of complete lines', () => {
    for (const bad of [
      'not json',
      '{"label":"x"}',
      '[null]',
      '["Hosting"]',
      '[{"quantity":1,"unitPrice":1,"vat":21}]',
      '[{"label":"","quantity":1,"unitPrice":1,"vat":21}]',
      '[{"label":"x","unitPrice":1,"vat":21}]',
      '[{"label":"x","quantity":1,"unitPrice":1}]',
      '[{"label":"x","quantity":true,"unitPrice":1,"vat":21}]',
      '[{"label":"x","quantity":1,"unitPrice":{"v":1},"vat":21}]',
    ]) {
      expect(() => parseLinesJson(bad)).toThrow(CliError);
    }
  });

  test('an empty array parses, and the document then refuses it', () => {
    expect(parseLinesJson('[]')).toEqual([]);
    expect(() => computeDocument([], false)).toThrow(CliError);
  });
});

describe('parseDay', () => {
  test('refuses impossible and badly written dates', () => {
    for (const bad of ['2026-02-30', '2026-13-01', '2026-1-01', '10/12/2026', '', '2026-12-10T00:00']) {
      expect(() => parseDay(bad, '--date')).toThrow(CliError);
    }
    expect(parseDay('2028-02-29', '--date').toISOString()).toBe('2028-02-29T00:00:00.000Z');
  });
});

describe('buildDraftPayload', () => {
  const organization = {
    id: 'org-1',
    name: 'Letschill SRL',
    vatNumber: 'BE0000000097',
    address1: 'Rue A 1',
    address2: '',
    zipCode: '1000',
    locality: 'Bruxelles',
    phone: null,
    email: ' billing@example.be ',
    replyToEmail: null,
    establishmentNumber: null,
    iban: 'BE00',
    bic: 'GEBABEBB',
    bankLabel: '',
    currencyCode: 'EUR',
    defaultLanguageCode: null,
    isVatIncluded: false,
    invoiceFooter: { contentFR: 'Pied FR', contentNL: 'Voet NL' },
    creditNoteFooter: { contentFR: null },
    defaultCreditNoteText: 'Note de crédit',
  } as BillingOrganization;
  const customer = { Id: 'cust-1', Name: 'Acme', LanguageCode: 'nl', CountryCode: null } as BillingCustomer;
  const line = { label: 'Consulting', quantity: parseFixed('2', 'q'), unitPrice: parseFixed('100', 'p'), vatPercent: parseFixed('21', 'v') };

  const build = (overrides: Partial<Parameters<typeof buildDraftPayload>[0]> = {}) =>
    buildDraftPayload({
      kind: 'invoice',
      organization,
      customer,
      computed: computeDocument([line], false),
      vatIncluded: false,
      date: new Date(Date.UTC(2026, 11, 31)),
      dueDate: null,
      ...overrides,
    });

  test('is always a draft with no number or reference, whatever else is passed', () => {
    const payload = build({ documentId: 'existing' });
    expect(payload.BillingDocumentStatus).toBe('Draft');
    expect(payload.DocumentNumber).toBeNull();
    expect(payload.Communication).toBeNull();
  });

  test('dates are calendar days with no zone, so 31 December stays in December', () => {
    const payload = build({ dueDate: new Date(Date.UTC(2027, 0, 30)) });
    expect(payload.CreationDate).toBe('2026-12-31T00:00:00');
    expect([payload.CreationDateYear, payload.CreationDateMonth, payload.CreationDateDay]).toEqual([2026, 12, 31]);
    expect([payload.DueDateYear, payload.DueDateMonth, payload.DueDateDay]).toEqual([2027, 1, 30]);
  });

  test('no due date sends nulls, not "Invalid Date"', () => {
    const payload = build();
    expect([payload.DueDate, payload.DueDateDay, payload.DueDateMonth, payload.DueDateYear]).toEqual([null, null, null, null]);
  });

  test('the footer follows the customer language, and credit notes fall back to their own text', () => {
    expect(build().CustomText).toBe('Voet NL');
    expect(build({ kind: 'credit-note' }).CustomText).toBe('Note de crédit');
    expect(build({ footer: 'Mine' }).CustomText).toBe('Mine');
  });

  test('VAT rates go out as fractions with four decimals, as the server stores them', () => {
    const payload = build();
    const [row] = payload.DocumentRows as Array<Record<string, unknown>>;
    expect(row.VatRate).toBe('0.2100');
    expect((payload.VatRows as Array<Record<string, unknown>>)[0]).toEqual({
      VatRate: '0.2100',
      BaseAmount: '200.00',
      TaxAmount: '42.00',
      TotalAmount: '242.00',
    });
  });

  test('the line text goes in the article reference, and lines stay out of the catalogue', () => {
    const [row] = build().DocumentRows as Array<Record<string, unknown>>;
    expect(row.ArticleReference).toBe('Consulting');
    expect(row.ArticleDescription).toBeNull();
    expect(row.DoNotSaveArticle).toBe(true);
  });

  test('credit notes hide payment details and default the country to BE', () => {
    const payload = build({ kind: 'credit-note' });
    expect(payload.DocumentType).toBe('CreditNote');
    expect(payload.DisablePaymentInfo).toBe(true);
    expect(payload.ReceiverCountryCode).toBe('BE');
    expect(payload.SenderEmailAddress).toBe('billing@example.be');
  });
});
