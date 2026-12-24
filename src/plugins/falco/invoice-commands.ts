import { required } from '../../utils/required';
import type { Command } from 'commander';
import { readFile } from 'node:fs/promises';
import { addExamples } from '../../utils/command-tree';
import { CliError, handleError } from '../../utils/errors';
import { addJsonOption, writeJson } from '../../utils/output';
import { enforceWriteAccess } from '../../utils/read-only';
import { readStdinRaw } from '../../utils/stdin';
import { buildDraftPayload, type SalesDocumentKind } from './billing-document';
import {
  computeDocument,
  computeDueDate,
  format,
  parseDueDateFormat,
  parseFixed,
  structuredReference,
  type ComputedDocument,
  type LineInput,
} from './billing-math';
import type { FalcoClient } from './client';
import { getFalcoClient, PROFILE_OPTION } from './commands';
import { normalizeVat } from './customer-commands';
import { printFields } from './output';
import type { BillingCustomer, BillingDocumentDetails } from './types';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function leaf(parent: Command, name: string, description: string): Command {
  return addJsonOption(parent.command(name).description(description).option('--profile <name>', PROFILE_OPTION));
}

interface CommandOptions {
  cc?: string;
  comment?: string;
  creditNote?: boolean;
  customer?: string;
  date?: string;
  dryRun?: boolean;
  due?: string;
  dueIn?: string;
  email?: boolean;
  footer?: string;
  from?: string;
  json?: boolean;
  line?: string[];
  lines?: string;
  message?: string;
  peppol?: boolean;
  po?: string;
  profile?: string;
  to?: string;
  vatIncluded?: boolean;
}

function run(action: (args: string[], options: CommandOptions) => Promise<void>) {
  return async (...received: unknown[]) => {
    const command = received[received.length - 1] as Command;
    try {
      await action(received.slice(0, -2) as string[], command.opts());
    } catch (error) {
      handleError(error);
    }
  };
}

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

/** YYYY-MM-DD as a calendar day at UTC midnight. */
export function parseDay(value: string, flag: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const date = match ? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))) : null;
  if (!date || date.toISOString().slice(0, 10) !== value) {
    throw new CliError('INVALID_PARAMS', `${flag} must be a real date as YYYY-MM-DD, not "${value}"`);
  }
  return date;
}

function today(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
}

// --- Lines ------------------------------------------------------------------

/**
 * "label|quantity|unit price|VAT %". The numbers are read from the right, so
 * the label may itself contain a "|".
 */
export function parseLineOption(value: string, number: number): LineInput {
  const parts = value.split('|');
  if (parts.length < 4) {
    throw new CliError(
      'INVALID_PARAMS',
      `--line ${number} must be "label|quantity|unit price|VAT %", not "${value}"`,
      'Example: --line "Consulting December|10|850|21"',
    );
  }
  const [quantity, price, vat] = parts.slice(-3).map((p) => p.trim());
  const label = parts.slice(0, -3).join('|').trim();
  if (!label) throw new CliError('INVALID_PARAMS', `--line ${number} has no label`);
  return {
    label,
    quantity: parseFixed(quantity, `Line ${number} quantity`),
    unitPrice: parseFixed(price, `Line ${number} unit price`),
    vatPercent: parseFixed(vat, `Line ${number} VAT %`),
  };
}

/** Lines from JSON: [{ label, quantity, unitPrice, vat, discount?, unit?, details? }]. */
export function parseLinesJson(text: string): LineInput[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new CliError('INVALID_PARAMS', 'The lines file is not valid JSON');
  }
  if (!Array.isArray(data)) throw new CliError('INVALID_PARAMS', 'The lines file must hold a JSON array of lines');
  return data.map((raw, index) => {
    const n = index + 1;
    if (!raw || typeof raw !== 'object') throw new CliError('INVALID_PARAMS', `Line ${n} must be an object`);
    const line = raw as Record<string, unknown>;
    const label = typeof line.label === 'string' ? line.label.trim() : '';
    if (!label) throw new CliError('INVALID_PARAMS', `Line ${n} needs a "label"`);
    const number = (key: string, required: boolean) => {
      const value = line[key];
      if (value === undefined || value === null) {
        if (required) throw new CliError('INVALID_PARAMS', `Line ${n} needs "${key}"`);
        return undefined;
      }
      if (typeof value !== 'number' && typeof value !== 'string') {
        throw new CliError('INVALID_PARAMS', `Line ${n} "${key}" must be a number`);
      }
      return parseFixed(value, `Line ${n} ${key}`);
    };
    return {
      label,
      details: typeof line.details === 'string' && line.details ? line.details : undefined,
      unit: typeof line.unit === 'string' && line.unit ? line.unit : undefined,
      quantity: required(number('quantity', true)),
      unitPrice: required(number('unitPrice', true)),
      vatPercent: required(number('vat', true)),
      discountPercent: number('discount', false),
    };
  });
}

