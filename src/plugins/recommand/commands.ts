import { required } from '../../utils/required';
import type { Command } from 'commander';
import { basename, extname } from 'node:path';
import { createClientGetter } from '../../utils/client-factory';
import { CliError, handleError } from '../../utils/errors';
import { addExamples } from '../../utils/command-tree';
import { addJsonOption } from '../../utils/output';
import { createProfileCommands } from '../../utils/profile-commands';
import { enforceWriteAccess } from '../../utils/read-only';
import { readStdinRaw } from '../../utils/stdin';
import { addProfileWithSetup } from '../profile-host';
import type { InputSpec, SetupContext, SetupResult } from '../../plugin-sdk';
import { answerOrAsk, checkAnswer } from '../setup-inputs';
import type { ProfileAddOptions } from '../types';
import { DEFAULT_URL, RecommandApiError, RecommandClient, type CompanyCollection, type Query, type TeamCollection } from './client';
import {
  buildDocument,
  checkCountry,
  checkDate,
  checkIdempotencyKey,
  checkPeppolAddress,
  customerAsBuyer,
  defaultIdempotencyKey,
  documentNumber,
  latest,
  nextInSequence,
  NUMBER_FIELD,
  parseJsonObject,
  type DocumentFlags,
  type SendKind,
} from './document-builder';
import { printCompanies, printDocuments, printResult } from './output';
import type { ApiObject, Company, RecommandCredentials, TransmittedDocument } from './types';

const SERVICE = 'recommand';
const MAX_LIMIT = 200;

export const API_KEY_INPUT: InputSpec = { label: 'API key', kind: 'text', help: 'The key id from Recommand, API Keys (key_...)' };
export const API_SECRET_INPUT: InputSpec = { label: 'API secret', kind: 'secret', help: 'Shown once when the key is created (secret_...)' };
const URL_INPUT: InputSpec = { label: 'Recommand URL', kind: 'url' };

const getRecommandClient = createClientGetter<RecommandCredentials, RecommandClient>({
  service: SERVICE,
  createClient: (credentials) => new RecommandClient(credentials),
});

async function getWritableClient(profileName: string | undefined, operation: string): Promise<RecommandClient> {
  const { client, profile } = await getRecommandClient(profileName);
  await enforceWriteAccess(SERVICE, profile, operation);
  console.error(`recommand [${client.environment}] ${profile}: ${operation}`);
  return client;
}

/** Sending and deleting on a live team cannot be undone: they need --yes there, and never in a playground. */
export function requireYesOnLive(client: RecommandClient, yes: boolean | undefined, operation: string): void {
  if (client.environment === 'live' && !yes) {
    throw new CliError('INVALID_PARAMS', `Refusing to ${operation} on a live Recommand team without --yes`,
      'This cannot be undone. Check it with --dry-run where the command has one, then add --yes');
  }
}

export interface RecommandProfileAddOptions extends ProfileAddOptions {
  apiKey?: string;
  apiSecret?: string;
  url?: string;
  company?: string;
}

function slug(text: string): string {
  return text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'default';
}

export async function recommandProfileAdd(options: RecommandProfileAddOptions, context: SetupContext): Promise<SetupResult<RecommandCredentials>> {
  const url = checkAnswer(URL_INPUT, options.url ?? DEFAULT_URL);
  const apiKey = await answerOrAsk(context, API_KEY_INPUT, options.apiKey);
  // Asked even when the key id is a flag, so the secret can stay out of shell history.
  const apiSecret = await answerOrAsk(context, API_SECRET_INPUT, options.apiSecret);

  const probe = new RecommandClient({ url, apiKey, apiSecret, environment: 'live' });
  await probe.verifyAuth();
  const { environment, playground } = await probe.detectEnvironment();
  context.log(`The key works: ${environment === 'live' ? 'a live team' : `playground "${required(playground).name}"${environment === 'test-network' ? ' on the Peppol Test Network' : ''}`}`);

  let defaultCompanyId: string | undefined;
  if (options.company !== undefined) {
    defaultCompanyId = (await probe.getCompany(checkAnswer({ label: 'Company id', kind: 'text' }, options.company))).id;
  } else {
    const companies = await probe.listCompanies();
    if (companies.length === 1) defaultCompanyId = companies[0].id;
    context.log(companies.length === 1 ? `Default company: ${companies[0].name}` : `${companies.length} companies: commands that act for one take --company`);
  }
  if (environment === 'live') {
    context.log('Live team: sends and deletes need --yes. Prefer a key with only the permissions the agent needs, and --read-only for reading');
  }

  const credentials: RecommandCredentials = {
    url, apiKey, apiSecret, environment,
    ...(playground ? { teamId: playground.id, teamName: playground.name } : {}),
    ...(defaultCompanyId ? { defaultCompanyId } : {}),
  };
  return {
    credentials,
    suggestedProfileName: playground ? slug(playground.name) : 'default',
    info: `Recommand profile saved (${environment})`,
  };
}

// --- Shared helpers ----------------------------------------------------------

const PROFILE_OPTION = 'Profile name (optional if only one profile exists)';
const collect = (value: string, previous: string[] = []) => [...previous, value];

function leaf(parent: Command, name: string, description: string): Command {
  return addJsonOption(parent.command(name).description(description).option('--profile <name>', PROFILE_OPTION), 'Print the answer as one line of JSON');
}

interface CommandOptions {
  address?: string;
  all?: boolean;
  apiKey?: string;
  apiSecret?: string;
  as?: string;
  attach?: string[];
  body?: string;
  businessCard?: boolean;
  buyerCity?: string;
  buyerCountry?: string;
  buyerEmail?: string;
  buyerEnterpriseNumber?: string;
  buyerName?: string;
  buyerPostalCode?: string;
  buyerRef?: string;
  buyerStreet?: string;
  buyerVat?: string;
  city?: string;
  company?: string;
  country?: string;
  currency?: string;
  customer?: string;
  deliveryStatus?: string;
  direction?: string;
  doctypeId?: string;
  document?: string;
  dryRun?: boolean;
  dueDate?: string;
  email?: string;
  emailHtmlBody?: string;
  emailHtmlBodyFile?: string;
  emailOnly?: boolean;
  emailReplyTo?: string;
  emailSubject?: string;
  emailTo?: string[];
  emailWhen?: string;
  endpointDetails?: boolean;
  enterpriseNumber?: string;
  from?: string;
  idempotencyKey?: string;
  invoiceRef?: string[];
  issueDate?: string;
  json?: boolean;
  label?: string;
  limit?: string;
  line?: string[];
  migrationKey?: string;
  name?: string;
  note?: string;
  number?: string;
  out?: string;
  page?: string;
  pdf?: string;
  phone?: string;
  po?: string;
  postalCode?: string;
  processId?: string;
  profile?: string;
  readOnly?: boolean;
  search?: string;
  sendsOnly?: boolean;
  testNetwork?: boolean;
  to?: string;
  type?: string;
  unread?: boolean;
  url?: string;
  vat?: string;
  xml?: boolean;
  yes?: boolean;
}

