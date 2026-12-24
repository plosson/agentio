import { required } from '../../utils/required';
import type { Command } from 'commander';
import { createClientGetter } from '../../utils/client-factory';
import { CliError, handleError } from '../../utils/errors';
import { addExamples } from '../../utils/command-tree';
import { addJsonOption } from '../../utils/output';
import { createProfileCommands } from '../../utils/profile-commands';
import { enforceWriteAccess } from '../../utils/read-only';
import { confirm, readStdinRaw } from '../../utils/stdin';
import { addProfileWithSetup } from '../profile-host';
import type { InputSpec, SetupContext, SetupResult } from '../../plugin-sdk';
import { answerOrAsk, checkAnswer } from '../setup-inputs';
import type { ProfileAddOptions } from '../types';
import { ElasticClient, ENDPOINT_LABELS, isReadMethod, parseJsonBody, parseMethod, parsePath, type EndpointName } from './client';
import { printResult } from './output';
import type { ElasticCredentials, ElasticEndpoint } from './types';

const SERVICE = 'elastic';
/** The public Elastic Cloud API. */
export const DEFAULT_CLOUD_URL = 'https://api.elastic-cloud.com';
const MAX_SIZE = 10_000;

export const ES_URL_INPUT: InputSpec = { label: 'Elasticsearch URL', kind: 'url', required: false, help: 'For example https://my-cluster.es.example.com; leave empty to skip' };
export const ES_KEY_INPUT: InputSpec = { label: 'Elasticsearch API key', kind: 'secret', help: 'An API key, as Kibana shows it (the encoded form)' };
export const KIBANA_URL_INPUT: InputSpec = { label: 'Kibana URL', kind: 'url', required: false, help: 'For example https://my-cluster.kb.example.com; leave empty to skip' };
export const KIBANA_KEY_INPUT: InputSpec = { label: 'Kibana API key', kind: 'secret' };
export const CLOUD_KEY_INPUT: InputSpec = { label: 'Elastic Cloud API key', kind: 'secret', required: false, help: 'For `agentio elastic cloud` requests; leave empty to skip' };
const CLOUD_URL_INPUT: InputSpec = { label: 'Elastic Cloud API URL', kind: 'url' };

const getElasticClient = createClientGetter<ElasticCredentials, ElasticClient>({
  service: SERVICE,
  createClient: (credentials) => new ElasticClient(credentials),
});

async function getWritableClient(profileName: string | undefined, operation: string): Promise<ElasticClient> {
  const { client, profile } = await getElasticClient(profileName);
  await enforceWriteAccess(SERVICE, profile, operation);
  return client;
}

export interface ElasticProfileAddOptions extends ProfileAddOptions {
  esUrl?: string;
  esApiKey?: string;
  kibanaUrl?: string;
  kibanaApiKey?: string;
  cloudUrl?: string;
  cloudApiKey?: string;
}

/** Asked first in a terminal, so only the questions for what is chosen follow. */
export const CONNECTION_INPUT: InputSpec = {
  label: 'What do you want to connect?', kind: 'choice', default: 'elasticsearch',
  choices: [
    { value: 'elasticsearch', label: 'Elasticsearch: search and documents, on Elastic Cloud or your own server' },
    { value: 'cloud', label: 'Elastic Cloud API: your deployments and projects' },
    { value: 'kibana', label: 'Kibana: its API' },
    { value: 'several', label: 'Several of these, in one profile' },
  ],
};

/** How an endpoint's questions are asked: not at all, with an empty answer skipping it, or required. */
type Ask = 'skip' | 'optional' | 'required';

/** The question as asked for `ask`: a required one says nothing about skipping. */
function asked(spec: InputSpec, ask: Ask, requiredHelp: string): InputSpec {
  return ask === 'required' ? { ...spec, required: true, help: requiredHelp } : spec;
}

/**
 * One endpoint, from its flags or its questions. A key is still asked for when only its URL is given,
 * so it can stay out of shell history.
 */
async function endpoint(
  context: SetupContext,
  specs: { url: InputSpec; key: InputSpec },
  given: { url?: string; key?: string },
  ask: Ask,
): Promise<ElasticEndpoint | undefined> {
  const url = given.url !== undefined || ask !== 'skip' ? await answerOrAsk(context, specs.url, given.url) : '';
  if (!url) {
    if (given.key !== undefined) throw new CliError('INVALID_PARAMS', `${specs.key.label} given without ${specs.url.label}`, `Add the ${specs.url.label}`);
    return undefined;
  }
  return { url, apiKey: await answerOrAsk(context, specs.key, given.key) };
}

