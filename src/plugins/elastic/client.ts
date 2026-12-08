import type { ServiceClient, ValidationResult } from '../../types/service';
import { CliError, httpStatusToErrorCode } from '../../utils/errors';
import type { ElasticCredentials, ElasticEndpoint } from './types';

/**
 * Elasticsearch, Kibana and Elastic Cloud over HTTP, each with `Authorization: ApiKey <key>`.
 * Every answer is returned as Elastic gives it: parsed JSON, or the text when it is not JSON
 * (such as `_cat` APIs without `format=json`).
 */

const REQUEST_TIMEOUT_MS = 60_000;

export type EndpointName = 'elasticsearch' | 'kibana' | 'cloud';

export const ENDPOINT_LABELS: Record<EndpointName, string> = {
  elasticsearch: 'Elasticsearch',
  kibana: 'Kibana',
  cloud: 'Elastic Cloud',
};

const ADD_FLAGS: Record<EndpointName, string> = {
  elasticsearch: '--es-url <url>',
  kibana: '--kibana-url <url>',
  cloud: '--cloud-api-key <key>',
};

export const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type Method = (typeof METHODS)[number];

/** Methods that only read; any other changes something, so a read-only profile refuses it. */
export function isReadMethod(method: Method): boolean {
  return method === 'GET' || method === 'HEAD';
}

/** An HTTP method as given on the command line, in any case. */
export function parseMethod(input: string): Method {
  const method = input.trim().toUpperCase();
  if (!(METHODS as readonly string[]).includes(method)) {
    throw new CliError('INVALID_PARAMS', `Unknown HTTP method "${input}"`, `Use one of: ${METHODS.join(', ')}`);
  }
  return method as Method;
}

/** A raw request path: it starts with `/`, and it can never name another host. */
export function parsePath(input: string): string {
  const path = input.trim();
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new CliError('INVALID_PARAMS', `The path must start with a single /, not "${input}"`, 'For example: /_cat/indices?format=json');
  }
  return path;
}

/**
 * One index, index pattern or document id as a path segment. `.` and `..` are refused: a URL resolves
 * them, so `delete my-index ..` would reach `DELETE /` instead of a document.
 */
export function segment(value: string, what: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new CliError('INVALID_PARAMS', `The ${what} cannot be empty`);
  if (trimmed === '.' || trimmed === '..') throw new CliError('INVALID_PARAMS', `"${trimmed}" is not a valid ${what}`);
  return encodeURIComponent(trimmed);
}