function run<Args extends unknown[] = string[]>(action: (args: Args, options: CommandOptions) => Promise<void>) {
  return async (...received: unknown[]) => {
    const command = received[received.length - 1] as Command;
    try {
      await action(received.slice(0, -2) as Args, command.opts());
    } catch (error) {
      handleError(error);
    }
  };
}

/** Text from a file, or stdin for "-". */
async function readInput(value: string, flag: string): Promise<string> {
  if (value === '-') {
    const piped = await readStdinRaw();
    if (!piped?.trim()) throw new CliError('INVALID_PARAMS', `${flag} - reads stdin, and nothing was piped`);
    return piped;
  }
  const file = Bun.file(value);
  if (!(await file.exists())) throw new CliError('INVALID_PARAMS', `${flag}: no file at ${value}`);
  return file.text();
}

async function readJsonInput(value: string | undefined, flag: string): Promise<ApiObject> {
  return value === undefined ? {} : parseJsonObject(await readInput(value, flag), flag);
}

/** --body: inline JSON, a file, or - for stdin. */
async function jsonOption(value: string): Promise<ApiObject> {
  const text = value.trim().startsWith('{') ? value : await readInput(value, '--body');
  return parseJsonObject(text, '--body');
}

function parseLimit(input: string | undefined): number | undefined {
  if (input === undefined) return undefined;
  const n = Number(input);
  if (!/^\d+$/.test(input.trim()) || n < 1 || n > MAX_LIMIT) throw new CliError('INVALID_PARAMS', `--limit must be a whole number from 1 to ${MAX_LIMIT}`);
  return n;
}

function parsePage(input: string | undefined): number | undefined {
  if (input === undefined) return undefined;
  if (!/^\d+$/.test(input.trim()) || Number(input) < 1) throw new CliError('INVALID_PARAMS', '--page must be a whole number from 1');
  return Number(input);
}

function choice<T extends string>(value: string | undefined, allowed: readonly T[], flag: string): T | undefined {
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) throw new CliError('INVALID_PARAMS', `${flag} must be one of: ${allowed.join(', ')}`);
  return value as T;
}

/** --company, else the profile's default, else the team's only company; a VAT or enterprise number matching one company works too. */
async function resolveCompany(client: RecommandClient, given: string | undefined): Promise<string> {
  if (given !== undefined) {
    const text = given.trim();
    if (/^c_/.test(text)) return text;
    const matches = (await client.listCompanies()).filter((c) => c.vatNumber?.toUpperCase() === text.toUpperCase() || c.enterpriseNumber === text);
    if (matches.length === 1) return matches[0].id;
    throw new CliError('INVALID_PARAMS', `No single company matches "${given}"`, 'Give a company id: agentio recommand companies list');
  }
  if (client.defaultCompanyId) return client.defaultCompanyId;
  const companies = await client.listCompanies();
  if (companies.length === 1) return companies[0].id;
  throw new CliError('INVALID_PARAMS', companies.length ? 'Several companies: say which with --company' : 'The team has no company yet',
    companies.length ? companies.map((c) => `${c.id} ${c.name}`).join('; ') : 'Create one: agentio recommand companies create');
}

/** Bytes to --out, or stdout for "-". */
async function writeOut(bytes: Uint8Array, out: string): Promise<void> {
  if (out === '-') {
    process.stdout.write(bytes);
    return;
  }
  await Bun.write(out, bytes);
  console.error(`Wrote ${out} (${bytes.length} bytes)`);
}

// --- Companies ---------------------------------------------------------------

function companyFields(command: Command): Command {
  return command
    .option('--name <name>', 'Company name')
    .option('--address <text>', 'Street and number')
    .option('--postal-code <code>', 'Postal code')
    .option('--city <name>', 'City')
    .option('--country <code>', 'Two-letter country code, such as BE')
    .option('--vat <number>', 'VAT number with its country prefix, such as BE0123456749')
    .option('--enterprise-number <number>', 'Enterprise number, without scheme (inferred from the VAT number for Belgium)')
    .option('--email <address>', 'Contact email')
    .option('--phone <number>', 'Contact phone')
    .option('--sends-only', 'Do not register the company to receive documents (isSmpRecipient false)')
    .option('--body <file|->', 'The company as Recommand JSON; the flags above override its fields');
}

async function companyBody(options: CommandOptions): Promise<ApiObject> {
  const body = await readJsonInput(options.body, '--body');
  const set = (key: string, value: string | undefined) => { if (value !== undefined) body[key] = value.trim(); };
  set('name', options.name);
  set('address', options.address);
  set('postalCode', options.postalCode);
  set('city', options.city);
  if (options.country !== undefined) body.country = checkCountry(options.country, '--country');
  set('vatNumber', options.vat);
  set('enterpriseNumber', options.enterpriseNumber);
  set('email', options.email);
  set('phone', options.phone);
  if (options.sendsOnly) body.isSmpRecipient = false;
  return body;
}

