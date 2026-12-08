import { Command } from 'commander';
import { createClientGetter } from '../../utils/client-factory';
import { CliError, handleError } from '../../utils/errors';
import { addExamples } from '../../utils/command-tree';
import { createProfileCommands } from '../../utils/profile-commands';
import { enforceWriteAccess } from '../../utils/read-only';
import { addProfileWithSetup } from '../profile-host';
import type { InputSpec, SetupContext, SetupResult } from '../../plugin-sdk';
import { answerOrAsk, checkAnswer } from '../setup-inputs';
import type { ProfileAddOptions } from '../types';
import { ElasticClient } from './client';
import type { ElasticCredentials, ElasticEndpoint } from './types';

const SERVICE = 'elastic';
/** The public Elastic Cloud API, as the elastic CLI's documentation names it. */
export const DEFAULT_CLOUD_URL = 'https://api.elastic-cloud.com';

export const ES_URL_INPUT: InputSpec = { label: 'Elasticsearch URL', kind: 'url', required: false, help: 'For example https://my-cluster.es.example.com; leave empty to skip' };
export const ES_KEY_INPUT: InputSpec = { label: 'Elasticsearch API key', kind: 'secret', help: 'An API key, as Kibana shows it (the encoded form)' };
export const KIBANA_URL_INPUT: InputSpec = { label: 'Kibana URL', kind: 'url', required: false, help: 'For example https://my-cluster.kb.example.com; leave empty to skip' };
export const KIBANA_KEY_INPUT: InputSpec = { label: 'Kibana API key', kind: 'secret' };
export const CLOUD_KEY_INPUT: InputSpec = { label: 'Elastic Cloud API key', kind: 'secret', required: false, help: 'For `elastic cloud` commands; leave empty to skip' };
const CLOUD_URL_INPUT: InputSpec = { label: 'Elastic Cloud API URL', kind: 'url' };

const getElasticClient = createClientGetter<ElasticCredentials, ElasticClient>({
  service: SERVICE,
  createClient: (credentials) => new ElasticClient(credentials),
});

export interface ElasticProfileAddOptions extends ProfileAddOptions {
  esUrl?: string;
  esApiKey?: string;
  kibanaUrl?: string;
  kibanaApiKey?: string;
  cloudUrl?: string;
  cloudApiKey?: string;
}

/**
 * One endpoint, from its flags or its questions. Once any connection flag is given, the questions of
 * the endpoints left out are skipped, so a script is never stopped by one; a key is still asked for
 * when only its URL is given, so it can stay out of shell history.
 */
async function endpoint(
  context: SetupContext,
  specs: { url: InputSpec; key: InputSpec },
  given: { url?: string; key?: string },
  flagsGiven: boolean,
): Promise<ElasticEndpoint | undefined> {
  const url = given.url !== undefined || !flagsGiven ? await answerOrAsk(context, specs.url, given.url) : '';
  if (!url) {
    if (given.key !== undefined) throw new CliError('INVALID_PARAMS', `${specs.key.label} given without ${specs.url.label}`, `Add the ${specs.url.label}`);
    return undefined;
  }
  return { url, apiKey: await answerOrAsk(context, specs.key, given.key) };
}

export async function elasticProfileAdd(options: ElasticProfileAddOptions, context: SetupContext): Promise<SetupResult<ElasticCredentials>> {
  const flagsGiven = [options.esUrl, options.esApiKey, options.kibanaUrl, options.kibanaApiKey, options.cloudUrl, options.cloudApiKey]
    .some((value) => value !== undefined);
  const elasticsearch = await endpoint(context, { url: ES_URL_INPUT, key: ES_KEY_INPUT }, { url: options.esUrl, key: options.esApiKey }, flagsGiven);
  const kibana = await endpoint(context, { url: KIBANA_URL_INPUT, key: KIBANA_KEY_INPUT }, { url: options.kibanaUrl, key: options.kibanaApiKey }, flagsGiven);

  const cloudKey = options.cloudApiKey !== undefined || !flagsGiven ? await answerOrAsk(context, CLOUD_KEY_INPUT, options.cloudApiKey) : '';
  if (!cloudKey && options.cloudUrl !== undefined) {
    throw new CliError('INVALID_PARAMS', 'Elastic Cloud API URL given without an Elastic Cloud API key', 'Add --cloud-api-key');
  }
  const cloud = cloudKey ? { url: checkAnswer(CLOUD_URL_INPUT, options.cloudUrl ?? DEFAULT_CLOUD_URL), apiKey: cloudKey } : undefined;

  if (!elasticsearch && !kibana && !cloud) {
    throw new CliError('INVALID_PARAMS', 'No connection given', 'Give an Elasticsearch URL, a Kibana URL or an Elastic Cloud API key');
  }
  const credentials: ElasticCredentials = { ...(elasticsearch && { elasticsearch }), ...(kibana && { kibana }), ...(cloud && { cloud }) };
  return {
    credentials,
    suggestedProfileName: 'default',
    info: `Elastic profile saved (${Object.keys(credentials).join(', ')}); commands run through the elastic CLI`,
  };
}

