import { writeFile } from 'fs/promises';
import { join } from 'path';
import type { ServiceClient, ValidationResult } from '../../types/service';
import { CliError } from '../../utils/errors';
import { ELASTIC_CLI, findCli, runAttached, withTempDir } from '../../utils/external-cli';
import type { ElasticCredentials, ElasticEndpoint } from './types';

/** The context agentio writes; `--use-context` cannot leave it. */
const CONTEXT = 'agentio';
const ENDPOINTS = ['elasticsearch', 'kibana', 'cloud'] as const;
type EndpointName = (typeof ENDPOINTS)[number];

/** Where each API key reaches `elastic`: the config file only names the variable, so no key is written to disk. */
export const KEY_VARIABLES: Record<EndpointName, string> = {
  elasticsearch: 'AGENTIO_ELASTIC_ES_API_KEY',
  kibana: 'AGENTIO_ELASTIC_KIBANA_API_KEY',
  cloud: 'AGENTIO_ELASTIC_CLOUD_API_KEY',
};

/**
 * Options that would make `elastic` use another configuration than the profile's, or print its keys.
 * `elastic config` is refused too: it would edit a file that is deleted when the command ends.
 */
const REFUSED_OPTIONS = ['--config-file', '--use-context', '--show-credentials'];

export const ELASTIC_PROFILE_HINT = 'Connections come from the agentio profile: agentio elastic profile add, or agentio elastic profile list';

/** Refuse arguments that would bypass the profile. Throws before anything runs. */
export function checkElasticArgs(args: readonly string[]): void {
  if (args[0] === 'config') {
    throw new CliError('INVALID_PARAMS', '`elastic config` is not available through agentio', ELASTIC_PROFILE_HINT);
  }
  for (const arg of args) {
    const refused = REFUSED_OPTIONS.find((option) => arg === option || arg.startsWith(`${option}=`));
    if (refused) throw new CliError('INVALID_PARAMS', `${refused} is not available through agentio`, ELASTIC_PROFILE_HINT);
  }
}

function present(credentials: ElasticCredentials): [EndpointName, ElasticEndpoint][] {
  return ENDPOINTS.flatMap((name) => (credentials[name] ? [[name, credentials[name]] as [EndpointName, ElasticEndpoint]] : []));
}

/** The elastic CLI configuration for the profile: one context, keys by variable name. JSON, which YAML reads as is. */
export function elasticConfig(credentials: ElasticCredentials): Record<string, unknown> {
  const context: Record<string, unknown> = { allow_context_override: false };
  for (const [name, endpoint] of present(credentials)) {
    context[name] = { url: endpoint.url, auth: { api_key: `$(env:${KEY_VARIABLES[name]})` } };
  }
  return { current_context: CONTEXT, contexts: { [CONTEXT]: context } };
}

/** The environment `elastic` runs with, besides the inherited one: the config file and the keys it names. */
export function elasticEnvironment(credentials: ElasticCredentials, configFile: string): Map<string, string> {
  const env = new Map([['ELASTIC_CLI_CONFIG_FILE', configFile]]);
  for (const [name, endpoint] of present(credentials)) env.set(KEY_VARIABLES[name], endpoint.apiKey);
  return env;
}

export class ElasticClient implements ServiceClient {
  constructor(private readonly credentials: ElasticCredentials) {}

  /** Never runs elastic (the hub may not have it), so this checks only the shape. */
  async validate(): Promise<ValidationResult> {
    const endpoints = present(this.credentials);
    if (endpoints.length === 0) return { valid: false, error: 'The profile has no Elasticsearch, Kibana or Elastic Cloud connection' };
    const missing = endpoints.find(([, endpoint]) => !endpoint.url || !endpoint.apiKey);
    if (missing) return { valid: false, error: `The ${missing[0]} connection has no URL or no API key` };
    return { valid: true, info: endpoints.map(([name]) => name).join(', ') };
  }

  /** Run `elastic <args>` attached to this terminal, against the profile's connections. Returns the exit code. */
  async run(args: string[]): Promise<number> {
    checkElasticArgs(args);
    const binary = findCli(ELASTIC_CLI);
    return withTempDir('agentio-elastic-', async (dir) => {
      const configFile = join(dir, 'elasticrc.yml');
      await writeFile(configFile, JSON.stringify(elasticConfig(this.credentials), null, 2), { mode: 0o600 });
      return runAttached([binary, ...args], elasticEnvironment(this.credentials, configFile));
    });
  }
}