/** The JSON body of a request, from `--body` or stdin: an object, checked before anything is sent. */
export function parseJsonBody(text: string, source: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new CliError('INVALID_PARAMS', `${source} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new CliError('INVALID_PARAMS', `${source} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

export interface ElasticRequest {
  /** A JSON value, sent as JSON; or text, sent as given (NDJSON for `_bulk` and `_msearch`). */
  body?: unknown;
}

export class ElasticClient implements ServiceClient {
  constructor(private readonly credentials: ElasticCredentials) {}

  /** The first connection the profile has, answering with its key. */
  async validate(): Promise<ValidationResult> {
    const name = (['elasticsearch', 'kibana', 'cloud'] as const).find((n) => this.credentials[n]);
    if (!name) return { valid: false, error: 'The profile has no Elasticsearch, Kibana or Elastic Cloud connection' };
    try {
      await this.check(name);
      return { valid: true, info: this.endpoint(name).url };
    } catch (error) {
      return { valid: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
  }

  /**
   * One cheap read that proves the URL answers and accepts the key. For Elasticsearch it is
   * `_security/_authenticate`, which every valid key may call: `GET /` needs the cluster `monitor`
   * privilege, which a key limited to some indices does not have.
   */
  async check(name: EndpointName): Promise<void> {
    const path = { elasticsearch: '/_security/_authenticate', kibana: '/api/status', cloud: '/api/v1/deployments' }[name];
    await this.request(name, 'GET', path);
  }

  has(name: EndpointName): boolean {
    return Boolean(this.credentials[name]);
  }

  private endpoint(name: EndpointName): ElasticEndpoint {
    const endpoint = this.credentials[name];
    if (!endpoint) {
      throw new CliError('CONFIG_ERROR', `The profile has no ${ENDPOINT_LABELS[name]} connection`,
        `Add one: agentio elastic profile add --profile <name> ${ADD_FLAGS[name]}`);
    }
    return endpoint;
  }

  async request(name: EndpointName, method: Method, path: string, options: ElasticRequest = {}): Promise<unknown> {
    const endpoint = this.endpoint(name);
    const base = new URL(endpoint.url);
    const url = new URL(`${endpoint.url.replace(/\/+$/, '')}${path}`);
    // A path can add to the base URL but never leave its server.
    if (url.origin !== base.origin) throw new CliError('INVALID_PARAMS', `The path "${path}" leaves ${base.origin}`);

    const headers: Record<string, string> = { Accept: 'application/json', Authorization: `ApiKey ${endpoint.apiKey}` };
    // Kibana refuses a change without it, as a guard against cross-site requests.
    if (name === 'kibana') headers['kbn-xsrf'] = 'true';
    let body: string | undefined;
    if (options.body !== undefined) {
      if (typeof options.body === 'string') {
        body = options.body;
        headers['Content-Type'] = /\/_(?:bulk|msearch)(?:[/?]|$)/.test(path) ? 'application/x-ndjson' : 'application/json';
      } else {
        body = JSON.stringify(options.body);
        headers['Content-Type'] = 'application/json';
      }
    }

    let response: Response;
    try {
      response = await fetch(url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new CliError('NETWORK_ERROR',
        timedOut ? `${ENDPOINT_LABELS[name]} at ${base.origin} did not answer within ${REQUEST_TIMEOUT_MS / 1000} seconds` : `Cannot reach ${ENDPOINT_LABELS[name]} at ${base.origin}`,
        'Check the profile URL and your network');
    }
    const text = await response.text().catch(() => '');
    let data: unknown = text;
    try {
      if (text) data = JSON.parse(text);
    } catch {
      // Not JSON: the text itself.
    }
    if (response.ok) return method === 'HEAD' ? { status: response.status } : data;
    throw this.errorFor(name, response.status, data, base.origin);
  }

  /** The CLI error for a failed answer, with Elastic's own reason when it gives one. Never holds the key. */
  private errorFor(name: EndpointName, status: number, data: unknown, origin: string): CliError {
    const reason = describeError(data);
    const label = ENDPOINT_LABELS[name];
    if (status >= 300 && status < 400) {
      return new CliError('API_ERROR', `${label} at ${origin} answered with a redirect (${status})`, 'Check the profile URL: it should be the address the API answers on');
    }
    if (status === 401) {
      return new CliError('AUTH_FAILED', `${label} refused the API key${reason ? `: ${reason}` : ''}`,
        'Create a new API key, then add the profile again: agentio elastic profile add --profile <name>');
    }
    const code = httpStatusToErrorCode(status);
    return new CliError(code, `${label} answered ${status}${reason ? `: ${reason}` : ''}`);
  }

  // Elasticsearch

  info(): Promise<unknown> {
    return this.request('elasticsearch', 'GET', '/');
  }

  health(): Promise<unknown> {
    return this.request('elasticsearch', 'GET', '/_cluster/health');
  }

  indices(pattern?: string): Promise<unknown> {
    const target = pattern === undefined ? '' : `/${segment(pattern, 'index pattern')}`;
    return this.request('elasticsearch', 'GET', `/_cat/indices${target}?format=json&s=index`);
  }

  mapping(index: string): Promise<unknown> {
    return this.request('elasticsearch', 'GET', `/${segment(index, 'index')}/_mapping`);
  }

  /** A search is a read, though it is sent with POST so it can carry its body. */
  search(index: string, body: Record<string, unknown>): Promise<unknown> {
    return this.request('elasticsearch', 'POST', `/${segment(index, 'index')}/_search`, { body });
  }

  esql(query: string): Promise<unknown> {
    return this.request('elasticsearch', 'POST', '/_query?format=json', { body: { query } });
  }

  get(index: string, id: string): Promise<unknown> {
    return this.request('elasticsearch', 'GET', `/${segment(index, 'index')}/_doc/${segment(id, 'document id')}`);
  }

  /** Index a document: with an id it is created or replaced, without one Elasticsearch picks the id. */
  index(index: string, id: string | undefined, document: Record<string, unknown>): Promise<unknown> {
    const path = `/${segment(index, 'index')}/_doc${id === undefined ? '' : `/${segment(id, 'document id')}`}`;
    return this.request('elasticsearch', id === undefined ? 'POST' : 'PUT', path, { body: document });
  }

  delete(index: string, id: string): Promise<unknown> {
    return this.request('elasticsearch', 'DELETE', `/${segment(index, 'index')}/_doc/${segment(id, 'document id')}`);
  }
}

/** Elastic's reason for an error: Elasticsearch's `{ error: { type, reason } }`, Kibana's and Cloud's `{ message }` or `{ errors: [{ message }] }`. */
export function describeError(data: unknown): string | undefined {
  if (typeof data === 'string') return data.trim().slice(0, 300) || undefined;
  if (!data || typeof data !== 'object') return undefined;
  const record = data as Record<string, unknown>;
  const error = record.error;
  if (error && typeof error === 'object') {
    const { type, reason } = error as Record<string, unknown>;
    if (typeof reason === 'string') return typeof type === 'string' ? `${type}: ${reason}` : reason;
  }
  if (typeof error === 'string') return error;
  if (typeof record.message === 'string') return record.message;
  if (Array.isArray(record.errors)) {
    const messages = record.errors.map((e) => (e && typeof e === 'object' ? (e as Record<string, unknown>).message : undefined)).filter((m) => typeof m === 'string');
    if (messages.length) return messages.join('; ');
  }
  if (record.found === false) return 'not found';
  return undefined;
}