export async function elasticProfileAdd(options: ElasticProfileAddOptions, context: SetupContext): Promise<SetupResult<ElasticCredentials>> {
  const flagsGiven = [options.esUrl, options.esApiKey, options.kibanaUrl, options.kibanaApiKey, options.cloudUrl, options.cloudApiKey]
    .some((value) => value !== undefined);
  // Once any connection flag is given nothing else is asked, so a script is never stopped by a question.
  const choice = flagsGiven ? undefined : await context.ask(CONNECTION_INPUT);
  const askFor = (name: EndpointName): Ask => (choice === 'several' ? 'optional' : choice === name ? 'required' : 'skip');

  const esAsk = askFor('elasticsearch');
  const elasticsearch = await endpoint(context,
    { url: asked(ES_URL_INPUT, esAsk, 'For example https://my-cluster.es.eu-west-1.aws.elastic.cloud'), key: ES_KEY_INPUT },
    { url: options.esUrl, key: options.esApiKey }, esAsk);
  const kibanaAsk = askFor('kibana');
  const kibana = await endpoint(context,
    { url: asked(KIBANA_URL_INPUT, kibanaAsk, 'For example https://my-cluster.kb.eu-west-1.aws.elastic.cloud'), key: KIBANA_KEY_INPUT },
    { url: options.kibanaUrl, key: options.kibanaApiKey }, kibanaAsk);

  const cloudAsk = askFor('cloud');
  const cloudKey = options.cloudApiKey !== undefined || cloudAsk !== 'skip'
    ? await answerOrAsk(context, asked(CLOUD_KEY_INPUT, cloudAsk, 'Create one in Elastic Cloud: Organization, then API keys'), options.cloudApiKey)
    : '';
  if (!cloudKey && options.cloudUrl !== undefined) {
    throw new CliError('INVALID_PARAMS', 'Elastic Cloud API URL given without an Elastic Cloud API key', 'Add --cloud-api-key');
  }
  const cloud = cloudKey ? { url: checkAnswer(CLOUD_URL_INPUT, options.cloudUrl ?? DEFAULT_CLOUD_URL), apiKey: cloudKey } : undefined;

  if (!elasticsearch && !kibana && !cloud) {
    throw new CliError('INVALID_PARAMS', 'No connection given', 'Give an Elasticsearch URL, a Kibana URL or an Elastic Cloud API key');
  }
  const credentials: ElasticCredentials = { ...(elasticsearch && { elasticsearch }), ...(kibana && { kibana }), ...(cloud && { cloud }) };

  // Nothing is saved unless every connection answers and accepts its key.
  const client = new ElasticClient(credentials);
  const names = Object.keys(credentials) as EndpointName[];
  for (const name of names) {
    await client.check(name);
    context.log(`${ENDPOINT_LABELS[name]} answers at ${required(credentials[name]).url}`);
  }
  return {
    credentials,
    suggestedProfileName: 'default',
    info: `Elastic profile saved: ${names.map((name) => ENDPOINT_LABELS[name]).join(', ')}`,
  };
}

/** A leaf command with the options every elastic command takes. */
function leaf(parent: Command, name: string, description: string): Command {
  return addJsonOption(
    parent
      .command(name)
      .description(description)
      .option('--profile <name>', 'Profile name (optional if only one profile exists)'),
    'Print the answer as one line of JSON',
  );
}