function registerCompanyCommands(recommand: Command): void {
  const companies = recommand.command('companies').description('Companies that send and receive documents');

  addExamples(leaf(companies, 'list', 'List the team\'s companies')
    .option('--vat <number>', 'Only the company with this VAT number')
    .option('--enterprise-number <number>', 'Only the company with this enterprise number')
    .action(run(async (_a, options) => {
      const { client } = await getRecommandClient(options.profile);
      const list = await client.listCompanies({ vatNumber: options.vat, enterpriseNumber: options.enterpriseNumber });
      if (options.json) printResult(list, true); else printCompanies(list);
    })), `Examples:

  agentio recommand companies list
  agentio recommand companies list --vat BE0758529112 --json`);

  addExamples(leaf(companies, 'get', 'Show one company').argument('<id>', 'Company id')
    .action(run(async ([id], options) => {
      const { client } = await getRecommandClient(options.profile);
      printResult(await client.getCompany(id), options.json);
    })), `Examples:

  agentio recommand companies get c_01ABC`);

  addExamples(companyFields(leaf(companies, 'create', 'Create a company; prints it and the URL where it is verified'))
    .action(run(async (_a, options) => {
      const body = await companyBody(options);
      const client = await getWritableClient(options.profile, 'create a company');
      printResult(await client.createCompany(body), options.json);
    })), `Examples:

  agentio recommand companies create --name "Acme SRL" --address "Rue de la Loi 1" --postal-code 1000 \
    --city Brussels --country BE --vat BE0123456749

The company must be verified before it sends or receives: open the printed verificationUrl.`);

  addExamples(companyFields(leaf(companies, 'update', 'Change a company; changing its VAT or enterprise number revokes its verification')).argument('<id>', 'Company id')
    .action(run(async ([id], options) => {
      const body = await companyBody(options);
      if (!Object.keys(body).length) throw new CliError('INVALID_PARAMS', 'Nothing to change', 'Give at least one field');
      const client = await getWritableClient(options.profile, 'update a company');
      printResult(await client.updateCompany(id, body), options.json);
    })), `Examples:

  agentio recommand companies update c_01ABC --email billing@acme.example`);

  addExamples(leaf(companies, 'delete', 'Delete a company, its Peppol registration and every document stored for it').argument('<id>', 'Company id')
    .option('--yes', 'Confirm on a live team; this cannot be undone')
    .action(run(async ([id], options) => {
      const client = await getWritableClient(options.profile, `delete company ${id}`);
      requireYesOnLive(client, options.yes, 'delete a company');
      printResult(await client.deleteCompany(id), options.json);
    })), `Examples:

  agentio recommand companies delete c_01ABC --profile sandbox
  agentio recommand companies delete c_01ABC --profile prod --yes`);

  addExamples(leaf(companies, 'verify', 'Start the identity check; prints the URL where a representative completes it').argument('<id>', 'Company id')
    .action(run(async ([id], options) => {
      const client = await getWritableClient(options.profile, `verify company ${id}`);
      printResult(await client.verifyCompany(id), options.json);
    })), `Examples:

  agentio recommand companies verify c_01ABC`);

  registerCompanyCollection(companies, 'identifiers', 'identifiers', 'Peppol identifiers a company is addressed by', 'identifiers', `--body '{"scheme":"0088","identifier":"5400000000003"}'`);
  registerCompanyCollection(companies, 'document-types', 'document-types', 'Document types a company receives', 'documentTypes', `--body '{"docTypeId":"urn:...","processId":"urn:..."}'`);
  registerCompanyCollection(companies, 'notification-emails', 'notification-email-addresses', 'Addresses emailed when a company sends or receives', 'notificationEmailAddresses', `--body '{"email":"ap@acme.example","notifyIncoming":true,"notifyOutgoing":false}'`);
}

function registerCompanyCollection(companies: Command, name: string, collection: CompanyCollection, description: string, listKey: string, bodyExample: string): void {
  const group = companies.command(name).description(description);
  const item = name.replace(/s$/, '');
  const at = (client: RecommandClient, companyId: string, id: string) => `${client.companyCollection(companyId, collection)}/${encodeURIComponent(id)}`;

  addExamples(leaf(group, 'list', `List a company's ${name}`).argument('<companyId>', 'Company id')
    .action(run(async ([companyId], options) => {
      const { client } = await getRecommandClient(options.profile);
      const answer = await client.request('GET', client.companyCollection(companyId, collection));
      printResult(answer[listKey] ?? answer, options.json);
    })), `Examples:

  agentio recommand companies ${name} list c_01ABC`);

  addExamples(leaf(group, 'get', `Show one of a company's ${name}`).argument('<companyId>', 'Company id').argument('<id>', `The ${item} id`)
    .action(run(async ([companyId, id], options) => {
      const { client } = await getRecommandClient(options.profile);
      printResult(await client.request('GET', at(client, companyId, id)), options.json);
    })), `Examples:

  agentio recommand companies ${name} get c_01ABC <id>`);

  addExamples(leaf(group, 'add', `Add to a company's ${name}`).argument('<companyId>', 'Company id')
    .requiredOption('--body <json|file|->', 'The new entry as Recommand JSON, inline, from a file, or - for stdin')
    .action(run(async ([companyId], options) => {
      const body = await jsonOption(required(options.body, '--body'));
      const client = await getWritableClient(options.profile, `add a company ${item}`);
      printResult(await client.request('POST', client.companyCollection(companyId, collection), { body }), options.json);
    })), `Examples:

  agentio recommand companies ${name} add c_01ABC ${bodyExample}`);

  addExamples(leaf(group, 'update', `Change one of a company's ${name}`).argument('<companyId>', 'Company id').argument('<id>', `The ${item} id`)
    .requiredOption('--body <json|file|->', 'The changed fields as Recommand JSON, inline, from a file, or - for stdin')
    .action(run(async ([companyId, id], options) => {
      const body = await jsonOption(required(options.body, '--body'));
      const client = await getWritableClient(options.profile, `update a company ${item}`);
      printResult(await client.request('PUT', at(client, companyId, id), { body }), options.json);
    })), `Examples:

  agentio recommand companies ${name} update c_01ABC <id> ${bodyExample}`);

  addExamples(leaf(group, 'delete', `Remove one of a company's ${name}`).argument('<companyId>', 'Company id').argument('<id>', `The ${item} id`)
    .action(run(async ([companyId, id], options) => {
      const client = await getWritableClient(options.profile, `delete a company ${item}`);
      printResult(await client.request('DELETE', at(client, companyId, id)), options.json);
    })), `Examples:

  agentio recommand companies ${name} delete c_01ABC <id>`);

  if (collection !== 'identifiers') return;

  addExamples(leaf(group, 'schemes', 'List the identifier schemes a company can use').argument('<companyId>', 'Company id')
    .action(run(async ([companyId], options) => {
      const { client } = await getRecommandClient(options.profile);
      printResult(await client.request('GET', `${client.companyCollection(companyId, collection)}/schemes`), options.json);
    })), `Examples:

  agentio recommand companies identifiers schemes c_01ABC`);

  addExamples(leaf(group, 'migrate', 'Move an identifier from another Peppol provider with its migration key').argument('<companyId>', 'Company id').argument('<id>', 'Identifier id')
    .requiredOption('--migration-key <key>', 'The key the previous provider issued')
    .action(run(async ([companyId, id], options) => {
      const client = await getWritableClient(options.profile, 'migrate an identifier');
      printResult(await client.request('POST', `${at(client, companyId, id)}/migration`, { body: { migrationKey: options.migrationKey } }), options.json);
    })), `Examples:

  agentio recommand companies identifiers migrate c_01ABC ci_01XYZ --migration-key <key>`);

  addExamples(leaf(group, 'migrations', 'List an identifier\'s migrations').argument('<companyId>', 'Company id').argument('<id>', 'Identifier id')
    .action(run(async ([companyId, id], options) => {
      const { client } = await getRecommandClient(options.profile);
      printResult(await client.request('GET', `${at(client, companyId, id)}/migrations`), options.json);
    })), `Examples:

  agentio recommand companies identifiers migrations c_01ABC ci_01XYZ`);
}

// --- Documents ---------------------------------------------------------------

const DIRECTIONS = ['incoming', 'outgoing'] as const;
const DELIVERY = ['pending', 'delivered', 'failed'] as const;
const KIND_FLAG: Record<string, SendKind> = { invoice: 'invoice', 'credit-note': 'creditNote' };