/**
 * agentio's `--profile <name>` (or `--profile=<name>`), anywhere in elastic's arguments; elastic has no
 * option of that name. Read here rather than declared, because Commander would give a declared one to
 * this command before `profile add --profile` could see it.
 */
export function takeProfileOption(args: readonly string[]): { profile?: string; rest: string[] } {
  let profile: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    let value: string | undefined;
    if (arg === '--profile') {
      value = args[++i];
      if (value === undefined || value.startsWith('-')) throw new CliError('INVALID_PARAMS', '--profile needs a profile name', 'Usage: agentio elastic --profile <name> <command> [options]');
    } else if (arg.startsWith('--profile=')) {
      value = arg.slice('--profile='.length);
      if (!value) throw new CliError('INVALID_PARAMS', '--profile needs a profile name', 'Usage: agentio elastic --profile <name> <command> [options]');
    } else {
      rest.push(arg);
      continue;
    }
    if (profile !== undefined && profile !== value) throw new CliError('INVALID_PARAMS', `--profile is given twice: ${profile} and ${value}`, 'Give --profile once');
    profile = value;
  }
  return { profile, rest };
}

export function registerElasticCommands(program: Command): void {
  const elastic = program
    .command('elastic')
    .description('Run the elastic CLI (Elasticsearch, Kibana, Elastic Cloud) with a connection from the vault')
    .argument('[args...]', 'The elastic command and its options, passed as given; --profile <name> picks the agentio profile')
    // Everything is elastic's but --profile: its options, and --help after a command.
    .allowUnknownOption()
    .allowExcessArguments()
    .action(async (given: string[]) => {
      try {
        const { profile: profileName, rest: args } = takeProfileOption(given);
        if (args.length === 0 || (args.length === 1 && (args[0] === '--help' || args[0] === '-h'))) elastic.help();
        const { client, profile } = await getElasticClient(profileName);
        // agentio cannot tell elastic's reads from its writes, so a read-only profile runs nothing.
        await enforceWriteAccess(SERVICE, profile, 'run elastic commands');
        process.exit(await client.run(args));
      } catch (error) {
        handleError(error);
      }
    });

  addExamples(
    elastic,
    `Examples:

  # every argument but --profile goes to the elastic CLI (npm i -g @elastic/cli)
  agentio elastic status
  agentio elastic es search --index my-index --profile prod
  agentio elastic --profile cloud cloud hosted deployments list-deployments

  # elastic's own commands and options
  agentio elastic cli-schema
  agentio elastic es search --help`,
  );

  const profile = createProfileCommands<ElasticCredentials>(elastic, { service: SERVICE, displayName: 'Elastic' });

  addExamples(
    profile
      .command('add')
      .description('Add Elasticsearch, Kibana and Elastic Cloud connections, each a URL and an API key')
      .option('--es-url <url>', 'Elasticsearch URL')
      .option('--es-api-key <key>', 'Elasticsearch API key (asked for when only the URL is given)')
      .option('--kibana-url <url>', 'Kibana URL')
      .option('--kibana-api-key <key>', 'Kibana API key (asked for when only the URL is given)')
      .option('--cloud-api-key <key>', 'Elastic Cloud API key')
      .option('--cloud-url <url>', `Elastic Cloud API URL (default: ${DEFAULT_CLOUD_URL})`)
      .option('--profile <name>', 'Profile name (default: default)')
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

  // Set last: the profile commands made above keep their own --help; elastic's arguments take theirs.
  elastic.helpOption(false);
}