interface CommandOptions {
  body?: string;
  cloudApiKey?: string;
  cloudUrl?: string;
  esApiKey?: string;
  esUrl?: string;
  fields?: string;
  force?: boolean;
  json?: boolean;
  kibanaApiKey?: string;
  kibanaUrl?: string;
  profile?: string;
  query?: string;
  readOnly?: boolean;
  size?: string;
  sort?: string[];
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

/** `--body <text>` as given, or stdin when it is `-`. */
async function readBody(body: string | undefined): Promise<string | undefined> {
  if (body !== '-') return body;
  const piped = await readStdinRaw();
  if (!piped?.trim()) throw new CliError('INVALID_PARAMS', '--body - reads stdin, and nothing was piped');
  return piped;
}

function parseSize(input: string): number {
  const n = Number(input);
  if (!/^\d+$/.test(input.trim()) || n > MAX_SIZE) {
    throw new CliError('INVALID_PARAMS', `--size must be a whole number from 0 to ${MAX_SIZE}, not "${input}"`);
  }
  return n;
}

/** `field` or `field:asc|desc`, as Elasticsearch's sort clause. */
function parseSort(input: string): Record<string, { order: 'asc' | 'desc' }> {
  const match = /^([^:]+?)(?::(asc|desc))?$/i.exec(input.trim());
  if (!match) throw new CliError('INVALID_PARAMS', `--sort must be field or field:asc or field:desc, not "${input}"`);
  return { [match[1]]: { order: (match[2]?.toLowerCase() ?? 'asc') as 'asc' | 'desc' } };
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

/** The search body: `--body` (or stdin) first, then the options, which win over the keys they set. */
export async function searchBody(options: { body?: string; query?: string; size?: string; sort?: string[]; fields?: string }): Promise<Record<string, unknown>> {
  const text = await readBody(options.body);
  const body = text === undefined ? {} : parseJsonBody(text, '--body');
  if (options.query !== undefined) {
    if (!options.query.trim()) throw new CliError('INVALID_PARAMS', '--query cannot be empty');
    body.query = { query_string: { query: options.query } };
  }
  if (options.size !== undefined) body.size = parseSize(options.size);
  if (options.sort?.length) body.sort = options.sort.map(parseSort);
  if (options.fields !== undefined) {
    const fields = options.fields.split(',').map((f) => f.trim()).filter(Boolean);
    if (!fields.length) throw new CliError('INVALID_PARAMS', '--fields needs at least one field name');
    body._source = fields;
  }
  return body;
}

function registerRawCommand(elastic: Command, name: string, endpoint: EndpointName, example: string): void {
  addExamples(
    leaf(elastic, name, `Send any request to ${ENDPOINT_LABELS[endpoint]} and print its answer`)
      .argument('<method>', 'GET, HEAD, POST, PUT, PATCH or DELETE')
      .argument('<path>', 'The API path, with its query string')
      .option('--body <json>', 'Request body; - reads it from stdin (NDJSON for _bulk and _msearch)')
      .action(run(async ([methodArg, pathArg], options) => {
        const method = parseMethod(methodArg);
        const path = parsePath(pathArg);
        const body = await readBody(options.body);
        const client = isReadMethod(method)
          ? (await getElasticClient(options.profile)).client
          : await getWritableClient(options.profile, `send a ${method} request`);
        printResult(await client.request(endpoint, method, path, { body }), options.json);
      })),
    example,
  );
}

export function registerElasticCommands(program: Command): void {
  const elastic = program
    .command('elastic')
    .description('Search and manage Elasticsearch, and call the Kibana and Elastic Cloud APIs, with API keys from the vault');

  addExamples(
    leaf(elastic, 'search', 'Search an index or index pattern; prints Elasticsearch\'s answer')
      .argument('<index>', 'Index, alias or pattern, such as logs-*')
      .option('--query <text>', 'A query string, such as \'status:error AND service:api\'')
      .option('--size <n>', `Most hits to return, 0 to ${MAX_SIZE}`)
      .option('--sort <field[:order]>', 'Sort by a field, asc or desc; repeat for several', collect)
      .option('--fields <list>', 'Only these source fields, comma-separated')
      .option('--body <json>', 'A full search body (query DSL); - reads it from stdin. The options above override its keys')
      .action(run(async ([index], options) => {
        const body = await searchBody(options);
        const { client } = await getElasticClient(options.profile);
        printResult(await client.search(index, body), options.json);
      })),
    `Examples:

  agentio elastic search logs-* --query 'level:error' --size 5 --sort @timestamp:desc
  agentio elastic search products --fields name,price --query 'name:shoe*'
  echo '{"query":{"term":{"user.id":"kimchy"}}}' | agentio elastic search my-index --body -`,
  );

  addExamples(
    leaf(elastic, 'esql', 'Run an ES|QL query; prints its columns and rows')
      .argument('<query>', 'The ES|QL query; - reads it from stdin')
      .action(run(async ([query], options) => {
        const text = query === '-' ? await readBody('-') : query;
        if (!text?.trim()) throw new CliError('INVALID_PARAMS', 'The ES|QL query cannot be empty');
        const { client } = await getElasticClient(options.profile);
        printResult(await client.esql(text), options.json);
      })),
    `Examples:

  agentio elastic esql 'FROM logs-* | WHERE level == "error" | STATS n = COUNT(*) BY service | SORT n DESC | LIMIT 10'`,
  );

  addExamples(
    leaf(elastic, 'info', 'Show the cluster\'s name and version').action(run(async (_args, options) => {
      const { client } = await getElasticClient(options.profile);
      printResult(await client.info(), options.json);
    })),
    `Examples:

  agentio elastic info --profile prod`,
  );

  addExamples(
    leaf(elastic, 'health', 'Show the cluster\'s health: status, nodes and shards').action(run(async (_args, options) => {
      const { client } = await getElasticClient(options.profile);
      printResult(await client.health(), options.json);
    })),
    `Examples:

  agentio elastic health`,
  );

  addExamples(
    leaf(elastic, 'indices', 'List indices with their health, document count and size')
      .argument('[pattern]', 'Only indices matching this pattern, such as logs-*')
      .action(run(async ([pattern], options) => {
        const { client } = await getElasticClient(options.profile);
        printResult(await client.indices(pattern), options.json);
      })),
    `Examples:

  agentio elastic indices
  agentio elastic indices 'logs-*'`,
  );

  addExamples(
    leaf(elastic, 'mapping', 'Show an index\'s fields and their types')
      .argument('<index>', 'Index, alias or pattern')
      .action(run(async ([index], options) => {
        const { client } = await getElasticClient(options.profile);
        printResult(await client.mapping(index), options.json);
      })),
    `Examples:

  agentio elastic mapping products`,
  );

  addExamples(
    leaf(elastic, 'get', 'Get one document by id')
      .argument('<index>', 'Index or alias')
      .argument('<id>', 'Document id')
      .action(run(async ([index, id], options) => {
        const { client } = await getElasticClient(options.profile);
        printResult(await client.get(index, id), options.json);
      })),
    `Examples:

  agentio elastic get products 42`,
  );

  addExamples(
    leaf(elastic, 'index', 'Add a document, or replace the one with this id')
      .argument('<index>', 'Index or alias')
      .argument('[id]', 'Document id; Elasticsearch picks one when absent')
      .option('--body <json>', 'The document, a JSON object; - or no --body reads it from stdin')
      .action(run(async ([index, id], options) => {
        const text = await readBody(options.body ?? '-');
        const document = parseJsonBody(required(text), options.body === undefined || options.body === '-' ? 'stdin' : '--body');
        const client = await getWritableClient(options.profile, 'index a document');
        printResult(await client.index(index, id, document), options.json);
      })),
    `Examples:

  agentio elastic index products 42 --body '{"name":"Shoe","price":59}'
  cat doc.json | agentio elastic index products`,
  );

  addExamples(
    leaf(elastic, 'delete', 'Delete one document by id')
      .argument('<index>', 'Index or alias')
      .argument('<id>', 'Document id')
      .option('--force', 'Skip the confirmation prompt')
      .action(run(async ([index, id], options) => {
        const client = await getWritableClient(options.profile, 'delete a document');
        if (!options.force && !(await confirm(`Delete document "${id}" from "${index}"?`))) {
          console.error('Cancelled');
          return;
        }
        printResult(await client.delete(index, id), options.json);
      })),
    `Examples:

  agentio elastic delete products 42 --force`,
  );

  registerRawCommand(elastic, 'es', 'elasticsearch', `Examples:

  agentio elastic es GET '/_cat/shards?format=json'
  agentio elastic es PUT /my-index --body '{"mappings":{"properties":{"name":{"type":"text"}}}}'
  cat actions.ndjson | agentio elastic es POST /_bulk --body -

A GET or HEAD request is a read; any other method changes something, so a
read-only profile refuses it. Use \`agentio elastic search\` to search from one.`);

  registerRawCommand(elastic, 'kb', 'kibana', `Examples:

  agentio elastic kb GET /api/status
  agentio elastic kb GET '/api/saved_objects/_find?type=dashboard'`);

  registerRawCommand(elastic, 'cloud', 'cloud', `Examples:

  agentio elastic cloud GET /api/v1/deployments
  agentio elastic cloud GET /api/v1/serverless/projects/elasticsearch`);

  const profile = createProfileCommands<ElasticCredentials>(elastic, { service: SERVICE, displayName: 'Elastic' });

  addExamples(
    profile
      .command('add')
      .description('Add Elasticsearch, Kibana and Elastic Cloud connections, each a URL and an API key; each is checked before saving')
      .option('--es-url <url>', 'Elasticsearch URL')
      .option('--es-api-key <key>', 'Elasticsearch API key (asked for when only the URL is given)')
      .option('--kibana-url <url>', 'Kibana URL')
      .option('--kibana-api-key <key>', 'Kibana API key (asked for when only the URL is given)')
      .option('--cloud-api-key <key>', 'Elastic Cloud API key')
      .option('--cloud-url <url>', `Elastic Cloud API URL (default: ${DEFAULT_CLOUD_URL})`)
      .option('--profile <name>', 'Profile name (default: default)')
      .option('--read-only', 'Create as read-only profile (blocks write operations)')
      .action(async (options: ElasticProfileAddOptions) => {
        try {
          await addProfileWithSetup(SERVICE, (o, context) => elasticProfileAdd(o as ElasticProfileAddOptions, context), options);
        } catch (error) {
          handleError(error);
        }
      }),
    `Examples:

  # asks for each connection; leave a URL empty to skip it
  agentio elastic profile add

  agentio elastic profile add --profile prod --es-url https://prod.es.example.com --kibana-url https://prod.kb.example.com
  agentio elastic profile add --profile cloud --cloud-api-key <key>`,
  );
}
