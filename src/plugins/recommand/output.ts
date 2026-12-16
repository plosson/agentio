import { writeJson } from '../../utils/output';
import { documentNumber } from './document-builder';
import type { ApiObject, Company, TransmittedDocument } from './types';

/** A webhook's signing secret never leaves the API's answer as given. */
export function maskSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskSecrets);
  if (!value || typeof value !== 'object') return value;
  const out: ApiObject = {};
  for (const [key, inner] of Object.entries(value as ApiObject)) {
    out[key] = key === 'secret' && typeof inner === 'string' && inner ? '********' : maskSecrets(inner);
  }
  return out;
}

/** Recommand's answer: one line of JSON with --json, else indented for people. */
export function printResult(data: unknown, json: boolean | undefined): void {
  writeJson(maskSecrets(data), json ? undefined : 2);
}

function row(cells: (string | null | undefined)[]): string {
  return cells.map((cell) => cell ?? '-').join('  ');
}

export function printCompanies(companies: readonly Company[]): void {
  if (!companies.length) {
    console.log('No companies.');
    return;
  }
  for (const company of companies) {
    console.log(row([company.id, company.name, company.vatNumber, company.isVerified ? 'verified' : 'not verified', company.isSmpRecipient ? 'receives' : 'sends only']));
  }
}

export function printDocuments(documents: readonly TransmittedDocument[]): void {
  if (!documents.length) {
    console.log('No documents.');
    return;
  }
  for (const document of documents) {
    const counterparty = document.direction === 'incoming' ? document.senderId : document.receiverId;
    console.log(row([
      document.id,
      document.createdAt.slice(0, 10),
      document.direction,
      document.type,
      documentNumber(document),
      counterparty,
      document.deliveryStatus ?? undefined,
      document.readAt ? 'read' : 'unread',
    ]));
  }
}