function documentQuery(options: CommandOptions, companyId: string | undefined): Query {
  return {
    companyId,
    direction: choice(options.direction, DIRECTIONS, '--direction'),
    type: options.type,
    isUnread: options.unread ? true : undefined,
    deliveryStatus: choice(options.deliveryStatus, DELIVERY, '--delivery-status'),
    labelId: options.label,
    from: options.from === undefined ? undefined : checkDate(options.from, '--from'),
    to: options.to === undefined ? undefined : checkDate(options.to, '--to'),
    search: options.search,
    excludeAttachments: true,
  };
}

/** Every document matching the query, page after page. */
async function allDocuments(client: RecommandClient, query: Query, progress: boolean): Promise<TransmittedDocument[]> {
  const documents: TransmittedDocument[] = [];
  for (let page = 1; ; page++) {
    const answer = await client.listDocuments({ ...query, page, limit: MAX_LIMIT });
    documents.push(...answer.documents);
    if (progress) console.error(`  [page ${page}/${answer.pagination.totalPages}] ${documents.length} of ${answer.pagination.total}`);
    if (page >= answer.pagination.totalPages) return documents;
  }
}

export interface LastAndNext {
  companyId: string;
  type: SendKind;
  last: { id: string; number: string | null; createdAt: string; receiverId: string | null; deliveryStatus: string | null } | null;
  nextNumber: string | null;
}

/** The last outgoing document of one kind for one company, and the number that would follow it. */
export async function lastAndNext(client: RecommandClient, companyId: string, kind: SendKind): Promise<LastAndNext> {
  const documents = await allDocuments(client, { companyId, direction: 'outgoing', type: kind, excludeAttachments: true }, false);
  const last = latest(documents);
  const number = last ? documentNumber(last) : undefined;
  return {
    companyId,
    type: kind,
    last: last ? { id: last.id, number: number ?? null, createdAt: last.createdAt, receiverId: last.receiverId, deliveryStatus: last.deliveryStatus ?? null } : null,
    nextNumber: number ? nextInSequence(number) ?? null : null,
  };
}

function kindOf(value: string): SendKind {
  const kind = KIND_FLAG[value];
  if (!kind) throw new CliError('INVALID_PARAMS', '--type must be invoice or credit-note');
  return kind;
}

function registerDocumentCommands(recommand: Command): void {
  const documents = recommand.command('documents').description('Documents sent and received');

  addExamples(leaf(documents, 'list', 'List documents, one page at a time or --all')
    .option('--company <id>', 'Only this company (id or VAT number)')
    .option('--direction <direction>', 'incoming or outgoing')
    .option('--type <type>', 'invoice, creditNote, selfBillingInvoice, selfBillingCreditNote, messageLevelResponse, invoiceResponse')
    .option('--unread', 'Only unread documents')
    .option('--delivery-status <status>', 'pending, delivered or failed')
    .option('--label <id>', 'Only documents with this label')
    .option('--from <date>', 'Created on or after YYYY-MM-DD')
    .option('--to <date>', 'Created before YYYY-MM-DD')
    .option('--search <text>', 'Search term')
    .option('--limit <n>', `Documents per page, 1 to ${MAX_LIMIT} (default 10)`)
    .option('--page <n>', 'Page, from 1')
    .option('--all', 'Every page')
    .action(run(async (_a, options) => {
      const { client } = await getRecommandClient(options.profile);
      const companyId = options.company === undefined ? undefined : await resolveCompany(client, options.company);
      const query = documentQuery(options, companyId);
      if (options.all) {
        const list = await allDocuments(client, query, true);
        if (options.json) printResult({ documents: list }, true); else printDocuments(list);
        return;
      }
      const answer = await client.listDocuments({ ...query, limit: parseLimit(options.limit), page: parsePage(options.page) });
      if (options.json) {
        printResult(answer, true);
        return;
      }
      printDocuments(answer.documents);
      console.error(`Page ${answer.pagination.page} of ${answer.pagination.totalPages} (${answer.pagination.total} documents)`);
    })), `Examples:

  agentio recommand documents list --direction incoming --unread
  agentio recommand documents list --direction outgoing --type invoice --from 2026-01-01 --all --json`);

  addExamples(leaf(documents, 'inbox', 'Every unread incoming document (not paginated)')
    .option('--company <id>', 'Only this company (id or VAT number)')
    .action(run(async (_a, options) => {
      const { client } = await getRecommandClient(options.profile);
      const companyId = options.company === undefined ? undefined : await resolveCompany(client, options.company);
      const list = await client.inbox(companyId);
      if (list.length > MAX_LIMIT) console.error(`${list.length} unread documents: mark the processed ones read, or page with documents list --unread`);
      if (options.json) printResult({ documents: list }, true); else printDocuments(list);
    })), `Examples:

  agentio recommand documents inbox
  agentio recommand documents inbox --json | jq -r '.documents[].id'`);

  addExamples(leaf(documents, 'get', 'Show one document with its parsed contents')
    .argument('<id>', 'Document id')
    .option('--xml', 'Print only the document XML')
    .action(run(async ([id], options) => {
      const { client } = await getRecommandClient(options.profile);
      const document = await client.getDocument(id);
      if (options.xml) {
        if (!document.xml) throw new CliError('NOT_FOUND', `Document ${id} has no stored XML`);
        process.stdout.write(document.xml.endsWith('\n') ? document.xml : `${document.xml}\n`);
        return;
      }
      printResult(document, options.json);
    })), `Examples:

  agentio recommand documents get doc_01ABC
  agentio recommand documents get doc_01ABC --xml > invoice.xml`);

  addExamples(leaf(documents, 'last', 'The last outgoing invoice or credit note of a company')
    .option('--company <id>', 'Company (id or VAT number)')
    .option('--type <type>', 'invoice or credit-note', 'invoice')
    .action(run(async (_a, options) => {
      const kind = kindOf(required(options.type, '--type'));
      const { client } = await getRecommandClient(options.profile);
      const answer = await lastAndNext(client, await resolveCompany(client, options.company), kind);
      if (!answer.last && !options.json) {
        console.log('No outgoing document of this type yet.');
        return;
      }
      printResult({ document: answer.last }, options.json);
    })), `Examples:

  agentio recommand documents last
  agentio recommand documents last --type credit-note --json`);

  addExamples(leaf(documents, 'next-number', 'The number that follows the last outgoing invoice or credit note')
    .option('--company <id>', 'Company (id or VAT number)')
    .option('--type <type>', 'invoice or credit-note', 'invoice')
    .action(run(async (_a, options) => {
      const kind = kindOf(required(options.type, '--type'));
      const { client } = await getRecommandClient(options.profile);
      const answer = await lastAndNext(client, await resolveCompany(client, options.company), kind);
      if (options.json) {
        printResult(answer, true);
        return;
      }
      if (!answer.last) throw new CliError('NOT_FOUND', 'No outgoing document of this type yet', 'Choose the first number yourself');
      if (!answer.nextNumber) throw new CliError('NOT_FOUND', `The last number, ${String(answer.last.number)}, has no digits to count on`, 'Choose the next number yourself');
      console.error(`Last: ${String(answer.last.number)} (${answer.last.createdAt})`);
      console.log(answer.nextNumber);
    })), `Examples:

  agentio recommand documents next-number
  agentio recommand send invoice --number "$(agentio recommand documents next-number)" ...

The last run of digits goes up by one and keeps its width: INV-2026-0912 is followed by INV-2026-0913.`);

  addExamples(leaf(documents, 'download', 'Download everything stored for a document as a zip')
    .argument('<id>', 'Document id')
    .option('--out <file>', 'Where to write it, or - for stdout (default: <id>.zip)')
    .option('--pdf <when>', 'Add a generated PDF: never, always or when-missing', 'never')
    .action(run(async ([id], options) => {
      const pdf = ({ never: 'never', always: 'always', 'when-missing': 'when_no_pdf_attachment' } as const)[options.pdf as 'never' | 'always' | 'when-missing'];
      if (!pdf) throw new CliError('INVALID_PARAMS', '--pdf must be never, always or when-missing');
      const { client } = await getRecommandClient(options.profile);
      const answer = await client.downloadPackage(id, pdf);
      await writeOut(answer.bytes, options.out ?? `${basename(id)}.zip`);
    })), `Examples:

  agentio recommand documents download doc_01ABC --pdf when-missing
  agentio recommand documents download doc_01ABC --out - | bsdtar -xf -`);

  addExamples(leaf(documents, 'render', 'Render a document as a readable PDF or HTML page')
    .argument('<id>', 'Document id')
    .option('--as <format>', 'pdf or html', 'pdf')
    .option('--out <file>', 'Where to write it, or - for stdout (default: <id>.pdf or <id>.html)')
    .action(run(async ([id], options) => {
      const as = required(choice(options.as, ['pdf', 'html'] as const, '--as'));
      const { client } = await getRecommandClient(options.profile);
      const answer = await client.render(id, as);
      await writeOut(answer.bytes, options.out ?? `${basename(id)}.${as}`);
    })), `Examples:

  agentio recommand documents render doc_01ABC
  agentio recommand documents render doc_01ABC --as html --out -`);

  addExamples(leaf(documents, 'mark-read', 'Mark documents read, which takes them out of the inbox')
    .argument('<ids...>', 'Document ids')
    .option('--unread', 'Put them back in the inbox instead')
    .action(run<[string[]]>(async ([list], options) => {
      const client = await getWritableClient(options.profile, `mark ${list.length} document(s) ${options.unread ? 'unread' : 'read'}`);
      for (const id of list) await client.markAsRead(id, !options.unread);
      printResult({ marked: list, read: !options.unread }, options.json);
    })), `Examples:

  agentio recommand documents mark-read doc_01ABC doc_01DEF
  agentio recommand documents mark-read doc_01ABC --unread`);

  for (const [name, assign] of [['label', true], ['unlabel', false]] as const) {
    addExamples(leaf(documents, name, assign ? 'Give a document a label' : 'Take a label off a document')
      .argument('<id>', 'Document id').argument('<labelId>', 'Label id')
      .action(run(async ([id, labelId], options) => {
        const client = await getWritableClient(options.profile, `${name} document ${id}`);
        printResult(await client.labelDocument(id, labelId, assign), options.json);
      })), `Examples:

  agentio recommand documents ${name} doc_01ABC lbl_01XYZ`);
  }

  addExamples(leaf(documents, 'delete', 'Delete a document and everything stored with it; nothing is withdrawn from Peppol')
    .argument('<id>', 'Document id')
    .option('--yes', 'Confirm on a live team; this cannot be undone')
    .action(run(async ([id], options) => {
      const client = await getWritableClient(options.profile, `delete document ${id}`);
      requireYesOnLive(client, options.yes, 'delete a document');
      printResult(await client.deleteDocument(id), options.json);
    })), `Examples:

  agentio recommand documents delete doc_01ABC --profile sandbox`);
}