/** The lines of an existing document, to credit or repeat it. */
function linesFromDocument(document: BillingDocumentDetails): LineInput[] {
  const rows = (document.InvoiceRows ?? []).filter((row) => row.RowType === 'Article');
  if (rows.length === 0) throw new CliError('INVALID_PARAMS', `Document ${document.Id} has no lines to copy`);
  const price = document.IsVatIncluded ? 'UnitPriceWithVat' : 'UnitPriceWithoutVat';
  return rows.map((row, index) => {
    const label = String(row.ArticleReference || row.ArticleDescription || row.ArticleName || `Line ${index + 1}`);
    const discount = row.DiscountRate ? parseFixed(String(row.DiscountRate), 'discount') : undefined;
    return {
      label,
      details: row.ArticleReference && row.ArticleDescription ? String(row.ArticleDescription) : undefined,
      unit: row.Unit ? String(row.Unit) : undefined,
      quantity: parseFixed(String(row.Quantity), 'quantity'),
      unitPrice: parseFixed(String(row[price]), 'unit price'),
      vatPercent: parseFixed(String(row.VatRate), 'VAT') * 100n,
      discountPercent: discount === 0n ? undefined : discount,
    };
  });
}

// --- Customers --------------------------------------------------------------

/** A customer by ID, VAT number or name; a name must match exactly one. */
async function resolveCustomer(client: FalcoClient, ref: string): Promise<BillingCustomer> {
  if (UUID.test(ref)) return client.getCustomer(ref);
  const vat = normalizeVat(ref);
  if (/^[A-Z]{2}\d{8,12}$/.test(vat)) {
    const hits = (await client.searchCustomers({ vat })).filter((c) => normalizeVat(String(c.VatNumber ?? '')) === vat);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw ambiguous(ref, hits);
  }
  const all = await client.listAllCustomers(ref);
  const needle = ref.toLowerCase();
  const exact = all.filter((c) => String(c.Name ?? '').toLowerCase() === needle);
  if (exact.length === 1) return exact[0];
  const partial = all.filter((c) => String(c.Name ?? '').toLowerCase().includes(needle));
  if (exact.length === 0 && partial.length === 1) return partial[0];
  if (exact.length > 1 || partial.length > 1) throw ambiguous(ref, exact.length > 1 ? exact : partial);
  throw new CliError('NOT_FOUND', `No customer matches "${ref}"`, 'Run: agentio falco customers list');
}

function ambiguous(ref: string, hits: BillingCustomer[]): CliError {
  const names = hits.slice(0, 5).map((c) => `${c.Name} (${c.Id})`).join(', ');
  return new CliError('INVALID_PARAMS', `"${ref}" matches ${hits.length} customers: ${names}`, 'Pass the customer ID');
}

// --- Output -----------------------------------------------------------------

function kindOf(document: BillingDocumentDetails): SalesDocumentKind {
  if (document.Type === 'Invoice') return 'invoice';
  if (document.Type === 'CreditNote') return 'credit-note';
  throw new CliError('INVALID_PARAMS', `Document ${document.Id} is a ${document.Type}; only invoices and credit notes are handled`);
}

function printDocument(document: BillingDocumentDetails): void {
  const currency = document.CurrencyCode ?? 'EUR';
  printFields([
    ['ID', document.Id],
    ['Type', document.Type],
    ['Status', document.Status],
    ['Number', document.DocumentNumber || null],
    ['Customer', document.CustomerName ?? document.ReceiverCompanyName],
    ['Date', document.CreationDate?.slice(0, 10)],
    ['Due', document.DueDate?.slice(0, 10)],
    ['Reference', document.Communication],
    ['Excl. VAT', `${document.IntermediateAmount} ${currency}`],
    ['VAT', `${document.TotalTax} ${currency}`],
    ['Total', `${document.FinalAmount} ${currency}`],
    ['Payment', document.PaymentStatus],
    ['Peppol', document.PeppolStatus],
  ]);
  const rows = (document.InvoiceRows ?? []).filter((row) => row.RowType === 'Article');
  if (rows.length === 0) return;
  console.log('\nLines:');
  for (const row of rows) {
    const label = row.ArticleReference || row.ArticleDescription || row.ArticleName || '—';
    const rate = Number(row.VatRate) * 100;
    console.log(`  ${label}  ${Number(row.Quantity)} × ${row.UnitPriceWithoutVat} (VAT ${rate} %) = ${row.TotalAmount}`);
  }
}

