import type { ServiceClient, ValidationResult } from '../../types/service';
import { CliError, httpStatusToErrorCode } from '../../utils/errors';
import {
  API_URL,
  BILLING_API_URL,
  type BillingCustomer,
  type BillingCustomerPage,
  type BillingOrganization,
  type CustomerFields,
  type VatLookup,
  type BillingDocument,
  type BillingDocumentDetails,
  type BinaryPayload,
  type SendBillingDocumentParameters,
  type SendBillingDocumentResult,
  type FalcoCredentials,
  type FalcoUserMe,
  type Invoice,
  type InvoicePaymentStatus,
  type ListBillingDocumentsFilters,
  type PeppolDocument,
  type PeppolDocumentFilters,
} from './types';

/** The desktop app requests every state; narrowing happens client-side. */
const PEPPOL_LIST_DEFAULTS = {
  showNotImported: true,
  showImported: true,
  showProcessing: true,
  showAccepted: true,
  showRejected: true,
  showNoResponse: true,
  selfBilling: false,
};

/** Both list endpoints are cursor-paginated; stop long before an infinite walk. */
const MAX_PAGES = 500;

/** The billing host serves customers 50 at a time. */
const CUSTOMER_PAGE_SIZE = 50;

export type PageProgress = (page: number, newItems: number, totalSoFar: number) => void;

export class FalcoClient implements ServiceClient {
  private readonly accessToken: string;
  private readonly organizationId: string;

  constructor(credentials: FalcoCredentials) {
    // The host refreshes before handing credentials over, so an access token is
    // present in practice; an empty one simply fails the first call as 401.
    this.accessToken = credentials.accessToken ?? '';
    this.organizationId = credentials.organizationId;
  }