// --- Sending -----------------------------------------------------------------

function sendFlags(command: Command): Command {
  return command
    .option('--company <id>', 'Sending company (id or VAT number; default: the profile\'s)')
    .option('--to <address>', 'Recipient Peppol address, such as 0208:0477889997')
    .option('--email-only', 'Send by email only (needs --email-to)')
    .option('--email-to <address>', 'Email the document to this address; repeat for several', collect)
    .option('--email-when <when>', 'always, or on_peppol_failure (the default with --to)')
    .option('--email-subject <text>', 'Email subject')
    .option('--email-html-body <html>', 'HTML body of the email (default: generated from the document type)')
    .option('--email-html-body-file <path>', 'Read the HTML body from a UTF-8 file, or from stdin with - (preferred for agents; avoids shell quoting)')
    .option('--email-reply-to <address>', "Address a reply to the email goes to (default: the issuer's email in the document)")
    .option('--pdf <when>', 'Generate a PDF and embed it: always or never')
    .option('--doctype-id <id>', 'Document type identifier, skipping the recipient lookup (with --process-id)')
    .option('--process-id <id>', 'Process identifier (with --doctype-id)')
    .option('--idempotency-key <key>', 'Retry key (default: from the company, type and number)')
    .option('--dry-run', 'Validate and print the XML that would be sent, sending nothing')
    .option('--yes', 'Confirm on a live team; a sent document cannot be recalled');
}

/** Delivery options shared by every send. */
/** The email HTML body: inline, or from --email-html-body-file (or - for stdin), never both, as gmail treats --body and --body-file. */
/** Stdin can be read once: the email HTML and the document cannot both come from it. */
function checkStdinSharing(options: CommandOptions): void {
  if (options.emailHtmlBodyFile === '-') {
    for (const [flag, value] of [['--document', options.document], ['--body', options.body]] as const) {
      if (value === '-') throw new CliError('INVALID_PARAMS', `--email-html-body-file - and ${flag} - cannot both read stdin`);
    }
  }
}

async function emailHtmlBody(options: CommandOptions): Promise<string | undefined> {
  if (options.emailHtmlBody !== undefined && options.emailHtmlBodyFile !== undefined) {
    throw new CliError('INVALID_PARAMS', 'Cannot use both --email-html-body and --email-html-body-file',
      'Prefer --email-html-body-file (or --email-html-body-file - for stdin) instead of shell-quoting the HTML.');
  }
  if (options.emailHtmlBodyFile === undefined) return options.emailHtmlBody;
  checkStdinSharing(options);
  let html = await readInput(options.emailHtmlBodyFile, '--email-html-body-file');
  // Drop a single trailing newline that editors commonly append.
  if (html.endsWith('\r\n')) html = html.slice(0, -2);
  else if (html.endsWith('\n')) html = html.slice(0, -1);
  return html;
}

