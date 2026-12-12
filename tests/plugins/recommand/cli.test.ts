import { describe, expect, test } from 'bun:test';
import { withTempVault } from '../../helpers/vault';
import { fakeRecommand, LIVE_KEY, PLAYGROUND_KEY, SECRET } from './fake-recommand';

const fake = fakeRecommand();

const creds = (apiKey: string, environment: string) => ({ url: fake.url, apiKey, apiSecret: SECRET, environment, defaultCompanyId: 'c_1' });
const vault = withTempVault('agentio-recommand-cli-', () => ({
  config: { profiles: { recommand: [{ name: 'prod' }, { name: 'sandbox' }, { name: 'locked', readOnly: true }] } } as never,
  credentials: { recommand: { prod: creds(LIVE_KEY, 'live'), sandbox: creds(PLAYGROUND_KEY, 'test-network'), locked: creds(LIVE_KEY, 'live') } } as never,
}));

async function agentio(args: string[]) {
  const proc = Bun.spawn(['bun', 'run', 'src/index.ts', ...args], { stdin: new Blob(['']), stdout: 'pipe', stderr: 'pipe', env: { ...vault.env(), NO_COLOR: '1' } });
  const timer = setTimeout(() => proc.kill(), 30_000);
  const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  clearTimeout(timer);
  expect(stdout + stderr).not.toContain(SECRET);
  return { exitCode, stdout, stderr };
}

const INVOICE = ['--to', '0208:0477889997', '--buyer-name', 'Noordkaai NV', '--buyer-street', 'Kaai 1', '--buyer-city', 'Antwerpen',
  '--buyer-postal-code', '2000', '--buyer-country', 'BE', '--line', 'name=Consulting, December,quantity=6,price=420.00,vat=21'];
const sends = () => fake.seen.filter((r) => r.url.endsWith('/send'));

describe('send invoice', () => {
  test('--number is required', async () => {
    const r = await agentio(['recommand', 'send', 'invoice', '--profile', 'sandbox', ...INVOICE]);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toContain('--number');
    expect(sends()).toEqual([]);
  });

  test('a live team refuses to send without --yes, and nothing is sent', async () => {
    const r = await agentio(['recommand', 'send', 'invoice', '--profile', 'prod', '--number', 'INV-1', ...INVOICE]);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toContain('--yes');
    expect(sends()).toEqual([]);
  });

  test('with --yes on live, the invoice goes out with its idempotency key and Basic auth', async () => {
    const r = await agentio(['recommand', 'send', 'invoice', '--profile', 'prod', '--number', 'INV-1', ...INVOICE, '--yes', '--json']);
    expect(r.exitCode).toBe(0);
    const [request] = sends();
    expect(request.url).toBe('/api/v1/c_1/send');
    expect(request.idempotencyKey).toBe('"agentio:c_1:invoice:INV-1"');
    expect(request.authorization).toStartWith('Basic ');
    const body = JSON.parse(request.body);
    expect(body).toMatchObject({ recipient: '0208:0477889997', documentType: 'invoice', document: { invoiceNumber: 'INV-1', buyer: { name: 'Noordkaai NV', country: 'BE' } } });
    expect(body.document.lines[0]).toMatchObject({ name: 'Consulting, December', quantity: '6', netPriceAmount: '420.00' });
  });

  test('a Test Network playground sends without --yes', async () => {
    const r = await agentio(['recommand', 'send', 'invoice', '--profile', 'sandbox', '--number', 'INV-2', ...INVOICE]);
    expect(r.exitCode).toBe(0);
    expect(sends()).toHaveLength(1);
  });

  test('--dry-run generates and sends nothing, even on live without --yes', async () => {
    const r = await agentio(['recommand', 'send', 'invoice', '--profile', 'prod', '--number', 'INV-3', ...INVOICE, '--dry-run']);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('<Invoice/>');
    expect(sends()).toEqual([]);
  });

  test('a read-only profile refuses before contacting Recommand', async () => {
    const r = await agentio(['recommand', 'send', 'invoice', '--profile', 'locked', '--number', 'INV-4', ...INVOICE, '--yes']);
    expect(r.exitCode).not.toBe(0);
    expect(fake.seen).toEqual([]);
  });
});

describe('deleting', () => {
  test('documents delete needs --yes on live, not in a playground', async () => {
    expect((await agentio(['recommand', 'documents', 'delete', 'doc_1', '--profile', 'prod'])).exitCode).not.toBe(0);
    expect(fake.seen.filter((r) => r.method === 'DELETE')).toEqual([]);
    expect((await agentio(['recommand', 'documents', 'delete', 'doc_1', '--profile', 'sandbox'])).exitCode).toBe(0);
    expect((await agentio(['recommand', 'documents', 'delete', 'doc_1', '--profile', 'prod', '--yes'])).exitCode).toBe(0);
    expect(fake.seen.filter((r) => r.method === 'DELETE')).toHaveLength(2);
  });
});

describe('documents last and next-number', () => {
  test('the newest outgoing invoice is found across pages and its number goes up by one', async () => {
    fake.state.documents = Array.from({ length: 250 }, (_, i) => ({
      id: `doc_${i}`, type: 'invoice', direction: 'outgoing', receiverId: '0208:0477889997',
      createdAt: new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString(),
      parsed: { invoiceNumber: `INV-2026-${String(i + 1).padStart(4, '0')}` },
    }));
    const next = await agentio(['recommand', 'documents', 'next-number', '--profile', 'sandbox']);
    expect(next.exitCode).toBe(0);
    expect(next.stdout.trim()).toBe('INV-2026-0251');
    expect(next.stderr).toContain('INV-2026-0250');
    const last = await agentio(['recommand', 'documents', 'last', '--profile', 'sandbox', '--json']);
    expect(JSON.parse(last.stdout).document).toMatchObject({ id: 'doc_249', number: 'INV-2026-0250' });
  });

  test('with no document yet, next-number says so', async () => {
    const r = await agentio(['recommand', 'documents', 'next-number', '--profile', 'sandbox']);
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout).toBe('');
  });
});

test('webhook secrets are masked', async () => {
  const r = await agentio(['recommand', 'webhooks', 'list', '--profile', 'sandbox', '--json']);
  expect(r.exitCode).toBe(0);
  expect(r.stdout).not.toContain('whsec_VERY_SECRET');
  expect(r.stdout).toContain('********');
});
