import type { ServiceClient, ValidationResult } from '../../types/service';
import { CliError, httpStatusToErrorCode } from '../../utils/errors';
import type {
  ApiObject,
  BinaryAnswer,
  Company,
  DocumentPage,
  Playground,
  RecommandCredentials,
  RecommandEnvironment,
  TransmittedDocument,
} from './types';

/**
 * The Recommand Peppol API (https://app.recommand.eu/openapi) with a Basic API key. Every answer is
 * returned as Recommand gives it, minus its `success` flag; errors become CliErrors that name what
 * Recommand said, and never the key.
 */

export const DEFAULT_URL = 'https://app.recommand.eu';
const REQUEST_TIMEOUT_MS = 60_000;

export type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
export type Query = Record<string, string | number | boolean | readonly string[] | undefined>;

export interface RequestOptions {
  query?: Query;
  body?: unknown;
  headers?: Record<string, string>;
}

/** An id as one path segment. `.` and `..` are refused: a URL resolves them, so they would reach another endpoint. */
export function segment(value: string, what: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new CliError('INVALID_PARAMS', `The ${what} cannot be empty`);
  if (trimmed === '.' || trimmed === '..') throw new CliError('INVALID_PARAMS', `"${trimmed}" is not a valid ${what}`);
  return encodeURIComponent(trimmed);
}

/** Recommand's error body: `errors` maps a field path (or `root`) to its messages. */
export function describeErrors(data: unknown): string | undefined {
  if (typeof data === 'string') return data.trim().slice(0, 300) || undefined;
  if (!data || typeof data !== 'object') return undefined;
  const errors = (data as ApiObject).errors;
  if (!errors || typeof errors !== 'object') return undefined;
  const parts: string[] = [];
  for (const [path, messages] of Object.entries(errors as Record<string, unknown>)) {
    const list = Array.isArray(messages) ? messages.filter((m): m is string => typeof m === 'string') : [];
    for (const message of list) parts.push(path === 'root' ? message : `${path}: ${message}`);
  }
  return parts.length ? parts.join('; ') : undefined;
}

/** What a failed send says about delivery, when it says anything. */
export interface SendFailure {
  category?: string;
  channel?: string;
  outcomeUnknown?: boolean;
  code?: string;
}

export class RecommandApiError extends CliError {
  constructor(
    code: ConstructorParameters<typeof CliError>[0],
    message: string,
    suggestion: string | undefined,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(code, message, suggestion);
  }

  /** Recommand's `code` field, such as `insufficient_permission` or `idempotency_conflict`. */
  get apiCode(): string | undefined {
    const code = this.body && typeof this.body === 'object' ? (this.body as ApiObject).code : undefined;
    return typeof code === 'string' ? code : undefined;
  }

  get sendFailure(): SendFailure {
    const body = (this.body && typeof this.body === 'object' ? this.body : {}) as ApiObject;
    const failure = (body.deliveryFailure && typeof body.deliveryFailure === 'object' ? body.deliveryFailure : {}) as ApiObject;
    return {
      category: typeof failure.category === 'string' ? failure.category : undefined,
      channel: typeof failure.channel === 'string' ? failure.channel : undefined,
      outcomeUnknown: body.outcomeUnknown === true ? true : undefined,
      code: this.apiCode,
    };
  }
}

function strip(data: unknown): ApiObject {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { value: data };
  const { success: _success, ...rest } = data as ApiObject;
  return rest;
}

export class RecommandClient implements ServiceClient {
  constructor(private readonly credentials: RecommandCredentials) {}

  get environment(): RecommandEnvironment {
    return this.credentials.environment;
  }

  get defaultCompanyId(): string | undefined {
    return this.credentials.defaultCompanyId;
  }

