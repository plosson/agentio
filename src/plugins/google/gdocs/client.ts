import { required } from '../../../utils/required';
import { Readable } from 'node:stream';
import { drive, type drive_v3 } from '@googleapis/drive';
import { docs, type docs_v1 } from '@googleapis/docs';
import { OAuth2Client } from 'google-auth-library';
import { CliError, httpStatusToErrorCode, type ErrorCode } from '../../../utils/errors';
import type { ServiceClient, ValidationResult } from '../../../types/service';
import { GOOGLE_OAUTH_CONFIG } from '../../../config/credentials';
import type { GDocsCredentials, GDocsDocument, GDocsListOptions, GDocsCreateResult, GDocsBatchResult, GDocsTab, GDocsStructureOptions, GDocsUpdateOptions, GDocsUpdateResult } from './types';

export class GDocsClient implements ServiceClient {
  private credentials: GDocsCredentials;
  private drive: drive_v3.Drive;
  private docsApi: docs_v1.Docs;

  constructor(credentials: GDocsCredentials) {
    this.credentials = credentials;
    const auth = this.createOAuthClient();
    this.drive = drive({ version: 'v3', auth: auth });
    this.docsApi = docs({ version: 'v1', auth: auth });
  }

  async validate(): Promise<ValidationResult> {
    try {
      await this.drive.files.list({ pageSize: 1, q: "mimeType='application/vnd.google-apps.document'" });
      return { valid: true, info: this.credentials.email };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      if (message.includes('invalid_grant') || message.includes('Token has been expired or revoked')) {
        return { valid: false, error: 'refresh token expired, re-authenticate' };
      }
      return { valid: false, error: message };
    }
  }

  async getAsMarkdown(docIdOrUrl: string): Promise<string> {
    const docId = this.extractDocId(docIdOrUrl);

    try {
      const response = await this.drive.files.export({
        fileId: docId,
        mimeType: 'text/markdown',
      });
      return response.data as string;
    } catch (err) {
      this.throwApiError(err, 'export document as markdown');
    }
  }