function printComputed(computed: ComputedDocument): void {
  for (const line of computed.lines) {
    console.error(
      `  ${line.input.label}  ${format(line.input.quantity, 4).replace(/\.?0+$/, '')} × ${format(line.unitPriceWithoutVat, 4)} = ${format(line.amountWithoutVat, 2)} + VAT ${format(line.vatRate * 100n, 2).replace(/\.?0+$/, '')} %`,
    );
  }
  console.error(
    `  Excl. VAT ${format(computed.totalWithoutVat, 2)}, VAT ${format(computed.totalTax, 2)}, total ${format(computed.totalWithVat, 2)}`,
  );
}

// --- Commands ---------------------------------------------------------------

export function registerInvoiceCommands(invoices: Command): void {
  addExamples(
    leaf(invoices, 'create', 'Create a draft invoice or credit note')
      .option('--customer <ref>', 'Customer ID, VAT number or name (default with --from: that document\'s customer)')
      .option('--line <line>', '"label|quantity|unit price|VAT %"; repeat for several lines', collect)
      .option('--lines <file>', 'JSON array of lines, or "-" for stdin')
      .option('--from <id>', 'Copy the customer and lines of an existing invoice or credit note')
      .option('--credit-note', 'Create a credit note instead of an invoice')
      .option('--vat-included', 'Unit prices include VAT')
      .option('--date <date>', 'Document date, YYYY-MM-DD (default: today)')
      .option('--due <date>', 'Due date, YYYY-MM-DD')
      .option('--due-in <format>', 'Due date from the document date, as Falco writes it: 30J, 1M, 30JF (end of month)')
      .option('--comment <text>', 'Text above the lines')
      .option('--footer <text>', 'Text below the totals (default: the organization\'s footer)')
      .option('--po <reference>', 'Customer purchase order reference')
      .option('--dry-run', 'Compute and show the document without creating it')
      .action(run(async (_args, options) => runCreate(options))),
    `Examples:

  # one line, 21 % VAT, to a customer found by name
  agentio falco invoices create --customer "Acme" --line "Consulting December|10|850|21"

  # several lines, VAT-included prices, due at the end of next month
  agentio falco invoices create --customer BE0123456789 --vat-included --due-in 30JF \\
    --line "Workshop|1|1210|21" --line "Book|2|31.80|6"

  # lines from a file: [{"label":"Hosting","quantity":12,"unitPrice":25,"vat":21,"discount":10}]
  agentio falco invoices create --customer 3f0c9a1e-... --lines lines.json

  # credit a whole invoice
  agentio falco invoices create --credit-note --from 7b1d2c3e-...

  # check the totals first
  agentio falco invoices create --customer "Acme" --line "Consulting|10|850|21" --dry-run`,
  );

  addExamples(
    leaf(invoices, 'get', 'Show one invoice or credit note, with its lines')
      .argument('<id>', 'Document ID')
      .action(
        run(async ([id], options) => {
          const { client } = await getFalcoClient(options.profile);
          const document = await client.getBillingDocument(id);
          if (options.json) return writeJson(document);
          printDocument(document);
        }),
      ),
    `Examples:

  agentio falco invoices get 7b1d2c3e-...`,
  );

  addExamples(
    leaf(invoices, 'delete', 'Delete a draft')
      .argument('<id>', 'Draft ID')
      .action(
        run(async ([id], options) => {
          const { client, profile } = await getFalcoClient(options.profile);
          await enforceWriteAccess('falco', profile, 'delete a draft');
          const document = await client.getBillingDocument(id);
          if (document.Status !== 'Draft') {
            throw new CliError('INVALID_PARAMS', `Document ${id} is ${document.Status}, not a draft; only drafts can be deleted`);
          }
          await client.deleteBillingDocument(id);
          if (options.json) return writeJson({ deleted: id });
          console.log(`Deleted draft ${id}`);
        }),
      ),
    `Examples:

  agentio falco invoices delete 7b1d2c3e-...`,
  );

  addExamples(
    leaf(invoices, 'send', 'Finalize a draft: number it, lock it, and optionally email it or send it over Peppol')
      .argument('<id>', 'Draft ID')
      .option('--email', 'Email the document to the customer')
      .option('--peppol', 'Send the document over Peppol')
      .option('--to <address>', 'Email address (default: the customer\'s)')
      .option('--cc <addresses>', 'Other email addresses, comma-separated (default: the customer\'s)')
      .option('--message <text>', 'Email text (default: the organization\'s template)')
      .option('--dry-run', 'Show the number and reference it would get, without sending')
      .action(run(async ([id], options) => runSend(id, options))),
    `Examples:

  # see the number it would get
  agentio falco invoices send 7b1d2c3e-... --dry-run

  # number and lock it, without sending it anywhere
  agentio falco invoices send 7b1d2c3e-...

  # email it to the customer
  agentio falco invoices send 7b1d2c3e-... --email

  # send it over Peppol
  agentio falco invoices send 7b1d2c3e-... --peppol`,
  );
}