  /** The key is accepted, and the team kind still matches the profile. */
  async validate(): Promise<ValidationResult> {
    try {
      await this.verifyAuth();
      const environment = await this.detectEnvironment();
      if (environment.environment !== this.credentials.environment) {
        return { valid: false, error: `The key now belongs to a ${environment.environment} team, not ${this.credentials.environment}` };
      }
      return { valid: true, info: environment.playground?.name ? `${environment.environment} · ${environment.playground.name}` : environment.environment };
    } catch (error) {
      return { valid: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
  }

  private url(path: string, query?: Query): URL {
    const base = new URL(this.credentials.url);
    const url = new URL(`${this.credentials.url.replace(/\/+$/, '')}${path}`);
    if (url.origin !== base.origin) throw new CliError('INVALID_PARAMS', `The path "${path}" leaves ${base.origin}`);
    for (const [name, value] of Object.entries(query ?? {})) {
      if (value === undefined) continue;
      if (Array.isArray(value)) for (const item of value) url.searchParams.append(name, item);
      else url.searchParams.set(name, String(value));
    }
    return url;
  }

  private async transport(method: Method, path: string, options: RequestOptions, accept: string): Promise<Response> {
    const url = this.url(path, options.query);
    const authorization = `Basic ${Buffer.from(`${this.credentials.apiKey}:${this.credentials.apiSecret}`).toString('base64')}`;
    const headers: Record<string, string> = { Accept: accept, Authorization: authorization, ...options.headers };
    let body: string | undefined;
    if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers['Content-Type'] = 'application/json';
    }
    let response: Response;
    try {
      response = await fetch(url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new CliError('NETWORK_ERROR',
        timedOut ? `Recommand at ${url.origin} did not answer within ${REQUEST_TIMEOUT_MS / 1000} seconds` : `Cannot reach Recommand at ${url.origin}`,
        'Check the profile URL and your network');
    }
    if (response.ok) return response;
    const text = await response.text().catch(() => '');
    let data: unknown = text;
    try {
      if (text) data = JSON.parse(text);
    } catch {
      // Not JSON: the text itself.
    }
    throw this.errorFor(response, data);
  }

  /** A JSON answer, without its `success` flag. */
  async request(method: Method, path: string, options: RequestOptions = {}): Promise<ApiObject> {
    const response = await this.transport(method, path, options, 'application/json');
    const text = await response.text();
    if (!text) return {};
    try {
      return strip(JSON.parse(text));
    } catch {
      throw new CliError('API_ERROR', `Recommand answered ${method} ${path} with something that is not JSON`);
    }
  }

  /** A binary or text answer: a zip, a PDF or an HTML page. */
  async binary(path: string, query: Query | undefined, accept: string): Promise<BinaryAnswer> {
    const response = await this.transport('GET', path, { query }, accept);
    return { bytes: new Uint8Array(await response.arrayBuffer()), contentType: response.headers.get('content-type') ?? accept };
  }

  private errorFor(response: Response, data: unknown): RecommandApiError {
    const status = response.status;
    const reason = describeErrors(data);
    const apiCode = data && typeof data === 'object' ? (data as ApiObject).code : undefined;
    const retryAfter = response.headers.get('retry-after');
    if (status >= 300 && status < 400) {
      return new RecommandApiError('API_ERROR', `Recommand answered with a redirect (${status})`, 'Check the profile URL: it should be https://app.recommand.eu', status, data);
    }
    if (status === 401) {
      return new RecommandApiError('AUTH_FAILED', `Recommand refused the API key${reason ? `: ${reason}` : ''}`,
        'Create a new API key in Recommand (API Keys), then add the profile again: agentio recommand profile add', status, data);
    }
    if (status === 403 && apiCode === 'insufficient_permission') {
      return new RecommandApiError('PERMISSION_DENIED', reason ?? 'The API key lacks the permission this needs',
        'Give the key that permission in Recommand (API Keys, Permissions)', status, data);
    }
    if (status === 429 || (status === 409 && apiCode === 'idempotency_in_progress')) {
      const wait = retryAfter ? `Wait ${retryAfter} seconds, then try again` : 'Wait a moment, then try again';
      return new RecommandApiError('RATE_LIMITED', reason ?? `Recommand answered ${status}`, wait, status, data);
    }
    return new RecommandApiError(httpStatusToErrorCode(status), `Recommand answered ${status}${reason ? `: ${reason}` : ''}`, undefined, status, data);
  }

  // Team

  async verifyAuth(): Promise<void> {
    await this.request('GET', '/api/core/auth/verify');
  }

  /** A 404 is a live team, which is how the API tells the two apart. */
  async detectEnvironment(): Promise<{ environment: RecommandEnvironment; playground?: Playground }> {
    try {
      const { playground } = await this.request('GET', '/api/v1/playgrounds/current') as { playground: Playground };
      return { environment: playground.useTestNetwork ? 'test-network' : 'playground', playground };
    } catch (error) {
      if (error instanceof RecommandApiError && error.status === 404) return { environment: 'live' };
      throw error;
    }
  }

  createPlayground(name: string, useTestNetwork: boolean): Promise<ApiObject> {
    return this.request('POST', '/api/v1/playgrounds', { body: { name, useTestNetwork } });
  }

  // Companies

  async listCompanies(query: Query = {}): Promise<Company[]> {
    const { companies } = await this.request('GET', '/api/v1/companies', { query });
    return (companies ?? []) as Company[];
  }

  async getCompany(id: string): Promise<Company> {
    const { company } = await this.request('GET', `/api/v1/companies/${segment(id, 'company id')}`);
    return company as Company;
  }

  createCompany(body: ApiObject): Promise<ApiObject> {
    return this.request('POST', '/api/v1/companies', { body });
  }

  updateCompany(id: string, body: ApiObject): Promise<ApiObject> {
    return this.request('PUT', `/api/v1/companies/${segment(id, 'company id')}`, { body });
  }

  deleteCompany(id: string): Promise<ApiObject> {
    return this.request('DELETE', `/api/v1/companies/${segment(id, 'company id')}`);
  }

  verifyCompany(id: string): Promise<ApiObject> {
    return this.request('POST', `/api/v1/companies/${segment(id, 'company id')}/verify`);
  }

  /** One of a company's collections: `identifiers`, `document-types` or `notification-email-addresses`. */
  companyCollection(companyId: string, collection: CompanyCollection): string {
    return `/api/v1/companies/${segment(companyId, 'company id')}/${collection}`;
  }

  // Documents

  async listDocuments(query: Query): Promise<DocumentPage> {
    const answer = await this.request('GET', '/api/v1/documents', { query });
    return answer as unknown as DocumentPage;
  }

  async inbox(companyId?: string): Promise<TransmittedDocument[]> {
    const { documents } = await this.request('GET', '/api/v1/inbox', { query: { companyId } });
    return (documents ?? []) as TransmittedDocument[];
  }

  async getDocument(id: string): Promise<TransmittedDocument> {
    const { document } = await this.request('GET', `/api/v1/documents/${segment(id, 'document id')}`);
    return document as TransmittedDocument;
  }

  deleteDocument(id: string): Promise<ApiObject> {
    return this.request('DELETE', `/api/v1/documents/${segment(id, 'document id')}`);
  }

  markAsRead(id: string, read: boolean): Promise<ApiObject> {
    return this.request('POST', `/api/v1/documents/${segment(id, 'document id')}/mark-as-read`, { body: { read } });
  }

  downloadPackage(id: string, generatePdf: 'never' | 'always' | 'when_no_pdf_attachment'): Promise<BinaryAnswer> {
    return this.binary(`/api/v1/documents/${segment(id, 'document id')}/download-package`, { generatePdf }, 'application/zip');
  }

  render(id: string, as: 'html' | 'pdf'): Promise<BinaryAnswer> {
    return this.binary(`/api/v1/documents/${segment(id, 'document id')}/render/${as}`, undefined, as === 'pdf' ? 'application/pdf' : 'text/html');
  }

  labelDocument(id: string, labelId: string, assign: boolean): Promise<ApiObject> {
    return this.request(assign ? 'POST' : 'DELETE', `/api/v1/documents/${segment(id, 'document id')}/labels/${segment(labelId, 'label id')}`);
  }

  // Sending

  send(companyId: string, body: ApiObject, idempotencyKey: string | undefined): Promise<ApiObject> {
    // Recommand takes the key as a quoted string.
    const headers = idempotencyKey ? { 'Idempotency-Key': `"${idempotencyKey}"` } : undefined;
    return this.request('POST', `/api/v1/${segment(companyId, 'company id')}/send`, { body, headers });
  }

  generate(companyId: string, body: ApiObject): Promise<ApiObject> {
    return this.request('POST', `/api/v1/${segment(companyId, 'company id')}/generate`, { body });
  }

  // Peppol lookups

  verifyRecipient(peppolAddress: string, options: { includeEndpointDetails?: boolean; includeBusinessCard?: boolean } = {}): Promise<ApiObject> {
    return this.request('POST', '/api/v1/verify', { body: { peppolAddress, ...options } });
  }

  verifyDocumentSupport(peppolAddress: string, documentType: string, processId?: string): Promise<ApiObject> {
    return this.request('POST', '/api/v1/verify-document-support', { body: { peppolAddress, documentType, ...(processId ? { processId } : {}) } });
  }

  searchDirectory(query: string): Promise<ApiObject> {
    return this.request('POST', '/api/v1/search-peppol-directory', { body: { query } });
  }

  // Team collections: customers, suppliers, labels, webhooks

  collection(name: TeamCollection, id?: string): string {
    return id === undefined ? `/api/v1/${name}` : `/api/v1/${name}/${segment(id, `${name.replace(/s$/, '')} id`)}`;
  }
}

export type CompanyCollection = 'identifiers' | 'document-types' | 'notification-email-addresses';
export type TeamCollection = 'customers' | 'suppliers' | 'labels' | 'webhooks';