  async validate(): Promise<ValidationResult> {
    try {
      const me = await this.getUserMe();
      // A profile is an (account, organization) pair. Credentials that no
      // longer reach the organization are not valid for this profile, even
      // though the token itself is good — otherwise a revoked membership looks
      // healthy here and every data call fails later with no explanation.
      const org = me.organizations.find((o) => o.id === this.organizationId);
      if (!org) {
        return {
          valid: false,
          error: `${me.email} is no longer a member of organization ${this.organizationId}`,
        };
      }
      return { valid: true, info: `${me.email} — ${org.name}` };
    } catch (error) {
      return { valid: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { Authorization: `Bearer ${this.accessToken}`, Accept: 'application/json', ...extra };
  }

  private async send(url: string, init: RequestInit, what: string): Promise<Response> {
    try {
      return await fetch(url, init);
    } catch (error) {
      throw new CliError(
        'NETWORK_ERROR',
        `Could not reach Falco while ${what}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private fail(status: number, body: string, what: string): never {
    const detail = body.trim() ? `: ${body.slice(0, 200)}` : '';
    throw new CliError(
      httpStatusToErrorCode(status),
      `Falco request failed while ${what} (HTTP ${status})${detail}`,
      status === 401 ? 'Run: agentio reauth' : undefined,
    );
  }

  private async getJson<T>(pathAndQuery: string, what: string): Promise<T> {
    const response = await this.send(API_URL + pathAndQuery, { headers: this.headers() }, what);
    const text = await response.text();
    if (!response.ok) this.fail(response.status, text, what);
    if (!text) return null as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new CliError('API_ERROR', `Falco returned malformed JSON while ${what}: ${text.slice(0, 200)}`);
    }
  }

  private async getBinary(pathAndQuery: string, accept: string, what: string): Promise<BinaryPayload> {
    const response = await this.send(
      API_URL + pathAndQuery,
      { headers: this.headers({ Accept: accept }) },
      what,
    );
    if (!response.ok) this.fail(response.status, await response.text().catch(() => ''), what);
    return {
      contentType: response.headers.get('content-type') ?? 'application/octet-stream',
      bytes: new Uint8Array(await response.arrayBuffer()),
    };
  }

  // --- User -----------------------------------------------------------------

  getUserMe(): Promise<FalcoUserMe> {
    return this.getJson<FalcoUserMe>('/user/me', 'reading the account');
  }

  // --- Peppol inbox ---------------------------------------------------------

  listPeppolDocuments(filters: PeppolDocumentFilters = {}): Promise<PeppolDocument[]> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries({ ...PEPPOL_LIST_DEFAULTS, ...filters })) {
      if (value !== undefined && value !== '') query.set(key, String(value));
    }
    return this.getJson<PeppolDocument[]>(
      `/peppol/documents/${this.organizationId}?${query.toString()}`,
      'listing Peppol documents',
    );
  }

  /** Walk the `last=<id>` cursor until the server stops returning new documents. */
  async listAllPeppolDocuments(
    filters: Omit<PeppolDocumentFilters, 'last'> = {},
    onPage?: PageProgress,
  ): Promise<PeppolDocument[]> {
    const all: PeppolDocument[] = [];
    const seen = new Set<string>();
    let last: string | undefined;

    for (let page = 0; page < MAX_PAGES; page++) {
      const chunk = await this.listPeppolDocuments({ ...filters, last });
      if (chunk.length === 0) break;

      let added = 0;
      for (const document of chunk) {
        if (seen.has(document.id)) continue;
        seen.add(document.id);
        all.push(document);
        added += 1;
      }
      onPage?.(page, added, all.length);
      // A page of documents we have already seen means the cursor is not advancing.
      if (added === 0) break;

      const oldest = chunk[chunk.length - 1];
      if (!oldest) break;
      last = oldest.id;
    }
    return all;
  }

  /** The raw UBL XML for one Peppol document. */
  async downloadPeppolDocumentUbl(documentId: string): Promise<BinaryPayload> {
    const payload = await this.getBinary(
      `/peppol/document/${encodeURIComponent(documentId)}`,
      'application/xml',
      `downloading document ${documentId}`,
    );
    // Falco can answer 200 with an HTML error page. Writing that to <id>.xml
    // produces a file that looks like a document and parses as nothing.
    if (/html/i.test(payload.contentType)) {
      throw new CliError(
        'API_ERROR',
        `Falco returned a web page instead of UBL XML for ${documentId}`,
        'The document may not be available yet. Run: agentio falco peppol list',
      );
    }
    return payload;
  }

  // --- Invoices (the payment-status view) -----------------------------------

  listInvoices(
    filters: { take?: number; sortBy?: string; sortDirection?: 'asc' | 'desc'; last?: string } = {},
  ): Promise<Invoice[]> {
    const query = new URLSearchParams({ organizationId: this.organizationId });
    query.set('take', String(filters.take ?? 200));
    query.set('sortBy', filters.sortBy ?? 'createdAt');
    query.set('sortDirection', filters.sortDirection ?? 'desc');
    if (filters.last) query.set('last', filters.last);
    return this.getJson<Invoice[]>(`/document/invoices?${query.toString()}`, 'listing invoices');
  }

  async listAllInvoices(onPage?: PageProgress): Promise<Invoice[]> {
    const all: Invoice[] = [];
    const seen = new Set<string>();
    let last: string | undefined;

    for (let page = 0; page < MAX_PAGES; page++) {
      const chunk = await this.listInvoices({ take: 100, last });
      if (chunk.length === 0) break;

      let added = 0;
      for (const invoice of chunk) {
        if (seen.has(invoice.id)) continue;
        seen.add(invoice.id);
        all.push(invoice);
        added += 1;
      }
      onPage?.(page, added, all.length);
      if (added === 0) break;

      const oldest = chunk[chunk.length - 1];
      if (!oldest) break;
      last = oldest.id;
    }
    return all;
  }

  /**
   * Flip the payment flag. `documentId` is the invoice id from listInvoices,
   * not the Peppol document id.
   */
  async setInvoicePaymentStatus(documentId: string, status: InvoicePaymentStatus): Promise<void> {
    const what = `updating payment status for ${documentId}`;
    const response = await this.send(
      `${API_URL}/document/invoices/status`,
      {
        method: 'PUT',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ DocumentId: documentId, PaymentStatus: status }),
      },
      what,
    );
    if (!response.ok) this.fail(response.status, await response.text().catch(() => ''), what);
  }

  /**
   * Flip the payment flag on a Peppol inbox row. Used when the document is not
   * present in `/document/invoices` (common for orgs that import Peppol docs
   * into a fiduciary rather than the local invoice register).
   *
   * Body shape is `{ Status }` — not `{ PaymentStatus }` — matching
   * `UpdatePeppolInvoiceStatus` on the Falco API.
   */
  async setPeppolDocumentPaymentStatus(documentId: string, status: InvoicePaymentStatus): Promise<void> {
    const what = `updating Peppol payment status for ${documentId}`;
    const response = await this.send(
      `${API_URL}/peppol/document/${encodeURIComponent(documentId)}/status`,
      {
        method: 'PUT',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ Status: status }),
      },
      what,
    );
    if (!response.ok) this.fail(response.status, await response.text().catch(() => ''), what);
  }

  /**
   * Import one Peppol inbox document into the local purchase-invoice register
   * (`/document/invoices`). Matches the Falco desktop `transferToFalcoDocument`
   * call: POST `/peppol/transfer-falco` with `{ PeppolDocumentId }`.
   *
   * Orgs that forward Peppol docs to a Horus fiduciary use a different host
   * (`transfer-documents`); this method is the standalone Falco register path.
   * Falco answers already-imported docs with HTTP 400 `already_imported`.
   */
  async importPeppolDocumentToFalco(documentId: string): Promise<PeppolDocument> {
    const what = `importing Peppol document ${documentId} into the invoice register`;
    const response = await this.send(
      `${API_URL}/peppol/transfer-falco`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ PeppolDocumentId: documentId }),
      },
      what,
    );
    const text = await response.text().catch(() => '');
    if (!response.ok) {
      if (response.status === 400 && /already_imported/i.test(text)) {
        throw new CliError(
          'INVALID_PARAMS',
          `Peppol document ${documentId} is already imported`,
          'Nothing to do. Run: agentio falco peppol list',
        );
      }
      this.fail(response.status, text, what);
    }
    if (!text) {
      throw new CliError('API_ERROR', `Falco returned an empty body while ${what}`);
    }
    try {
      return JSON.parse(text) as PeppolDocument;
    } catch {
      throw new CliError('API_ERROR', `Falco returned malformed JSON while ${what}: ${text.slice(0, 200)}`);
    }
  }

  // --- Billing (outbound sales documents, a separate host) ------------------

  private async billing(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body: unknown,
    what: string,
  ): Promise<Response> {
    const headers = this.headers(body !== undefined ? { 'Content-Type': 'application/json' } : {});
    return this.send(
      BILLING_API_URL + path,
      { method, headers, body: body === undefined ? undefined : JSON.stringify(body) },
      what,
    );
  }

  /** A billing call whose answer is JSON; an empty body reads as null. */
  private async billingJson<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body: unknown,
    what: string,
  ): Promise<T> {
    const response = await this.billing(method, path, body, what);
    const text = await response.text();
    if (!response.ok) this.fail(response.status, text, what);
    return this.parseJson<T>(text, what);
  }

  /** JSON from a response body; an empty body reads as null. */
  private parseJson<T>(text: string, what: string): T {
    if (!text.trim()) return null as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new CliError('API_ERROR', `Falco returned malformed JSON while ${what}: ${text.slice(0, 200)}`);
    }
  }

  private get orgPath(): string {
    return encodeURIComponent(this.organizationId);
  }

  /** The organization's billing settings: sender details, bank account, numbering. */
  async getBillingOrganization(): Promise<BillingOrganization> {
    const org = await this.billingJson<BillingOrganization | null>(
      'GET',
      `/api.billing/organizations/${this.orgPath}/detail`,
      undefined,
      'reading the billing organization',
    );
    if (!org) throw new CliError('NOT_FOUND', `No billing settings for organization ${this.organizationId}`);
    return org;
  }

  // --- Customers ------------------------------------------------------------

  /** One page of the customer list. `page` counts pages, not rows, from 0. */
  async listCustomersPage(page: number, filter?: string): Promise<BillingCustomerPage> {
    const result = await this.billingJson<BillingCustomerPage>(
      'POST',
      `/api.billing/customers/${this.orgPath}/page`,
      { FilterGlobal: filter ?? null, Offset: page },
      'listing customers',
    );
    return result ?? { Customers: [] };
  }

  /** Every customer, walking pages until one comes back short. */
  async listAllCustomers(filter?: string): Promise<BillingCustomer[]> {
    const all: BillingCustomer[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const { Customers } = await this.listCustomersPage(page, filter);
      all.push(...Customers);
      if (Customers.length < CUSTOMER_PAGE_SIZE) return all;
    }
    throw new CliError('API_ERROR', `Stopped listing customers after ${MAX_PAGES} pages`);
  }

  /** Company details registered for a VAT number, as the app uses to prefill a customer. */
  async checkVatNumber(vatNumber: string): Promise<VatLookup | null> {
    const what = `looking up VAT number ${vatNumber}`;
    const response = await this.billing(
      'POST',
      '/api.billing/customers/check-vat-number',
      { VatNumber: vatNumber },
      what,
    );
    const text = await response.text();
    // An unknown number answers 400 "No result provided for vat", not 404.
    if (response.status === 400 && text.includes('No result provided')) return null;
    if (!response.ok) this.fail(response.status, text, what);
    return this.parseJson<VatLookup | null>(text, what);
  }

  async createCustomer(fields: CustomerFields): Promise<BillingCustomer> {
    const customer = await this.billingJson<BillingCustomer | null>(
      'POST',
      `/api.billing/customers/${this.orgPath}`,
      { ...fields, OrganizationId: this.organizationId, UpdatePeppolIdentifier: true },
      'creating a customer',
    );
    if (!customer?.Id) throw new CliError('API_ERROR', 'Falco did not return the new customer');
    return customer;
  }

  /**
   * Replace a customer's fields. The endpoint overwrites every field it is
   * sent, as the app's editor does, so the caller passes the full record.
   */
  async updateCustomer(customerId: string, fields: CustomerFields): Promise<void> {
    await this.billingJson<unknown>(
      'PUT',
      `/api.billing/customers/update/${encodeURIComponent(customerId)}`,
      { ...fields, UpdatePeppolIdentifier: true },
      `updating customer ${customerId}`,
    );
  }

  async searchCustomers(filters: { name?: string; vat?: string }): Promise<BillingCustomer[]> {
    const result = await this.billingJson<{ Customers?: BillingCustomer[] }>(
      'POST',
      '/api.billing/customers/search/',
      { VatFilter: filters.vat ?? null, NameFilter: filters.name ?? null, OrganizationId: this.organizationId },
      'searching customers',
    );
    return result?.Customers ?? [];
  }

  async getCustomer(customerId: string): Promise<BillingCustomer> {
    const customer = await this.billingJson<BillingCustomer | null>(
      'GET',
      `/api.billing/customers/customer/${encodeURIComponent(customerId)}`,
      undefined,
      `reading customer ${customerId}`,
    );
    if (!customer) throw new CliError('NOT_FOUND', `No customer with ID ${customerId}`);
    return customer;
  }

  async listBillingDocuments(
    filters: ListBillingDocumentsFilters = { Invoices: true, CreditNotes: true },
  ): Promise<BillingDocument[]> {
    const what = 'listing billing documents';
    const body: Record<string, unknown> = {
      Invoices: !!filters.Invoices,
      CreditNotes: !!filters.CreditNotes,
      Estimates: !!filters.Estimates,
      AdvancePayments: !!filters.AdvancePayments,
      Proformas: !!filters.Proformas,
      Offset: filters.Offset ?? 0,
    };
    // The billing host takes a date as three separate numbers, not an ISO string.
    if (filters.StartingDate) {
      body.StartingDateDay = filters.StartingDate.getUTCDate();
      body.StartingDateMonth = filters.StartingDate.getUTCMonth() + 1;
      body.StartingDateYear = filters.StartingDate.getUTCFullYear();
    }
    if (filters.EndDate) {
      body.EndDateDay = filters.EndDate.getUTCDate();
      body.EndDateMonth = filters.EndDate.getUTCMonth() + 1;
      body.EndDateYear = filters.EndDate.getUTCFullYear();
    }

    const result = await this.billingJson<{ BillingDocuments?: BillingDocument[] } | null>(
      'POST',
      `/api.billing/billing-documents/period/${this.orgPath}`,
      body,
      what,
    );
    return result?.BillingDocuments ?? [];
  }

  /** The number the next document of this kind would get, for the month of `date`. */
  async getNextDocumentNumber(kind: 'invoice' | 'credit-note', date: Date): Promise<number> {
    const query = `year=${date.getUTCFullYear()}&month=${date.getUTCMonth() + 1}`;
    const info = await this.billingJson<{ NextNumber?: number; NoNumberLeft?: boolean } | null>(
      'GET',
      `/api.billing/billing-documents/new-${kind}-info/${this.orgPath}?${query}`,
      undefined,
      `reading the next ${kind} number`,
    );
    if (info?.NoNumberLeft) {
      throw new CliError('API_ERROR', `Falco has no ${kind} number left for ${date.toISOString().slice(0, 7)}`);
    }
    if (typeof info?.NextNumber !== 'number') {
      throw new CliError('API_ERROR', `Falco did not return the next ${kind} number`);
    }
    return info.NextNumber;
  }

  /** Create a sales document; drafts are what agentio creates. */
  async createBillingDocument(payload: Record<string, unknown>): Promise<BillingDocumentDetails> {
    const created = await this.billingJson<BillingDocumentDetails | null>(
      'POST',
      '/api.billing/billing-documents',
      payload,
      'creating a billing document',
    );
    if (!created?.Id) throw new CliError('API_ERROR', 'Falco did not return the new document');
    return created;
  }

  async getBillingDocument(documentId: string): Promise<BillingDocumentDetails> {
    const document = await this.billingJson<BillingDocumentDetails | null>(
      'GET',
      `/api.billing/billing-documents/${encodeURIComponent(documentId)}/details`,
      undefined,
      `reading billing document ${documentId}`,
    );
    if (!document?.Id) throw new CliError('NOT_FOUND', `No billing document with ID ${documentId}`);
    return document;
  }

  async deleteBillingDocument(documentId: string): Promise<void> {
    await this.billingJson<unknown>(
      'DELETE',
      `/api.billing/billing-documents/${encodeURIComponent(documentId)}`,
      undefined,
      `deleting billing document ${documentId}`,
    );
  }

  /**
   * Finalize a draft: give it its number and reference, lock it, and optionally
   * email it or send it over Peppol. There is no undo.
   */
  async sendBillingDocument(parameters: SendBillingDocumentParameters): Promise<SendBillingDocumentResult> {
    const result = await this.billingJson<SendBillingDocumentResult | null>(
      'POST',
      '/api.billing/billing-documents/send',
      { ...parameters, OrganizationId: this.organizationId },
      `sending billing document ${parameters.BillingDocumentId}`,
    );
    return result ?? {};
  }

  async downloadBillingDocumentPdf(documentId: string): Promise<BinaryPayload> {
    const what = `downloading billing document ${documentId}`;
    const response = await this.billing(
      'GET',
      `/api.billing/billing-documents/src/${encodeURIComponent(documentId)}`,
      undefined,
      what,
    );
    if (!response.ok) this.fail(response.status, await response.text().catch(() => ''), what);
    return {
      contentType: response.headers.get('content-type') ?? 'application/pdf',
      bytes: new Uint8Array(await response.arrayBuffer()),
    };
  }
}
