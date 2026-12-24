import type { Command } from 'commander';
import { addExamples } from '../../utils/command-tree';
import { CliError, handleError } from '../../utils/errors';
import { addJsonOption, writeJson } from '../../utils/output';
import { enforceWriteAccess } from '../../utils/read-only';
import { getFalcoClient, PROFILE_OPTION } from './commands';
import { printCustomer, printCustomers, printFields } from './output';
import type { BillingCustomer, CustomerFields } from './types';

const LANGUAGES = ['fr', 'nl', 'en', 'de'];

/** A leaf command with the options every customer command takes. */
function leaf(parent: Command, name: string, description: string): Command {
  return addJsonOption(parent.command(name).description(description).option('--profile <name>', PROFILE_OPTION));
}

interface CommandOptions {
  name2?: string;
  address2?: string;
  address?: string;
  cc?: string;
  city?: string;
  contact?: string;
  country?: string;
  email?: string;
  filter?: string;
  fromVat?: string;
  json?: boolean;
  language?: string;
  memo?: string;
  name?: string;
  peppolId?: string;
  phone?: string;
  profile?: string;
  vat?: string;
  vatLiable?: string;
  zip?: string;
}

/** Run an action with its positional arguments and options; errors go through handleError. */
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

/** BE 0123.456.789 → BE0123456789, the form the billing host stores. */
export function normalizeVat(vat: string): string {
  return vat.replace(/[\s.-]/g, '').toUpperCase();
}

function parseYesNo(value: string, flag: string): boolean {
  const v = value.trim().toLowerCase();
  if (['yes', 'true', '1'].includes(v)) return true;
  if (['no', 'false', '0'].includes(v)) return false;
  throw new CliError('INVALID_PARAMS', `${flag} must be yes or no, not "${value}"`);
}

/** The field options shared by create and update. */
function addFieldOptions(command: Command): Command {
  return command
    .option('--name <name>', 'Company or person name')
    .option('--name2 <text>', 'Second name line')
    .option('--contact <name>', 'Contact person')
    .option('--address <text>', 'Street and number')
    .option('--address2 <text>', 'Second address line')
    .option('--zip <code>', 'Postal code')
    .option('--city <name>', 'Locality')
    .option('--country <code>', 'Two-letter country code, such as BE')
    .option('--vat <number>', 'VAT number, such as BE0123456789')
    .option('--vat-liable <yes|no>', 'Whether the customer is liable for VAT')
    .option('--email <address>', 'Main email address, where documents are sent')
    .option('--cc <addresses>', 'Other email addresses, comma-separated')
    .option('--phone <number>', 'Phone number')
    .option('--language <code>', `Document language: ${LANGUAGES.join(', ')}`)
    .option('--memo <text>', 'Internal note')
    .option('--peppol-id <id>', 'Peppol participant ID, such as 0208:0123456789');
}

/** Only the fields the user passed, so an update leaves the others alone. */
export function fieldsFromOptions(options: CommandOptions): Partial<CustomerFields> {
  const fields: Partial<CustomerFields> = {};
  const text: Array<[keyof CommandOptions, keyof CustomerFields]> = [
    ['name', 'Name'],
    ['name2', 'Name2'],
    ['contact', 'ContactName'],
    ['address', 'Address1'],
    ['address2', 'Address2'],
    ['zip', 'ZipCode'],
    ['city', 'Locality'],
    ['phone', 'PhoneNumber'],
    ['email', 'EmailAddress'],
    ['memo', 'Memo'],
  ];
  for (const [option, field] of text) {
    if (options[option] !== undefined) fields[field] = String(options[option]).trim();
  }
  if (options.name !== undefined && !fields.Name) {
    throw new CliError('INVALID_PARAMS', '--name cannot be empty');
  }
  if (options.country !== undefined) {
    const country = String(options.country).trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(country)) {
      throw new CliError('INVALID_PARAMS', `--country must be a two-letter code such as BE, not "${options.country}"`);
    }
    fields.CountryCode = country;
  }
  if (options.vat !== undefined) fields.VatNumber = normalizeVat(String(options.vat));
  if (options.vatLiable !== undefined) fields.IsVatLiable = parseYesNo(options.vatLiable, '--vat-liable');
  if (options.cc !== undefined) {
    fields.AdditionalEmails = String(options.cc)
      .split(/[,;]/)
      .map((e) => e.trim())
      .filter(Boolean)
      .join(';');
  }
  if (options.language !== undefined) {
    const language = String(options.language).trim().toLowerCase();
    if (!LANGUAGES.includes(language)) {
      throw new CliError('INVALID_PARAMS', `--language must be one of ${LANGUAGES.join(', ')}, not "${options.language}"`);
    }
    fields.LanguageCode = language;
  }
  if (options.peppolId !== undefined) {
    const id = String(options.peppolId).trim();
    fields.PeppolIdentifier = id || null;
    fields.IsPeppolRecipient = !!id;
  }
  return fields;
}