export async function envelope(options: CommandOptions): Promise<ApiObject> {
  const body: ApiObject = {};
  const htmlBody = await emailHtmlBody(options);
  if (options.emailOnly && options.to) throw new CliError('INVALID_PARAMS', '--email-only and --to cannot be combined');
  if (options.emailOnly) body.recipient = null;
  else if (options.to !== undefined) body.recipient = checkPeppolAddress(options.to, '--to');
  if (options.emailTo?.length) {
    const when = options.emailWhen === undefined ? undefined : choice(options.emailWhen, ['always', 'on_peppol_failure'] as const, '--email-when');
    body.email = {
      to: options.emailTo.map((address: string) => checkAnswer({ label: '--email-to', kind: 'email' }, address)),
      ...(when ? { when } : options.emailOnly ? {} : { when: 'on_peppol_failure' }),
      ...(options.emailSubject ? { subject: options.emailSubject } : {}),
      ...(htmlBody !== undefined ? { htmlBody } : {}),
      ...(options.emailReplyTo !== undefined ? { replyTo: checkAnswer({ label: '--email-reply-to', kind: 'email' }, options.emailReplyTo) } : {}),
    };
  } else if (options.emailWhen !== undefined || options.emailSubject !== undefined || htmlBody !== undefined || options.emailReplyTo !== undefined) {
    throw new CliError('INVALID_PARAMS', '--email-when, --email-subject, --email-html-body, --email-html-body-file and --email-reply-to need --email-to');
  }
  if (options.emailOnly && !body.email) throw new CliError('INVALID_PARAMS', '--email-only needs --email-to');
  if (options.pdf !== undefined) body.pdfGeneration = { enabled: choice(options.pdf, ['always', 'never'] as const, '--pdf') === 'always' };
  if ((options.doctypeId === undefined) !== (options.processId === undefined)) throw new CliError('INVALID_PARAMS', '--doctype-id and --process-id go together');
  if (options.doctypeId !== undefined) {
    body.doctypeId = options.doctypeId;
    body.processId = options.processId;
  }
  return body;
}

const MIME: Record<string, string> = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.csv': 'text/csv', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.ods': 'application/vnd.oasis.opendocument.spreadsheet' };

async function readAttachments(paths: string[] | undefined): Promise<ApiObject[]> {
  const out: ApiObject[] = [];
  for (const [index, path] of (paths ?? []).entries()) {
    const file = Bun.file(path);
    if (!(await file.exists())) throw new CliError('INVALID_PARAMS', `--attach: no file at ${path}`);
    const mimeCode = MIME[extname(path).toLowerCase()];
    if (!mimeCode) throw new CliError('INVALID_PARAMS', `--attach ${path}: Peppol accepts pdf, png, jpg, csv, xlsx and ods attachments`);
    out.push({ id: `attachment-${index + 1}`, filename: basename(path), mimeCode, embeddedDocument: Buffer.from(await file.arrayBuffer()).toString('base64') });
  }
  return out;
}

/** Send, or with --dry-run generate; then print the answer. */
async function deliver(options: CommandOptions, companyId: string, body: ApiObject, number: string | undefined, client: RecommandClient): Promise<void> {
  if (body.recipient === undefined) throw new CliError('INVALID_PARAMS', 'No recipient', 'Give --to <peppol address>, or --email-only with --email-to');
  if (options.dryRun) {
    if (body.documentType === 'xml') throw new CliError('INVALID_PARAMS', '--dry-run cannot generate a raw XML document: there is nothing to generate');
    const { email: _email, ...generate } = body;
    const answer = await client.generate(companyId, generate);
    if (options.json) printResult(answer, true);
    else process.stdout.write(`${String(answer.xml ?? '').trimEnd()}\n`);
    return;
  }
  requireYesOnLive(client, options.yes, `send a ${String(body.documentType)}`);
  const key = options.idempotencyKey !== undefined
    ? checkIdempotencyKey(options.idempotencyKey)
    : number ? defaultIdempotencyKey(companyId, String(body.documentType), number) : undefined;
  try {
    printResult(await client.send(companyId, body, key), options.json);
  } catch (error) {
    throw explainSendFailure(error, key);
  }
}

/** A failed send says why delivery failed, and whether the document may still have gone out. */
export function explainSendFailure(error: unknown, key: string | undefined): unknown {
  if (!(error instanceof RecommandApiError)) return error;
  const failure = error.sendFailure;
  const retry = key ? `Retry with --idempotency-key "${key}" so it is never sent twice` : undefined;
  if (failure.code === 'idempotency_conflict') {
    return new CliError('INVALID_PARAMS', error.message, 'This key was already used for a different document: a new document needs a new number');
  }
  if (failure.code === 'idempotency_outcome_unknown') {
    return new CliError('API_ERROR', error.message, 'Recommand does not know whether the first attempt was delivered; check documents list before sending again');
  }
  if (failure.category || failure.outcomeUnknown) {
    const what = failure.category ? ` (${failure.channel ?? 'delivery'}: ${failure.category})` : '';
    const suggestion = failure.outcomeUnknown
      ? `The document may have been delivered anyway. ${retry ?? 'Check documents list before sending again'}`
      : retry;
    return new CliError(error.code, `${error.message}${what}`, suggestion);
  }
  return error;
}

