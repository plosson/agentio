import { required } from '../../../src/utils/required';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { RecommandApiError, RecommandClient } from '../../../src/plugins/recommand/client';
import { lastAndNext } from '../../../src/plugins/recommand/commands';
import { buildDocument, defaultIdempotencyKey } from '../../../src/plugins/recommand/document-builder';
import type { ApiObject, Company } from '../../../src/plugins/recommand/types';

/**
 * Live run against a Recommand Peppol Test Network playground. Opt-in: set
 * RECOMMAND_SANDBOX_CREDENTIALS to "<key id>:<secret>" of a playground team key, and optionally
 * RECOMMAND_SANDBOX_COMPANY_ID to a verified company to send from (else the team's verified recipient).
 * It refuses to run on a live team. It never changes or deletes an existing company: it sends a test
 * invoice and credit note from that company to itself, and deletes only what it created.
 */
const CREDENTIALS = process.env.RECOMMAND_SANDBOX_CREDENTIALS;
const LONG = 120_000;

function belgianEnterpriseNumber(): string {
  const base = 10_000_000 + Math.floor(Math.random() * 10_000_000);
  const check = 97 - (base % 97);
  return `${base}${String(check).padStart(2, '0')}`;
}

describe.skipIf(!CREDENTIALS)('Recommand Test Network playground (live)', () => {
  const separator = CREDENTIALS?.indexOf(':') ?? -1;
  const client = new RecommandClient({
    url: 'https://app.recommand.eu',
    apiKey: CREDENTIALS?.slice(0, separator) ?? '',
    apiSecret: CREDENTIALS?.slice(separator + 1) ?? '',
    environment: 'test-network',
  });
  const run = Date.now().toString(36).toUpperCase();
  const created = { documents: [] as string[], companies: [] as string[], labels: [] as string[], customers: [] as string[], webhooks: [] as string[] };
  let sender: Company;
  let address: string;
  const number = `AGT-${run}-0001`;

  const invoice = (n: string) => buildDocument('invoice', {}, {
    number: n, buyerName: sender.name, buyerStreet: String(sender.address ?? 'Street 1'), buyerCity: String(sender.city ?? 'Brussels'),
    buyerPostalCode: String(sender.postalCode ?? '1000'), buyerCountry: String(sender.country ?? 'BE'), buyerVat: sender.vatNumber ?? undefined,
    line: ['name=agentio sandbox test,quantity=2,price=10.00,vat=21'], note: 'agentio automated Test Network run',
  }, []);

  beforeAll(async () => {
    expect(separator).toBeGreaterThan(0);
    await client.verifyAuth();
    const { environment, playground } = await client.detectEnvironment();
    if (environment !== 'test-network' || !playground?.isPlayground) throw new Error(`Refusing to run: the key's team is ${environment}, not a Test Network playground`);
    const companies = await client.listCompanies();
    const pinned = process.env.RECOMMAND_SANDBOX_COMPANY_ID;
    const found = pinned ? companies.find((c) => c.id === pinned) : companies.find((c) => c.isVerified && c.isSmpRecipient);
    if (!found) throw new Error('No verified receiving company to send from');
    sender = found;
    const identifiers = await client.request('GET', client.companyCollection(sender.id, 'identifiers'));
    const first = (identifiers.identifiers as ApiObject[] | undefined)?.find((i) => i.scheme === '0208') ?? (identifiers.identifiers as ApiObject[])[0];
    address = `${first.scheme}:${first.identifier}`;
  }, LONG);

  afterAll(async () => {
    const tryDelete = async (path: string) => { try { await client.request('DELETE', path); } catch { /* reported by the test that made it */ } };
    for (const id of created.documents) await tryDelete(`/api/v1/documents/${id}`);
    // Anything this run made that a failed test did not record, such as a copy still arriving.
    if (sender) {
      for (const document of (await client.listDocuments({ companyId: sender.id, search: `AGT-${run}`, limit: 200 })).documents) {
        const parsed = document.parsed as ApiObject | undefined;
        const n = String(parsed?.invoiceNumber ?? parsed?.creditNoteNumber ?? '');
        if (n.startsWith(`AGT-${run}`)) await tryDelete(`/api/v1/documents/${document.id}`);
      }
    }
    for (const id of created.labels) await tryDelete(client.collection('labels', id));
    for (const id of created.customers) await tryDelete(client.collection('customers', id));
    for (const id of created.webhooks) await tryDelete(client.collection('webhooks', id));
    for (const id of created.companies) {
      if (id === sender?.id) continue;
      await tryDelete(`/api/v1/companies/${id}`);
    }
  }, LONG);

  test('the sender is registered on the Test Network', async () => {
    const answer = await client.verifyRecipient(address);
    expect(answer.isValid).toBe(true);
  }, LONG);

  test('a new company starts unverified, cannot send, and is deleted', async () => {
    const enterprise = belgianEnterpriseNumber();
    const answer = await client.createCompany({ name: `agentio test ${run}`, address: 'Rue de Test 1', postalCode: '1000', city: 'Brussels', country: 'BE', vatNumber: `BE${enterprise}`, enterpriseNumber: enterprise, isSmpRecipient: false });
    const company = (answer.company ?? answer) as Company;
    created.companies.push(company.id);
    expect(company.isVerified).toBe(false);
    expect(typeof answer.verificationUrl).toBe('string');
    const refused = await client.send(company.id, { recipient: address, documentType: 'invoice', document: invoice(`AGT-${run}-UNV`) }, undefined).then(() => null, (e) => e);
    expect(refused).toBeInstanceOf(RecommandApiError);
    await client.deleteCompany(company.id);
    created.companies.splice(created.companies.indexOf(company.id), 1);
    expect((await client.listCompanies()).some((c) => c.id === company.id)).toBe(false);
  }, LONG);

  test('a dry run validates and returns UBL without sending', async () => {
    const answer = await client.generate(sender.id, { recipient: address, documentType: 'invoice', document: invoice(number) });
    expect(String(answer.xml)).toContain(number);
  }, LONG);

  let sentId = '';
  test('an invoice to itself goes over the Test Network, and a retry with the same key does not send twice', async () => {
    const key = defaultIdempotencyKey(sender.id, 'invoice', number);
    const body = { recipient: address, documentType: 'invoice', document: invoice(number) };
    const answer = await client.send(sender.id, body, key);
    sentId = String(answer.id);
    expect(sentId).toStartWith('doc_');
    created.documents.push(sentId);
    const replay = await client.send(sender.id, body, key);
    expect(replay.id).toBe(sentId);
    const conflict = await client.send(sender.id, { ...body, document: invoice(`${number}-X`) }, key).then(() => null, (e) => e);
    expect(conflict).toBeInstanceOf(RecommandApiError);
    expect((conflict as RecommandApiError).status).toBe(422);
  }, LONG);

  test('the incoming copy arrives, and is read, marked, downloaded and rendered', async () => {
    let incoming: ApiObject | undefined;
    for (let i = 0; i < 30 && !incoming; i++) {
      const page = await client.listDocuments({ companyId: sender.id, direction: 'incoming', search: number, limit: 50 });
      incoming = page.documents.find((d) => (d.parsed as ApiObject | undefined)?.invoiceNumber === number && d.id !== sentId) as ApiObject | undefined;
      if (!incoming) await Bun.sleep(3000);
    }
    expect(incoming).toBeDefined();
    const id = String(required(incoming).id);
    created.documents.push(id);
    const document = await client.getDocument(id);
    expect(String(document.xml)).toContain(number);
    await client.markAsRead(id, true);
    expect((await client.inbox(sender.id)).some((d) => d.id === id)).toBe(false);
    await client.markAsRead(id, false);
    expect((await client.inbox(sender.id)).some((d) => d.id === id)).toBe(true);
    await client.markAsRead(id, true);
    const zip = await client.downloadPackage(id, 'always');
    expect(Array.from(zip.bytes.slice(0, 2))).toEqual([0x50, 0x4b]);
    const pdf = await client.render(id, 'pdf');
    expect(new TextDecoder().decode(pdf.bytes.slice(0, 4))).toBe('%PDF');
  }, LONG * 2);

  test('the last outgoing invoice and the next number come from the sent invoice', async () => {
    const answer = await lastAndNext(client, sender.id, 'invoice');
    expect(answer.last?.number).toBe(number);
    expect(answer.nextNumber).toBe(`AGT-${run}-0002`);
  }, LONG);

  test('a credit note referencing the invoice is accepted', async () => {
    const cn = `AGT-${run}-CN1`;
    const document = buildDocument('creditNote', {}, {
      number: cn, buyerName: sender.name, buyerStreet: String(sender.address ?? 'Street 1'), buyerCity: String(sender.city ?? 'Brussels'),
      buyerPostalCode: String(sender.postalCode ?? '1000'), buyerCountry: String(sender.country ?? 'BE'),
      line: ['name=agentio sandbox refund,quantity=1,price=10.00,vat=21'], invoiceRef: [number],
    }, []);
    const answer = await client.send(sender.id, { recipient: address, documentType: 'creditNote', document }, defaultIdempotencyKey(sender.id, 'creditNote', cn));
    created.documents.push(String(answer.id));
    expect(String(answer.id)).toStartWith('doc_');
    let incoming: ApiObject | undefined;
    for (let i = 0; i < 30 && !incoming; i++) {
      const page = await client.listDocuments({ companyId: sender.id, direction: 'incoming', type: 'creditNote', search: cn, limit: 50 });
      incoming = page.documents.find((d) => (d.parsed as ApiObject | undefined)?.creditNoteNumber === cn) as ApiObject | undefined;
      if (!incoming) await Bun.sleep(3000);
    }
    expect(incoming).toBeDefined();
    created.documents.push(String(required(incoming).id));
  }, LONG * 2);

  test('labels, customers and webhooks round-trip and are removed', async () => {
    const label = await client.request('POST', client.collection('labels'), { body: { name: `agentio ${run}`, colorHex: '#2563EB' } });
    const labelId = String((label.label as ApiObject).id);
    created.labels.push(labelId);
    await client.labelDocument(sentId, labelId, true);
    await client.labelDocument(sentId, labelId, false);
    const customer = await client.request('POST', client.collection('customers'), { body: { name: `agentio customer ${run}`, vatNumber: sender.vatNumber, address: 'Rue 1', city: 'Brussels', postalCode: '1000', country: 'BE', peppolAddresses: [address] } });
    created.customers.push(String((customer.customer as ApiObject).id));
    const webhook = await client.request('POST', client.collection('webhooks'), { body: { url: 'https://example.com/agentio-test', companyId: sender.id } });
    created.webhooks.push(String((webhook.webhook as ApiObject).id));
    for (const [name, ids] of [['labels', created.labels], ['customers', created.customers], ['webhooks', created.webhooks]] as const) {
      for (const id of [...ids]) {
        await client.request('DELETE', client.collection(name, id));
        ids.splice(ids.indexOf(id), 1);
      }
    }
  }, LONG);

  test('the test documents are deleted, and the sending company is untouched', async () => {
    const before = await client.getCompany(sender.id);
    for (const id of [...created.documents]) {
      await client.deleteDocument(id);
      created.documents.splice(created.documents.indexOf(id), 1);
    }
    const after = await client.getCompany(sender.id);
    expect(after).toEqual(before);
    expect(after.isVerified).toBe(true);
  }, LONG);
});
