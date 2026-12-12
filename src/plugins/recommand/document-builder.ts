import { CliError } from '../../utils/errors';
import type { ApiObject, TransmittedDocument } from './types';

/**
 * Turns command-line flags into Recommand's own send body. The document schema is Recommand's
 * (SendInvoice and SendCreditNote in the OpenAPI): a --document file gives any of it, and flags set or
 * override single fields. Everything is checked here, before a request is made.
 */

const invalid = (message: string, suggestion?: string) => new CliError('INVALID_PARAMS', message, suggestion);

export type SendKind = 'invoice' | 'creditNote';

/** The field that carries the document's number, per kind. */
export const NUMBER_FIELD: Record<SendKind, 'invoiceNumber' | 'creditNoteNumber'> = {
  invoice: 'invoiceNumber',
  creditNote: 'creditNoteNumber',
};

const AMOUNT = /^-?\d+(\.\d+)?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const PEPPOL_ADDRESS = /^[0-9A-Za-z]{1,10}:[^\s:]+$/;

export function checkAmount(value: string, what: string): string {
  const text = value.trim();
  if (!AMOUNT.test(text)) throw invalid(`${what} must be a decimal number such as 420.00, not "${value}"`);
  return text;
}

export function checkDate(value: string, what: string): string {
  const text = value.trim();
  if (!DATE.test(text) || Number.isNaN(Date.parse(`${text}T00:00:00Z`))) throw invalid(`${what} must be a date as YYYY-MM-DD, not "${value}"`);
  return text;
}

/** A Peppol address is scheme:identifier, such as 0208:0477889997. */
export function checkPeppolAddress(value: string, what = 'The Peppol address'): string {
  const text = value.trim();
  if (!PEPPOL_ADDRESS.test(text)) throw invalid(`${what} must be scheme:identifier, such as 0208:0477889997, not "${value}"`);
  return text;
}

export function checkCountry(value: string, what: string): string {
  const text = value.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(text)) throw invalid(`${what} must be a two-letter country code such as BE, not "${value}"`);
  return text;
}

/** A JSON object read from a flag or stdin, checked before anything is sent. */
export function parseJsonObject(text: string, source: string): ApiObject {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw invalid(`${source} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${source} must be a JSON object`);
  return value as ApiObject;
}

const LINE_KEYS: Record<string, string> = {
  name: 'name',
  description: 'description',
  quantity: 'quantity',
  qty: 'quantity',
  unit: 'unitCode',
  price: 'netPriceAmount',
  vat: 'vat',
  category: 'category',
  id: 'sellersId',
  note: 'note',
};

/**
 * One line from `--line key=value,key=value`: name, quantity (qty), unit, price, vat, category,
 * description, id, note. A comma only separates pairs when a known key follows it, so a name may
 * contain commas.
 */
export function parseLine(input: string): ApiObject {
  const keys = Object.keys(LINE_KEYS).join('|');
  const pairs = input.split(new RegExp(`,(?=\\s*(?:${keys})\\s*=)`, 'i'));
  const fields: Record<string, string> = {};
  for (const pair of pairs) {
    const match = /^\s*([A-Za-z]+)\s*=(.*)$/s.exec(pair);
    if (!match) throw invalid(`--line "${input}": "${pair}" is not key=value`, 'For example: --line "name=Consulting,quantity=6,price=420.00,vat=21"');
    const key = LINE_KEYS[match[1].toLowerCase()];
    if (!key) throw invalid(`--line "${input}": unknown key "${match[1]}"`, `Use: ${Object.keys(LINE_KEYS).join(', ')}`);
    if (key in fields) throw invalid(`--line "${input}": ${match[1]} is given twice`);
    fields[key] = match[2].trim();
  }
  if (!fields.name) throw invalid(`--line "${input}" needs a name`);
  if (fields.netPriceAmount === undefined) throw invalid(`--line "${input}" needs a price`);
  if (fields.vat === undefined) throw invalid(`--line "${input}" needs a vat percentage`, 'Use vat=21, or vat=0 with a category such as category=E');
  const line: ApiObject = {
    name: fields.name,
    quantity: checkAmount(fields.quantity ?? '1', 'The line quantity'),
    netPriceAmount: checkAmount(fields.netPriceAmount, 'The line price'),
    vat: { percentage: checkAmount(fields.vat, 'The line vat'), ...(fields.category ? { category: fields.category.toUpperCase() } : {}) },
  };
  if (fields.unitCode) line.unitCode = fields.unitCode;
  if (fields.description) line.description = fields.description;
  if (fields.sellersId) line.sellersId = fields.sellersId;
  if (fields.note) line.note = fields.note;
  return line;
}

/** `id` or `id@YYYY-MM-DD`: an invoice a credit note corrects. */
export function parseInvoiceReference(input: string): ApiObject {
  const [id, date, ...rest] = input.split('@');
  if (!id?.trim() || rest.length) throw invalid(`--invoice-ref must be an invoice number, optionally @YYYY-MM-DD, not "${input}"`);
  return { id: id.trim(), ...(date !== undefined ? { issueDate: checkDate(date, '--invoice-ref date') } : {}) };
}

export interface BuyerFlags {
  buyerName?: string;
  buyerVat?: string;
  buyerEnterpriseNumber?: string;
  buyerStreet?: string;
  buyerCity?: string;
  buyerPostalCode?: string;
  buyerCountry?: string;
  buyerEmail?: string;
}

export interface DocumentFlags extends BuyerFlags {
  number: string;
  line?: string[];
  issueDate?: string;
  dueDate?: string;
  note?: string;
  buyerRef?: string;
  po?: string;
  currency?: string;
  invoiceRef?: string[];
}