function registerSendCommands(recommand: Command): void {
  const send = recommand.command('send').description('Send invoices, credit notes and other documents over Peppol or email');

  for (const [name, kind] of [['invoice', 'invoice'], ['credit-note', 'creditNote']] as const) {
    let command = sendFlags(leaf(send, name, `Send ${name === 'invoice' ? 'an invoice' : 'a credit note'}; Recommand validates it and computes totals and VAT`))
      .requiredOption('--number <number>', `The ${name} number (see documents next-number)`)
      .option('--document <file|->', `The ${name} as Recommand JSON (${kind === 'invoice' ? 'SendInvoice' : 'SendCreditNote'}); flags override its fields`)
      .option('--customer <id>', 'Fill the buyer, and the recipient when --to is absent, from a customer')
      .option('--buyer-name <name>', 'Buyer name')
      .option('--buyer-vat <number>', 'Buyer VAT number')
      .option('--buyer-enterprise-number <number>', 'Buyer enterprise number')
      .option('--buyer-street <text>', 'Buyer street and number')
      .option('--buyer-city <name>', 'Buyer city')
      .option('--buyer-postal-code <code>', 'Buyer postal code')
      .option('--buyer-country <code>', 'Buyer country, such as BE')
      .option('--buyer-email <address>', 'Buyer email')
      .option('--line <line>', '"name=...,quantity=...,price=...,vat=..." (also unit, category, description, id, note); repeat for several', collect)
      .option('--issue-date <date>', 'Issue date, YYYY-MM-DD (default: today)')
      .option('--due-date <date>', 'Due date, YYYY-MM-DD')
      .option('--note <text>', 'Note on the document')
      .option('--buyer-ref <text>', 'Buyer reference')
      .option('--po <reference>', 'Purchase order reference')
      .option('--currency <code>', 'Currency (default EUR)')
      .option('--attach <file>', 'Attach a file (pdf, png, jpg, csv, xlsx, ods); repeat for several', collect);
    if (kind === 'creditNote') command = command.option('--invoice-ref <number[@date]>', 'The invoice this credits; repeat for several', collect);
    addExamples(command.action(run(async (_a, options) => {
      checkStdinSharing(options);
      const base = await readJsonInput(options.document, '--document');
      const attachments = await readAttachments(options.attach);
      const client = options.dryRun ? (await getRecommandClient(options.profile)).client : await getWritableClient(options.profile, `send ${name} ${options.number}`);
      const companyId = await resolveCompany(client, options.company);
      let customer: ApiObject | undefined;
      if (options.customer !== undefined) {
        customer = (await client.request('GET', client.collection('customers', options.customer))).customer as ApiObject;
      }
      const document = buildDocument(kind, base, options as DocumentFlags, attachments, customer ? customerAsBuyer(customer) : undefined);
      const body: ApiObject = { ...(await envelope(options)), documentType: kind, document };
      if (body.recipient === undefined && customer && Array.isArray(customer.peppolAddresses) && customer.peppolAddresses.length) {
        body.recipient = checkPeppolAddress(String(customer.peppolAddresses[0]), 'The customer\'s Peppol address');
      }
      await deliver(options, companyId, body, String(document[NUMBER_FIELD[kind]]), client);
    })), kind === 'invoice' ? `Examples:

  agentio recommand send invoice --number INV-2026-0001 --to 0208:0477889997 \
    --buyer-name "Noordkaai Logistics NV" --buyer-street "Kaai 1" --buyer-city Antwerpen \
    --buyer-postal-code 2000 --buyer-country BE --line "name=Consulting,quantity=6,price=420.00,vat=21" --dry-run

  agentio recommand send invoice --number "$(agentio recommand documents next-number)" \
    --customer cus_01ABC --line "name=Support, December,price=900,vat=21" --due-date 2027-01-31

On a live team a send needs --yes: a document on Peppol cannot be recalled.` : `Examples:

  agentio recommand send credit-note --number CN-2026-0001 --invoice-ref INV-2026-0001 \
    --customer cus_01ABC --line "name=Refund,quantity=1,price=420.00,vat=21"`);
  }

  addExamples(sendFlags(leaf(send, 'document', 'Send any document type in Recommand\'s own JSON, or raw UBL/CII XML'))
    .requiredOption('--type <type>', 'selfBillingInvoice, selfBillingCreditNote, messageLevelResponse, invoiceResponse, invoice, creditNote, or xml')
    .requiredOption('--body <file|->', 'The document (JSON), or for --type xml the XML itself')
    .action(run(async (_a, options) => {
      const types = ['invoice', 'creditNote', 'selfBillingInvoice', 'selfBillingCreditNote', 'messageLevelResponse', 'invoiceResponse', 'xml'] as const;
      const documentType = required(choice(options.type, types, '--type'));
      checkStdinSharing(options);
      const text = await readInput(required(options.body, '--body'), '--body');
      const document = documentType === 'xml' ? text : parseJsonObject(text, '--body');
      const client = options.dryRun ? (await getRecommandClient(options.profile)).client : await getWritableClient(options.profile, `send a ${documentType}`);
      const companyId = await resolveCompany(client, options.company);
      const body: ApiObject = { ...(await envelope(options)), documentType, document };
      const number = typeof document === 'object'
        ? ['invoiceNumber', 'creditNoteNumber', 'id'].map((k) => document[k]).find((v): v is string => typeof v === 'string')
        : undefined;
      await deliver(options, companyId, body, number, client);
    })), `Examples:

  agentio recommand send document --type invoiceResponse --body response.json --to 0208:0477889997
  agentio recommand send document --type xml --body invoice.xml --to 0208:0477889997 --idempotency-key INV-7`);
}

// --- Peppol lookups ----------------------------------------------------------

function registerPeppolCommands(recommand: Command): void {
  const peppol = recommand.command('peppol').description('Look participants up on the Peppol network');

  addExamples(leaf(peppol, 'verify', 'Whether a Peppol address is registered, and what it receives')
    .argument('<address>', 'Peppol address, such as 0208:0477889997')
    .option('--endpoint-details', 'Include service endpoints and providers')
    .option('--business-card', 'Include the business card (name and country)')
    .action(run(async ([address], options) => {
      const { client } = await getRecommandClient(options.profile);
      printResult(await client.verifyRecipient(checkPeppolAddress(address), { includeEndpointDetails: options.endpointDetails ? true : undefined, includeBusinessCard: options.businessCard ? true : undefined }), options.json);
    })), `Examples:

  agentio recommand peppol verify 0208:0477889997 --business-card`);

  addExamples(leaf(peppol, 'supports', 'Whether a Peppol address receives one document type')
    .argument('<address>', 'Peppol address')
    .argument('<documentType>', 'Document type identifier')
    .option('--process-id <id>', 'Only under this process')
    .action(run(async ([address, documentType], options) => {
      const { client } = await getRecommandClient(options.profile);
      printResult(await client.verifyDocumentSupport(checkPeppolAddress(address), documentType, options.processId), options.json);
    })), `Examples:

  agentio recommand peppol supports 0208:0477889997 'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2::Invoice##urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0::2.1'`);

  addExamples(leaf(peppol, 'search', 'Search the Peppol Directory by name or number')
    .argument('<query>', 'Free text')
    .action(run(async ([query], options) => {
      const { client } = await getRecommandClient(options.profile);
      printResult(await client.searchDirectory(query), options.json);
    })), `Examples:

  agentio recommand peppol search "Noordkaai Logistics"`);
}

// --- Customers, suppliers, labels, webhooks ----------------------------------