async function readLines(options: CommandOptions, source: BillingDocumentDetails | null): Promise<LineInput[]> {
  const lines: LineInput[] = (options.line ?? []).map((value: string, i: number) => parseLineOption(value, i + 1));
  if (options.lines) {
    const text = options.lines === '-' ? await readStdinRaw() : await readFile(options.lines, 'utf8').catch(() => {
      throw new CliError('INVALID_PARAMS', `Cannot read ${options.lines}`);
    });
    if (!text?.trim()) throw new CliError('INVALID_PARAMS', '--lines - reads stdin, and nothing was piped');
    lines.push(...parseLinesJson(text));
  }
  if (lines.length === 0 && source) return linesFromDocument(source);
  if (lines.length === 0) throw new CliError('INVALID_PARAMS', 'Give at least one --line, --lines, or --from');
  return lines;
}

async function runCreate(options: CommandOptions): Promise<void> {
  const kind: SalesDocumentKind = options.creditNote ? 'credit-note' : 'invoice';
  const date = options.date ? parseDay(options.date, '--date') : today();
  if (options.due && options.dueIn) throw new CliError('INVALID_PARAMS', 'Give --due or --due-in, not both');
  const dueFormat = options.dueIn ? parseDueDateFormat(options.dueIn) : null;
  if (options.dueIn && !dueFormat) {
    throw new CliError('INVALID_PARAMS', `--due-in must look like 30J, 1M or 30JF, not "${options.dueIn}"`);
  }
  const explicitDue = options.due ? parseDay(options.due, '--due') : null;
  if (explicitDue && explicitDue < date) throw new CliError('INVALID_PARAMS', '--due is before the document date');

  const { client, profile } = await getFalcoClient(options.profile);
  if (!options.dryRun) await enforceWriteAccess('falco', profile, `create a draft ${kind}`);

  const source = options.from ? await client.getBillingDocument(options.from) : null;
  if (source) kindOf(source);
  const lines = await readLines(options, source);
  const vatIncluded = options.vatIncluded ?? (source && !options.line && !options.lines ? source.IsVatIncluded : false);
  const computed = computeDocument(lines, vatIncluded);

  const customerRef = options.customer ?? source?.CustomerId;
  if (!customerRef) throw new CliError('INVALID_PARAMS', 'Give --customer, or --from to take that document\'s customer');
  const [customer, organization] = await Promise.all([
    resolveCustomer(client, String(customerRef)),
    client.getBillingOrganization(),
  ]);

  // Due date: explicit, else the customer's terms, else the organization's, else the document date.
  const terms = dueFormat ?? parseDueDateFormat(String(customer.DueDateFormat ?? '')) ?? parseDueDateFormat(String(organization.dueDateFormat ?? ''));
  const dueDate = explicitDue ?? (terms ? computeDueDate(date, terms) : date);

  const payload = buildDraftPayload({
    kind,
    organization,
    customer,
    computed,
    vatIncluded,
    date,
    dueDate,
    topComment: options.comment,
    footer: options.footer,
    purchaseOrderReference: options.po,
  });

  if (options.dryRun) {
    if (options.json) return writeJson({ dryRun: true, payload });
    console.error(`Would create a draft ${kind} for ${customer.Name}, dated ${date.toISOString().slice(0, 10)}, due ${dueDate.toISOString().slice(0, 10)}:`);
    printComputed(computed);
    return;
  }

  const created = await client.createBillingDocument(payload);
  const document = await client.getBillingDocument(created.Id);
  if (options.json) return writeJson(document);
  console.error(`Created draft ${kind} ${document.Id}`);
  printDocument(document);
  console.error(`\nNext: agentio falco invoices send ${document.Id} --dry-run`);
}