/** The document: --document first, then the flags, which win over the fields they set. */
export function buildDocument(kind: SendKind, base: ApiObject, flags: DocumentFlags, attachments: ApiObject[], customerBuyer?: ApiObject): ApiObject {
  const document: ApiObject = { ...base };
  const numberField = NUMBER_FIELD[kind];
  const number = flags.number.trim();
  if (!number) throw invalid('--number cannot be empty');
  const given = document[numberField];
  if (given !== undefined && given !== number) {
    throw invalid(`--number ${number} differs from ${numberField} "${String(given)}" in --document`, 'Give the same number in both, or leave it out of the document');
  }
  document[numberField] = number;

  const buyer: ApiObject = { ...(customerBuyer ?? {}), ...((document.buyer && typeof document.buyer === 'object') ? document.buyer as ApiObject : {}) };
  const set = (key: string, value: string | undefined) => { if (value !== undefined) buyer[key] = value.trim(); };
  set('name', flags.buyerName);
  set('vatNumber', flags.buyerVat);
  set('enterpriseNumber', flags.buyerEnterpriseNumber);
  set('street', flags.buyerStreet);
  set('city', flags.buyerCity);
  set('postalZone', flags.buyerPostalCode);
  if (flags.buyerCountry !== undefined) buyer.country = checkCountry(flags.buyerCountry, '--buyer-country');
  set('email', flags.buyerEmail);
  const missing = ['name', 'street', 'city', 'postalZone', 'country'].filter((key) => typeof buyer[key] !== 'string' || !(buyer[key] as string));
  if (missing.length) {
    throw invalid(`The buyer needs ${missing.join(', ')}`, 'Give --customer <id>, the --buyer-* flags, or a buyer in --document');
  }
  document.buyer = buyer;

  if (flags.line?.length) document.lines = flags.line.map(parseLine);
  if (!Array.isArray(document.lines) || document.lines.length === 0) {
    throw invalid('The document needs at least one line', 'Add --line "name=...,quantity=...,price=...,vat=..." or lines in --document');
  }
  if (flags.issueDate !== undefined) document.issueDate = checkDate(flags.issueDate, '--issue-date');
  if (flags.dueDate !== undefined) document.dueDate = checkDate(flags.dueDate, '--due-date');
  if (flags.note !== undefined) document.note = flags.note;
  if (flags.buyerRef !== undefined) document.buyerReference = flags.buyerRef;
  if (flags.po !== undefined) document.purchaseOrderReference = flags.po;
  if (flags.currency !== undefined) {
    const currency = flags.currency.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw invalid(`--currency must be a three-letter code such as EUR, not "${flags.currency}"`);
    document.currency = currency;
  }
  if (kind === 'creditNote' && flags.invoiceRef?.length) document.invoiceReferences = flags.invoiceRef.map(parseInvoiceReference);
  if (kind === 'invoice' && flags.invoiceRef?.length) throw invalid('--invoice-ref is for credit notes');
  if (attachments.length) document.attachments = [...(Array.isArray(document.attachments) ? document.attachments : []), ...attachments];
  return document;
}

/** A customer record as a buyer party. */
export function customerAsBuyer(customer: ApiObject): ApiObject {
  const buyer: ApiObject = {};
  const copy = (from: string, to: string) => { if (typeof customer[from] === 'string' && customer[from]) buyer[to] = customer[from]; };
  copy('name', 'name');
  copy('vatNumber', 'vatNumber');
  copy('enterpriseNumber', 'enterpriseNumber');
  copy('address', 'street');
  copy('city', 'city');
  copy('postalCode', 'postalZone');
  copy('country', 'country');
  copy('email', 'email');
  copy('phone', 'phone');
  return buyer;
}

/**
 * The default Idempotency-Key for a send: the same company, kind and number always give the same key,
 * so a retry never sends twice, and a different document under a number already used is refused.
 */
export function defaultIdempotencyKey(companyId: string, documentType: string, number: string): string {
  return checkIdempotencyKey(`agentio:${companyId}:${documentType}:${number}`.replace(/[^\x21-\x7e]/g, '_').slice(0, 255));
}

export function checkIdempotencyKey(key: string): string {
  if (!/^[\x20-\x7e]{1,255}$/.test(key) || key.includes('"')) {
    throw invalid('--idempotency-key must be 1 to 255 printable ASCII characters, without double quotes');
  }
  return key;
}

/** The number a document carries: invoiceNumber, creditNoteNumber, or the self-billing equivalents. */
export function documentNumber(document: TransmittedDocument): string | undefined {
  const parsed = document.parsed;
  if (!parsed || typeof parsed !== 'object') return undefined;
  for (const field of ['invoiceNumber', 'creditNoteNumber', 'id']) {
    const value = parsed[field];
    if (typeof value === 'string' && value) return value;
  }
  return undefined;
}

/**
 * The next number in a sequence: the last run of digits goes up by one and keeps its width, so
 * INV-2026-0912 becomes INV-2026-0913, 2026/099 becomes 2026/100 and 9 becomes 10. A number with no
 * digits has no next.
 */
export function nextInSequence(number: string): string | undefined {
  const match = /^(.*?)(\d+)(\D*)$/.exec(number);
  if (!match) return undefined;
  const [, prefix, digits, suffix] = match;
  const next = (BigInt(digits) + 1n).toString().padStart(digits.length, '0');
  return `${prefix}${next}${suffix}`;
}

/** The document created last: Recommand's list order is not documented, so it is decided here. */
export function latest(documents: readonly TransmittedDocument[]): TransmittedDocument | undefined {
  return documents.reduce<TransmittedDocument | undefined>(
    (best, document) => (!best || Date.parse(document.createdAt) > Date.parse(best.createdAt) ? document : best),
    undefined,
  );
}