function registerTeamCollection(recommand: Command, name: TeamCollection, description: string, create: 'create' | 'upsert', example: string): void {
  const group = recommand.command(name).description(description);
  const singular = name.replace(/s$/, '');

  addExamples(leaf(group, 'list', `List ${name}`)
    .option('--search <text>', 'Search term (customers and suppliers)')
    .option('--limit <n>', `Per page, 1 to ${MAX_LIMIT} (customers and suppliers)`)
    .option('--page <n>', 'Page, from 1 (customers and suppliers)')
    .action(run(async (_a, options) => {
      const { client } = await getRecommandClient(options.profile);
      printResult(await client.request('GET', client.collection(name), { query: { search: options.search, limit: parseLimit(options.limit), page: parsePage(options.page) } }), options.json);
    })), `Examples:

  agentio recommand ${name} list`);

  addExamples(leaf(group, 'get', `Show one ${singular}`).argument('<id>', `The ${singular} id`)
    .action(run(async ([id], options) => {
      const { client } = await getRecommandClient(options.profile);
      printResult(await client.request('GET', client.collection(name, id)), options.json);
    })), `Examples:

  agentio recommand ${name} get <id>`);

  addExamples(leaf(group, create, create === 'upsert' ? `Create a ${singular}, or replace the one with the same id or externalId` : `Create a ${singular}`)
    .requiredOption('--body <json|file|->', 'Recommand JSON, inline, from a file, or - for stdin')
    .action(run(async (_a, options) => {
      const body = await jsonOption(required(options.body, '--body'));
      const client = await getWritableClient(options.profile, `${create} a ${singular}`);
      printResult(await client.request('POST', client.collection(name), { body }), options.json);
    })), `Examples:

  agentio recommand ${name} ${create} --body '${example}'`);

  if (name === 'labels' || name === 'webhooks') {
    addExamples(leaf(group, 'update', `Change a ${singular}`).argument('<id>', `The ${singular} id`)
      .requiredOption('--body <json|file|->', 'Recommand JSON, inline, from a file, or - for stdin')
      .action(run(async ([id], options) => {
        const body = await jsonOption(required(options.body, '--body'));
        const client = await getWritableClient(options.profile, `update a ${singular}`);
        printResult(await client.request('PUT', client.collection(name, id), { body }), options.json);
      })), `Examples:

  agentio recommand ${name} update <id> --body '${example}'`);
  }

  addExamples(leaf(group, 'delete', `Delete a ${singular}`).argument('<id>', `The ${singular} id`)
    .action(run(async ([id], options) => {
      const client = await getWritableClient(options.profile, `delete a ${singular}`);
      printResult(await client.request('DELETE', client.collection(name, id)), options.json);
    })), `Examples:

  agentio recommand ${name} delete <id>`);

  if (name !== 'suppliers') return;
  for (const [verb, assign] of [['label', true], ['unlabel', false]] as const) {
    addExamples(leaf(group, verb, assign ? 'Give a supplier a label' : 'Take a label off a supplier')
      .argument('<id>', 'Supplier id').argument('<labelId>', 'Label id')
      .action(run(async ([id, labelId], options) => {
        const client = await getWritableClient(options.profile, `${verb} supplier ${id}`);
        printResult(await client.request(assign ? 'POST' : 'DELETE', `${client.collection('suppliers', id)}/labels/${encodeURIComponent(labelId)}`), options.json);
      })), `Examples:

  agentio recommand suppliers ${verb} sup_01ABC lbl_01XYZ`);
  }
}

// --- Team --------------------------------------------------------------------

function registerTeamCommands(recommand: Command): void {
  addExamples(leaf(recommand, 'whoami', 'Check the key, and show the team kind and its companies')
    .action(run(async (_a, options) => {
      const { client, profile } = await getRecommandClient(options.profile);
      await client.verifyAuth();
      const { environment, playground } = await client.detectEnvironment();
      const companies: Company[] = await client.listCompanies();
      printResult({
        profile,
        environment,
        ...(playground ? { team: { id: playground.id, name: playground.name } } : {}),
        defaultCompanyId: client.defaultCompanyId ?? null,
        companies: companies.map((c) => ({ id: c.id, name: c.name, vatNumber: c.vatNumber, isVerified: c.isVerified, isSmpRecipient: c.isSmpRecipient })),
      }, options.json);
    })), `Examples:

  agentio recommand whoami --profile sandbox`);

  const playground = recommand.command('playground').description('Playground teams, for testing without real deliveries');
  addExamples(leaf(playground, 'show', 'Show the profile\'s playground; fails on a live team')
    .action(run(async (_a, options) => {
      const { client } = await getRecommandClient(options.profile);
      const { environment, playground: current } = await client.detectEnvironment();
      if (!current) throw new CliError('NOT_FOUND', 'This profile\'s team is a live team, not a playground');
      printResult({ environment, playground: current }, options.json);
    })), `Examples:

  agentio recommand playground show`);

  addExamples(leaf(playground, 'create', 'Create a playground team and add you to it; its API keys are made in Recommand')
    .argument('<name>', 'Team name')
    .option('--test-network', 'Send over the Peppol Test Network instead of simulating (cannot be changed later)')
    .action(run(async ([name], options) => {
      const client = await getWritableClient(options.profile, `create playground "${name}"`);
      printResult(await client.createPlayground(name, Boolean(options.testNetwork)), options.json);
    })), `Examples:

  agentio recommand playground create "Integration tests" --test-network`);
}

// --- Registration ------------------------------------------------------------

export function registerRecommandCommands(program: Command): void {
  const recommand = program.command('recommand').description('Peppol e-invoicing with Recommand.eu: send and receive documents, companies, lookups');

  registerTeamCommands(recommand);
  registerCompanyCommands(recommand);
  registerDocumentCommands(recommand);
  registerSendCommands(recommand);
  registerPeppolCommands(recommand);
  registerTeamCollection(recommand, 'customers', 'Customers the team sends documents to', 'upsert', '{"name":"Noordkaai Logistics NV","vatNumber":"BE0477889997","peppolAddresses":["0208:0477889997"],"address":"Kaai 1","city":"Antwerpen","postalCode":"2000","country":"BE"}');
  registerTeamCollection(recommand, 'suppliers', 'Suppliers the team receives documents from', 'upsert', '{"name":"Acme SRL","vatNumber":"BE0123456749","peppolAddresses":["0208:0123456749"]}');
  registerTeamCollection(recommand, 'labels', 'Labels that sort documents and suppliers', 'create', '{"name":"To approve","colorHex":"#F59E0B"}');
  registerTeamCollection(recommand, 'webhooks', 'Webhooks Recommand calls on document events (secrets are masked)', 'create', '{"url":"https://example.com/peppol","companyId":null}');

  const profile = createProfileCommands<RecommandCredentials>(recommand, {
    service: SERVICE,
    displayName: 'Recommand',
    getExtraInfo: (credentials) => (credentials ? ` - ${credentials.environment}${credentials.teamName ? ` · ${credentials.teamName}` : ''}` : ''),
  });

  addExamples(profile
    .command('add')
    .description('Add a Recommand API key; it is checked, and its team kind recorded, before saving')
    .option('--api-key <id>', 'API key id (key_...)')
    .option('--api-secret <secret>', 'API secret (asked for when not given, to keep it out of shell history)')
    .option('--company <id>', 'Default company for commands given no --company')
    .option('--url <url>', `API URL (default: ${DEFAULT_URL})`)
    .option('--profile <name>', 'Profile name (default: the playground name, or default)')
    .option('--read-only', 'Create as read-only profile (blocks write operations)')
    .action(async (options: RecommandProfileAddOptions) => {
      try {
        await addProfileWithSetup(SERVICE, (o, context) => recommandProfileAdd(o as RecommandProfileAddOptions, context), options);
      } catch (error) {
        handleError(error);
      }
    }), `Examples:

  # asks for the key id and secret
  agentio recommand profile add --profile sandbox

  # a live team, read-only, with a default company
  agentio recommand profile add --profile prod --api-key key_xxx --company c_01ABC --read-only`);
}