  async getAsDocx(docIdOrUrl: string): Promise<Buffer> {
    const docId = this.extractDocId(docIdOrUrl);

    try {
      const response = await this.drive.files.export(
        { fileId: docId, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
        { responseType: 'arraybuffer' }
      );
      return Buffer.from(response.data as ArrayBuffer);
    } catch (err) {
      this.throwApiError(err, 'export document as docx');
    }
  }

  async create(title: string, markdown: string, folderId?: string): Promise<GDocsCreateResult> {
    try {
      const stream = Readable.from(Buffer.from(markdown, 'utf-8'));

      const response = await this.drive.files.create({
        requestBody: {
          name: title,
          mimeType: 'application/vnd.google-apps.document',
          parents: folderId ? [folderId] : undefined,
        },
        media: {
          mimeType: 'text/markdown',
          body: stream,
        },
        fields: 'id,name,webViewLink',
      });

      return {
        id: required(response.data.id, 'ID in Google response'),
        title: response.data.name || title,
        webViewLink: response.data.webViewLink || `https://docs.google.com/document/d/${response.data.id}`,
      };
    } catch (err) {
      this.throwApiError(err, 'create document');
    }
  }

  /**
   * Replace the whole document with Markdown, keeping the same Drive file
   * (ID, sharing, revision history). Google's importer does the conversion,
   * exactly as for create.
   *
   * Write access is always checked first: without it Drive answers 403 but
   * still applies the new content. Unless forced, the update is also refused
   * when it would lose something the Markdown cannot carry: extra tabs,
   * pending suggestions, open comments.
   */
  async updateFromMarkdown(docIdOrUrl: string, markdown: string, options: GDocsUpdateOptions = {}): Promise<GDocsUpdateResult> {
    const documentId = this.extractDocId(docIdOrUrl);

    if (!markdown.trim() && !options.force) {
      throw new CliError(
        'INVALID_PARAMS',
        'Markdown content is empty: this would erase the document',
        'Pass --force to clear the document on purpose'
      );
    }

    const [, losses] = await Promise.all([
      this.assertCanWrite(documentId),
      options.force ? [] : this.replaceLosses(documentId),
    ]);
    if (losses.length > 0) {
      throw new CliError(
        'INVALID_PARAMS',
        `Replacing the whole document would affect ${losses.join(', ')}`,
        "Edit with 'gdocs batch' instead, or pass --force to replace the document anyway"
      );
    }

    try {
      const response = await this.drive.files.update({
        fileId: documentId,
        requestBody: options.title ? { name: options.title } : undefined,
        media: {
          mimeType: 'text/markdown',
          body: Readable.from(Buffer.from(markdown, 'utf-8')),
        },
        fields: 'id,name,webViewLink',
      });

      return {
        id: required(response.data.id, 'ID in Google response'),
        title: response.data.name || '',
        webViewLink: response.data.webViewLink || `https://docs.google.com/document/d/${response.data.id}`,
      };
    } catch (err) {
      this.throwApiError(err, 'update document');
    }
  }

  /**
   * Probe write access with an empty metadata update, which changes nothing
   * (not even the modified time) and fails cleanly when access is missing.
   */
  private async assertCanWrite(documentId: string): Promise<void> {
    try {
      await this.drive.files.update({ fileId: documentId, requestBody: {}, fields: 'id' });
    } catch (err) {
      const reason = this.getErrorReason(err);
      if (reason === 'appNotAuthorizedToFile') {
        throw new CliError(
          'PERMISSION_DENIED',
          'agentio may not write this document: the profile was signed in with the older drive.file scope',
          'Run: agentio profile reauth gdocs <profile>'
        );
      }
      if (reason === 'insufficientFilePermissions') {
        throw new CliError('PERMISSION_DENIED', 'You do not have edit access to this document');
      }
      this.throwApiError(err, 'check write access to document');
    }
  }

  /** What a whole-document Markdown replace would destroy, one phrase per kind. */
  private async replaceLosses(documentId: string): Promise<string[]> {
    let document: docs_v1.Schema$Document;
    let comments: drive_v3.Schema$Comment[];
    try {
      [document, comments] = await Promise.all([
        this.docsApi.documents
          .get({ documentId, includeTabsContent: true, suggestionsViewMode: 'SUGGESTIONS_INLINE' })
          .then((response) => response.data),
        this.listComments(documentId),
      ]);
    } catch (err) {
      this.throwApiError(err, 'inspect document before update');
    }

    const losses: string[] = [];
    const tabs = this.flattenTabs(document.tabs ?? []).length;
    if (tabs > 1) {
      losses.push(`${tabs} tabs (all but one are deleted)`);
    }
    const suggestions = new Set<string>();
    collectSuggestionIds(document, suggestions);
    if (suggestions.size > 0) {
      losses.push(`${plural(suggestions.size, 'pending suggestion')} (discarded; 'get' exports them as plain text)`);
    }
    const open = comments.filter((comment) => !comment.resolved).length;
    if (open > 0) {
      losses.push(`${plural(open, 'open comment')} (may be detached from their text)`);
    }
    return losses;
  }

  private async listComments(fileId: string): Promise<drive_v3.Schema$Comment[]> {
    const comments: drive_v3.Schema$Comment[] = [];
    let pageToken: string | undefined;
    do {
      const response = await this.drive.comments.list({
        fileId,
        pageSize: 100,
        pageToken,
        fields: 'nextPageToken,comments(resolved)',
      });
      comments.push(...(response.data.comments ?? []));
      pageToken = response.data.nextPageToken ?? undefined;
    } while (pageToken);
    return comments;
  }

  async list(options: GDocsListOptions = {}): Promise<GDocsDocument[]> {
    const { limit = 10, query } = options;

    try {
      let q = "mimeType='application/vnd.google-apps.document' and trashed=false";
      if (query) {
        q += ` and ${query}`;
      }

      const response = await this.drive.files.list({
        pageSize: Math.min(limit, 100),
        q,
        fields: 'files(id,name,owners,createdTime,modifiedTime,webViewLink)',
        orderBy: 'modifiedTime desc',
      });

      const files = response.data.files || [];
      return files.map((file) => ({
        id: required(file.id, 'ID in Google response'),
        title: file.name || 'Untitled',
        owner: file.owners?.[0]?.displayName || file.owners?.[0]?.emailAddress || undefined,
        createdTime: file.createdTime || undefined,
        modifiedTime: file.modifiedTime || undefined,
        webViewLink: file.webViewLink || `https://docs.google.com/document/d/${file.id}`,
      }));
    } catch (err) {
      this.throwApiError(err, 'list documents');
    }
  }

  async batch(docIdOrUrl: string, requests: docs_v1.Schema$Request[]): Promise<GDocsBatchResult> {
    const documentId = this.extractDocId(docIdOrUrl);

    if (!Array.isArray(requests) || requests.length === 0) {
      throw new CliError('INVALID_PARAMS', 'requests must be a non-empty array');
    }

    try {
      const response = await this.docsApi.documents.batchUpdate({
        documentId,
        requestBody: { requests },
      });

      return {
        documentId,
        replies: response.data.replies ?? [],
      };
    } catch (err) {
      this.throwApiError(err, 'execute batch update');
    }
  }

  async getStructure(docIdOrUrl: string, options: GDocsStructureOptions = {}): Promise<unknown> {
    const documentId = this.extractDocId(docIdOrUrl);
    const includeTabsContent = !!(options.tabId || options.allTabs);

    let document: docs_v1.Schema$Document;
    try {
      const response = await this.docsApi.documents.get({ documentId, includeTabsContent });
      document = response.data;
    } catch (err) {
      this.throwApiError(err, 'get document structure');
    }

    if (!options.tabId) return document;

    const tab = this.findTab(document.tabs ?? [], options.tabId);
    if (!tab) {
      const available = this.flattenTabs(document.tabs ?? [])
        .map((t) => `${t.id} (${t.title})`)
        .join(', ');
      throw new CliError(
        'NOT_FOUND',
        `Tab not found: ${options.tabId}`,
        available ? `Available tabs: ${available}` : 'Run: agentio gdocs tabs <doc-id-or-url>'
      );
    }

    return tab.documentTab;
  }

  async listTabs(docIdOrUrl: string): Promise<GDocsTab[]> {
    const documentId = this.extractDocId(docIdOrUrl);

    try {
      // The API only populates `tabs` when includeTabsContent is true.
      const response = await this.docsApi.documents.get({ documentId, includeTabsContent: true });
      return this.flattenTabs(response.data.tabs ?? []);
    } catch (err) {
      this.throwApiError(err, 'list document tabs');
    }
  }

  private flattenTabs(tabs: docs_v1.Schema$Tab[], depth = 0): GDocsTab[] {
    return tabs.flatMap((tab) => [
      {
        id: tab.tabProperties?.tabId ?? '',
        title: tab.tabProperties?.title ?? '',
        depth,
      },
      ...this.flattenTabs(tab.childTabs ?? [], depth + 1),
    ]);
  }

  private findTab(tabs: docs_v1.Schema$Tab[], tabId: string): docs_v1.Schema$Tab | undefined {
    for (const tab of tabs) {
      if (tab.tabProperties?.tabId === tabId) return tab;
      const child = this.findTab(tab.childTabs ?? [], tabId);
      if (child) return child;
    }
    return undefined;
  }

  private extractDocId(docIdOrUrl: string): string {
    // Matches both full URLs and docs.google.com URLs
    const urlMatch = docIdOrUrl.match(/\/document\/d\/([a-zA-Z0-9_-]+)/);
    return urlMatch ? urlMatch[1] : docIdOrUrl;
  }

  private createOAuthClient() {
    const oauth2Client = new OAuth2Client(
      GOOGLE_OAUTH_CONFIG.clientId,
      GOOGLE_OAUTH_CONFIG.clientSecret
    );

    oauth2Client.setCredentials({
      access_token: this.credentials.accessToken,
      refresh_token: this.credentials.refreshToken,
      expiry_date: this.credentials.expiryDate,
    });

    return oauth2Client;
  }

  private throwApiError(err: unknown, operation: string): never {
    const code = this.getErrorCode(err);
    const message = this.getErrorMessage(err);
    throw new CliError(code, `Failed to ${operation}: ${message}`);
  }

  private getErrorReason(err: unknown): string | undefined {
    const response = (err as { response?: { data?: { error?: { errors?: { reason?: string }[] } } } })?.response;
    return response?.data?.error?.errors?.[0]?.reason;
  }

  private getErrorCode(err: unknown): ErrorCode {
    if (err && typeof err === 'object') {
      const error = err as Record<string, unknown>;
      const code = error.code || error.status;
      if (typeof code === 'number') return httpStatusToErrorCode(code);
    }
    return 'API_ERROR';
  }

  private getErrorMessage(err: unknown): string {
    if (err && typeof err === 'object') {
      const error = err as Record<string, unknown>;
      const code = error.code || error.status;
      if (code === 401) return 'OAuth token expired or invalid';
      if (code === 403) return 'Insufficient permissions to access this document';
      if (code === 404) return 'Document not found';
      if (code === 429) return 'Rate limit exceeded, please try again later';
      if (error.message && typeof error.message === 'string') return error.message;
    }
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Gather suggestion IDs anywhere in a Docs API document: `suggested*Ids`
 * arrays hold them, `suggested*Changes` maps are keyed by them.
 */
function collectSuggestionIds(node: unknown, ids: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectSuggestionIds(item, ids);
    return;
  }
  if (!node || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) {
    if (key.startsWith('suggested')) {
      if (Array.isArray(value)) {
        for (const id of value) if (typeof id === 'string') ids.add(id);
      } else if (value && typeof value === 'object') {
        for (const id of Object.keys(value)) ids.add(id);
      }
    }
    collectSuggestionIds(value, ids);
  }
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}
