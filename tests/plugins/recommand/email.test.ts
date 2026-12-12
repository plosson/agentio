import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withTempVault } from '../../helpers/vault';
import { fakeRecommand, PLAYGROUND_KEY, SECRET } from './fake-recommand';

const fake = fakeRecommand();
const vault = withTempVault('agentio-recommand-email-', () => ({
  config: { profiles: { recommand: [{ name: 'sandbox' }] } } as never,
  credentials: { recommand: { sandbox: { url: fake.url, apiKey: PLAYGROUND_KEY, apiSecret: SECRET, environment: 'test-network', defaultCompanyId: 'c_1' } } } as never,
}));

async function agentio(args: string[], stdin = '') {
  const proc = Bun.spawn(['bun', 'run', 'src/index.ts', ...args], { stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe', env: { ...vault.env(), NO_COLOR: '1' } });
  const timer = setTimeout(() => proc.kill(), 30_000);
  const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  clearTimeout(timer);
  return { exitCode, stdout, stderr };
}

const dir = mkdtempSync(join(tmpdir(), 'recommand-email-'));
const HTML = '<p>Dear customer,</p>\n<p>Your invoice is attached.</p>\n';
const htmlFile = join(dir, 'mail.html');
await Bun.write(htmlFile, HTML);
const invoiceFile = join(dir, 'invoice.json');
await Bun.write(invoiceFile, JSON.stringify({ invoiceNumber: 'INV-D1', buyer: { name: 'B', street: 'S 1', city: 'C', postalZone: '1000', country: 'BE' }, lines: [{ name: 'X', quantity: '1', netPriceAmount: '10', vat: { percentage: '21' } }] }));
const documentFile = join(dir, 'response.json');
await Bun.write(documentFile, JSON.stringify({ id: 'RES-1' }));

const BUYER = ['--buyer-name', 'Noordkaai NV', '--buyer-street', 'Kaai 1', '--buyer-city', 'Antwerpen', '--buyer-postal-code', '2000', '--buyer-country', 'BE', '--line', 'name=Consulting,quantity=6,price=420.00,vat=21'];
const EMAIL = ['--to', '0208:0477889997', '--email-to', 'ap@example.com'];
const COMMANDS: Record<string, string[]> = {
  invoice: ['recommand', 'send', 'invoice', '--number', 'INV-1', ...BUYER],
  'credit-note': ['recommand', 'send', 'credit-note', '--number', 'CN-1', '--invoice-ref', 'INV-1', ...BUYER],
  'document (invoice)': ['recommand', 'send', 'document', '--type', 'invoice', '--body', invoiceFile],
  'document (invoiceResponse)': ['recommand', 'send', 'document', '--type', 'invoiceResponse', '--body', documentFile],
};

const sentEmail = () => {
  const sends = fake.seen.filter((r) => r.url.endsWith('/send'));
  expect(sends).toHaveLength(1);
  return JSON.parse(sends[0].body).email;
};

for (const [name, base] of Object.entries(COMMANDS)) {
  describe(`send ${name}`, () => {
    const run = (extra: string[], stdin = '') => agentio([...base, ...EMAIL, ...extra, '--profile', 'sandbox'], stdin);

    test('--email-html-body sends the inline HTML, and --email-reply-to the reply address', async () => {
      const r = await run(['--email-html-body', '<b>Hello</b>', '--email-reply-to', 'billing@example.com', '--email-subject', 'Invoice INV-1']);
      expect(r.stderr).not.toContain('error');
      expect(r.exitCode).toBe(0);
      expect(sentEmail()).toEqual({ to: ['ap@example.com'], when: 'on_peppol_failure', subject: 'Invoice INV-1', htmlBody: '<b>Hello</b>', replyTo: 'billing@example.com' });
    });

    test('--email-html-body-file reads multi-line HTML from a file, without the trailing newline', async () => {
      const r = await run(['--email-html-body-file', htmlFile]);
      expect(r.exitCode).toBe(0);
      expect(sentEmail()).toEqual({ to: ['ap@example.com'], when: 'on_peppol_failure', htmlBody: HTML.slice(0, -1) });
    });

    test('--email-html-body-file - reads the HTML from stdin', async () => {
      const r = await run(['--email-html-body-file', '-'], HTML);
      expect(r.exitCode).toBe(0);
      expect(sentEmail().htmlBody).toBe(HTML.slice(0, -1));
    });

    test('inline HTML and a file together are refused before anything is sent', async () => {
      const r = await run(['--email-html-body', '<b>x</b>', '--email-html-body-file', htmlFile]);
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr).toContain('Cannot use both --email-html-body and --email-html-body-file');
      expect(fake.seen.filter((s) => s.url.endsWith('/send'))).toEqual([]);
    });

    test('a missing file is refused, naming the flag', async () => {
      const r = await run(['--email-html-body-file', join(dir, 'missing.html')]);
      expect(r.exitCode).not.toBe(0);
      expect(r.stderr).toContain('--email-html-body-file: no file at');
      expect(fake.seen.filter((s) => s.url.endsWith('/send'))).toEqual([]);
    });

    test('an invalid reply address is refused', async () => {
      const r = await run(['--email-reply-to', 'not-an-address']);
      expect(r.exitCode).not.toBe(0);
      expect(fake.seen.filter((s) => s.url.endsWith('/send'))).toEqual([]);
    });

    test('the new email flags need --email-to', async () => {
      for (const extra of [['--email-html-body', '<b>x</b>'], ['--email-html-body-file', htmlFile], ['--email-reply-to', 'billing@example.com']]) {
        const r = await agentio([...base, '--to', '0208:0477889997', ...extra, '--profile', 'sandbox']);
        expect(r.exitCode).not.toBe(0);
        expect(r.stderr).toContain('need --email-to');
      }
      expect(fake.seen.filter((s) => s.url.endsWith('/send'))).toEqual([]);
    });
  });
}

test('--email-html-body-file - cannot share stdin with --document - or --body -', async () => {
  const a = await agentio(['recommand', 'send', 'invoice', '--number', 'INV-1', '--document', '-', ...EMAIL, '--email-html-body-file', '-', '--profile', 'sandbox'], '{}');
  expect(a.exitCode).not.toBe(0);
  expect(a.stderr).toContain('cannot both read stdin');
  const b = await agentio(['recommand', 'send', 'document', '--type', 'invoiceResponse', '--body', '-', ...EMAIL, '--email-html-body-file', '-', '--profile', 'sandbox'], '{}');
  expect(b.exitCode).not.toBe(0);
  expect(b.stderr).toContain('cannot both read stdin');
});

test('help lists the new flags on every send command', async () => {
  for (const cmd of ['invoice', 'credit-note', 'document']) {
    const r = await agentio(['recommand', 'send', cmd, '--help']);
    expect(r.exitCode).toBe(0);
    for (const flag of ['--email-html-body <html>', '--email-html-body-file <path>', '--email-reply-to <address>']) expect(r.stdout).toContain(flag);
  }
});