/** The writable fields of an existing customer, so an update sends the full record. */
function writableFields(customer: BillingCustomer): CustomerFields {
  const keys: Array<keyof CustomerFields> = [
    'Name', 'Name2', 'ContactName', 'Address1', 'Address2', 'ZipCode', 'Locality', 'CountryCode',
    'VatNumber', 'IsVatLiable', 'IsReducedVat', 'EmailAddress', 'AdditionalEmails', 'PhoneNumber',
    'LanguageCode', 'Memo', 'IsPeppolRecipient', 'PeppolIdentifier', 'SearchKey', 'FiduciaryId',
    'DueDateFormat', 'EstimateDueDateFormat', 'DefaultInvoiceText', 'DefaultCreditNoteText',
    'DefaultEstimateText', 'DefaultEmailContent', 'ExternalReferences',
  ];
  const fields = { Name: customer.Name ?? '' } as CustomerFields;
  for (const key of keys) if (key in customer) fields[key] = customer[key];
  // The update endpoint takes the fiduciary ID under both names, as the app sends it.
  fields.IdAccountantDb = customer.FiduciaryId;
  return fields;
}

export function registerCustomerCommands(falco: Command): void {
  const customers = falco.command('customers').description('Customers you bill');

  addExamples(
    leaf(customers, 'list', 'List customers')
      .option('--filter <text>', 'Only customers whose name, VAT number or address contains this')
      .action(
        run(async (_args, options) => {
          const { client } = await getFalcoClient(options.profile);
          const list = await client.listAllCustomers(options.filter);
          if (options.json) return writeJson(list);
          printCustomers(list);
        }),
      ),
    `Examples:

  agentio falco customers list
  agentio falco customers list --filter acme --json`,
  );

  addExamples(
    leaf(customers, 'search', 'Find customers by name or VAT number')
      .option('--name <text>', 'Part of the name')
      .option('--vat <number>', 'VAT number')
      .action(
        run(async (_args, options) => {
          if (!options.name && !options.vat) {
            throw new CliError('INVALID_PARAMS', 'Give --name, --vat, or both');
          }
          const { client } = await getFalcoClient(options.profile);
          const list = await client.searchCustomers({
            name: options.name,
            vat: options.vat ? normalizeVat(options.vat) : undefined,
          });
          if (options.json) return writeJson(list);
          printCustomers(list);
        }),
      ),
    `Examples:

  agentio falco customers search --name acme
  agentio falco customers search --vat BE0123456789`,
  );

  addExamples(
    leaf(customers, 'get', 'Show one customer')
      .argument('<id>', 'Customer ID')
      .action(
        run(async ([id], options) => {
          const { client } = await getFalcoClient(options.profile);
          const customer = await client.getCustomer(id);
          if (options.json) return writeJson(customer);
          printCustomer(customer);
        }),
      ),
    `Examples:

  agentio falco customers get 3f0c9a1e-...`,
  );

  addExamples(
    leaf(customers, 'check-vat', 'Look up the company registered for a VAT number')
      .argument('<vat>', 'VAT number, such as BE0123456789')
      .action(
        run(async ([vat], options) => {
          const { client } = await getFalcoClient(options.profile);
          const found = await client.checkVatNumber(normalizeVat(vat));
          if (!found?.Name) throw new CliError('NOT_FOUND', `No company found for VAT number ${vat}`);
          if (options.json) return writeJson(found);
          printFields([
            ['Name', found.Name],
            ['Address', found.Address1],
            ['Address 2', found.Address2],
            ['Zip', found.ZipCode],
            ['City', found.Locality],
            ['Country', found.CountryCode],
            ['VAT', found.VatNumber],
          ]);
        }),
      ),
    `Examples:

  agentio falco customers check-vat BE0403170701`,
  );

  addExamples(
    addFieldOptions(leaf(customers, 'create', 'Create a customer'))
      .option('--from-vat <vat>', 'Fill name and address from the company registered for this VAT number')
      .action(
        run(async (_args, options) => {
          const given = fieldsFromOptions(options);
          const { client, profile } = await getFalcoClient(options.profile);
          await enforceWriteAccess('falco', profile, 'create a customer');

          let prefill: Partial<CustomerFields> = {};
          if (options.fromVat) {
            const vat = normalizeVat(options.fromVat);
            const found = await client.checkVatNumber(vat);
            if (!found?.Name) throw new CliError('NOT_FOUND', `No company found for VAT number ${options.fromVat}`);
            prefill = {
              Name: found.Name,
              Address1: found.Address1,
              Address2: found.Address2,
              ZipCode: found.ZipCode,
              Locality: found.Locality,
              CountryCode: found.CountryCode,
              VatNumber: found.VatNumber ?? vat,
            };
          }

          const fields = { ...prefill, ...given } as CustomerFields;
          if (!fields.Name) throw new CliError('INVALID_PARAMS', 'Give --name, or --from-vat to fill it');
          fields.CountryCode ??= 'BE';
          // The server refuses a customer without a language; the app falls back the same way.
          fields.LanguageCode ??= (await client.getBillingOrganization()).defaultLanguageCode ?? 'fr';
          fields.IsVatLiable ??= !!fields.VatNumber;
          fields.IsReducedVat ??= false;
          fields.IsPeppolRecipient ??= false;

          const customer = await client.createCustomer(fields);
          if (options.json) return writeJson(customer);
          console.error(`Created customer ${customer.Name}`);
          printCustomer(customer);
        }),
      ),
    `Examples:

  # from the VAT register
  agentio falco customers create --from-vat BE0403170701 --email billing@example.be

  # by hand
  agentio falco customers create --name "Acme SRL" --address "Rue Haute 1" --zip 1000 --city Bruxelles \\
    --vat BE0123456789 --email billing@acme.be --language fr`,
  );

  addExamples(
    addFieldOptions(leaf(customers, 'update', 'Change some fields of a customer'))
      .argument('<id>', 'Customer ID')
      .action(
        run(async ([id], options) => {
          const changes = fieldsFromOptions(options);
          if (Object.keys(changes).length === 0) throw new CliError('INVALID_PARAMS', 'Give at least one field to change');
          const { client, profile } = await getFalcoClient(options.profile);
          await enforceWriteAccess('falco', profile, 'update a customer');

          const current = await client.getCustomer(id);
          await client.updateCustomer(id, { ...writableFields(current), ...changes });
          const updated = await client.getCustomer(id);
          if (options.json) return writeJson(updated);
          console.error(`Updated customer ${updated.Name}`);
          printCustomer(updated);
        }),
      ),
    `Examples:

  agentio falco customers update 3f0c9a1e-... --email invoices@acme.be
  agentio falco customers update 3f0c9a1e-... --peppol-id 0208:0123456789`,
  );
}