function emailList(value: string | undefined): string {
  return (value ?? '')
    .split(/[,;]/)
    .map((e) => e.trim())
    .filter(Boolean)
    .join(';');
}

async function runSend(id: string, options: CommandOptions): Promise<void> {
  const { client, profile } = await getFalcoClient(options.profile);
  if (!options.dryRun) await enforceWriteAccess('falco', profile, 'send an invoice');

  const document = await client.getBillingDocument(id);
  const kind = kindOf(document);
  if (document.Status !== 'Draft') {
    throw new CliError('INVALID_PARAMS', `Document ${id} is ${document.Status}, not a draft; it was already sent`);
  }

  const created = document.CreationDate ? parseDay(document.CreationDate.slice(0, 10), 'CreationDate') : today();
  const number = await client.getNextDocumentNumber(kind, created);
  const reference = structuredReference(kind, number);

  const receiver = options.to ?? document.ReceiverEmailAddress ?? '';
  if (options.email && !receiver) {
    throw new CliError('INVALID_PARAMS', 'The customer has no email address', 'Pass --to, or set one with: agentio falco customers update');
  }
  if (options.peppol && !document.ReceiverPeppolIdentifier) {
    const customer = document.CustomerId ? await client.getCustomer(document.CustomerId) : null;
    if (!customer?.IsPeppolRecipient) {
      throw new CliError('INVALID_PARAMS', 'The customer is not registered as a Peppol recipient', 'Set one with: agentio falco customers update <id> --peppol-id <id>');
    }
  }

  const channels = [options.email && `email to ${receiver}`, options.peppol && 'Peppol'].filter(Boolean).join(' and ');
  const summary = `${kind} ${number} (${reference}) for ${document.CustomerName ?? document.ReceiverCompanyName}, ${document.FinalAmount} ${document.CurrencyCode ?? 'EUR'}`;

  if (options.dryRun) {
    if (options.json) return writeJson({ dryRun: true, id, number, reference, email: !!options.email, peppol: !!options.peppol, receiver });
    console.log(`Would send ${summary}${channels ? ` by ${channels}` : ', without sending it anywhere'}.`);
    return;
  }

  const organization = await client.getBillingOrganization();
  const language = String(document.Language ?? organization.defaultLanguageCode ?? 'fr').toUpperCase();
  const template = (kind === 'invoice' ? organization.invoiceEmail : organization.creditNoteEmail) as Record<string, unknown> | null;
  const message = options.message ?? (typeof template?.[`content${language}`] === 'string' ? template[`content${language}`] : '');

  const result = await client.sendBillingDocument({
    BillingDocumentId: id,
    DocumentNumber: number,
    Communication: reference,
    SendByEmail: !!options.email,
    SendByPeppol: !!options.peppol,
    ReceiverEmail: receiver,
    SenderEmail: organization.email ?? '',
    AdditionalEmails: options.cc !== undefined ? emailList(options.cc) : String(document.AdditionalEmails ?? ''),
    EmailContent: String(message ?? ''),
    PaymentStatus: document.PaymentStatus,
    UsePeppolTestServer: false,
  });

  const sent = await client.getBillingDocument(id);
  const problems = [
    result.HasError && 'the server reported an error',
    result.HasEmailError && 'the email failed',
    result.HasPeppolError && 'the Peppol delivery failed',
  ].filter(Boolean);
  if (options.json) return writeJson({ ...sent, sendResult: result });
  console.error(`Sent ${summary}${channels ? ` by ${channels}` : ''}.`);
  printDocument(sent);
  if (problems.length > 0) {
    throw new CliError('API_ERROR', `Document ${id} was finalized, but ${problems.join(' and ')}`);
  }
}
