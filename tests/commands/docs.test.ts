import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Argument, Command, Option } from 'commander';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderDocs } from '../../src/commands/docs';
import { createProgram } from '../../src/cli';
import { CliError } from '../../src/utils/errors';
import { addJsonOption } from '../../src/utils/output';
import { DEFAULT_PLUGIN_REGISTRY, findServicePlugin } from '../../src/plugins/registry';

function fixture(): Command {
  const program = new Command('agentio').version('9.9.9');
  const svc = program.command('svc').description('A service');
  svc
    .command('get')
    .description('Get one')
    .argument('<id>', 'Item id')
    .option('--limit <n>', 'Max results', '10')
    .option('--label <label>', 'Filter (repeatable)', (v: string, acc: string[]) => [...acc, v], [])
    .option('--empty <x>', 'Empty default', '')
    .option('--flag', 'A switch', false);
  svc.command('list').description('List all');
  svc
    .command('swap')
    .description('Every kind of parameter')
    .addArgument(new Argument('<mode>', 'How').choices(['fast', 'slow']))
    .argument('[extra...]', 'More inputs')
    .requiredOption('-o, --output <file>', 'Where to save')
    .option('--source <file>', 'Input file')
    .addOption(new Option('--size <size>', 'Size').choices(['s', 'm', 'l']).default('m'))
    .option('--title [text]', 'Optional value')
    .option('--tag <tags...>', 'Several values')
    .option('--no-dax', 'Turn off Dax')
    .addOption(new Option('--level <n>', 'Required with a default').makeOptionMandatory().default('3'));
  program.command('status').description('Show status').option('--json', 'JSON');
  program.command('docs', { hidden: true }).description('Docs');
  svc.command('profile').command('list').description('List profiles');
  svc.command('channels').command('list').description('Nested');
  addJsonOption(program.command('login').argument('<hub-url>', 'Hub'), 'events', { progress: ['code'], success: ['approved'], failure: ['denied'] });
  return program;
}

describe('docs', () => {
  test('markdown is the default and prints the defaults Bun prints, empty arrays included', () => {
    const out = renderDocs(fixture(), {});
    expect(out).toBe(renderDocs(fixture(), { format: 'markdown' }));
    expect(out).toBe(
      [
        '# agentio CLI v9.9.9',
        '',
        '## agentio svc get <id>',
        'Get one',
        '--limit <n>: Max results (default: 10)',
        '--label <label>: Filter (repeatable) (default: )',
        '--empty <x>: Empty default',
        '--flag: A switch (default: false)',
        '',
        '## agentio svc list',
        'List all',
        '',
        '## agentio svc swap <mode> [extra...]',
        'Every kind of parameter',
        '-o, --output <file>: Where to save (required)',
        '--source <file>: Input file',
        '--size <size>: Size (one of: s, m, l) (default: m)',
        '--title [text]: Optional value',
        '--tag <tags...>: Several values',
        '--no-dax: Turn off Dax',
        '--level <n>: Required with a default (required) (default: 3)',
        '',
        '## agentio svc channels list',
        'Nested',
        '',
        '## agentio login <hub-url>',
        '--json: events',
      ].join('\n'),
    );
  });

  test('json carries the same commands, with defaults as the text markdown shows', () => {
    const parsed = JSON.parse(renderDocs(fixture(), { format: 'json' }));
    expect(parsed.version).toBe('9.9.9');
    expect(parsed.commands.map((c: { command: string }) => c.command)).toEqual([
      'agentio svc get',
      'agentio svc list',
      'agentio svc swap',
      'agentio svc profile list',
      'agentio svc channels list',
      'agentio status',
      'agentio login',
    ]);
    expect(parsed.commands[0]).toEqual({
      command: 'agentio svc get',
      description: 'Get one',
      group: 'service',
      output: 'text',
      arguments: ['<id>'],
      argumentDetails: [{ name: 'id', description: 'Item id', required: true }],
      options: [
        { flags: '--limit <n>', description: 'Max results', defaultValue: '10', long: '--limit', takesValue: 'required', valueName: 'n' },
        { flags: '--label <label>', description: 'Filter (repeatable)', defaultValue: '', long: '--label', repeatable: true, takesValue: 'required', valueName: 'label' },
        { flags: '--empty <x>', description: 'Empty default', long: '--empty', takesValue: 'required', valueName: 'x' },
        { flags: '--flag', description: 'A switch', defaultValue: 'false', long: '--flag' },
      ],
    });
  });

  test('json says which parameters are required, what values they take, and which repeat or negate', () => {
    const swap = JSON.parse(renderDocs(fixture(), { format: 'json' })).commands.find((c: { command: string }) => c.command === 'agentio svc swap');
    expect(swap.arguments).toEqual(['<mode>', '[extra...]']);
    expect(swap.argumentDetails).toEqual([
      { name: 'mode', description: 'How', required: true, choices: ['fast', 'slow'] },
      { name: 'extra', description: 'More inputs', required: false, variadic: true },
    ]);
    expect(swap.options).toEqual([
      { flags: '-o, --output <file>', description: 'Where to save', long: '--output', short: '-o', takesValue: 'required', valueName: 'file', required: true },
      { flags: '--source <file>', description: 'Input file', long: '--source', takesValue: 'required', valueName: 'file' },
      { flags: '--size <size>', description: 'Size', defaultValue: 'm', long: '--size', takesValue: 'required', valueName: 'size', choices: ['s', 'm', 'l'] },
      { flags: '--title [text]', description: 'Optional value', long: '--title', takesValue: 'optional', valueName: 'text' },
      { flags: '--tag <tags...>', description: 'Several values', long: '--tag', takesValue: 'required', valueName: 'tags', variadic: true },
      { flags: '--no-dax', description: 'Turn off Dax', long: '--no-dax', negates: true },
      { flags: '--level <n>', description: 'Required with a default', defaultValue: '3', long: '--level', takesValue: 'required', valueName: 'n', required: true },
    ]);
  });

  test('markdown marks required options and lists allowed values, so a reader knows what must be given', () => {
    const md = renderDocs(fixture(), { service: ['svc'] });
    expect(md).toContain('-o, --output <file>: Where to save (required)');
    expect(md).toContain('--size <size>: Size (one of: s, m, l) (default: m)');
    expect(md).toContain('--level <n>: Required with a default (required) (default: 3)');
    expect(md).toContain('--source <file>: Input file\n');
    expect(md).toContain('## agentio svc swap <mode> [extra...]');
  });

  test('--service selects excluded commands too, and an empty name selects nothing', () => {
    expect(renderDocs(fixture(), { service: ['status'] })).toContain('## agentio status\nShow status\n--json: JSON');
    expect(renderDocs(fixture(), {})).not.toContain('agentio status');
    expect(renderDocs(fixture(), { service: [''] })).toBe('# agentio CLI v9.9.9');
    expect(JSON.parse(renderDocs(fixture(), { service: [''], format: 'json' })).commands).toEqual([]);
  });

  test('an unknown format is refused, not silently rendered as markdown', () => {
    for (const format of ['xml', 'JSON', ' json', '']) {
      let thrown: unknown;
      try {
        renderDocs(fixture(), { format });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(CliError);
      expect(thrown).toMatchObject({ code: 'INVALID_PARAMS', message: `Unknown format: ${format}`, suggestion: 'Use --format markdown or --format json' });
    }
  });
});

describe('docs json contract', () => {
  test('json lists every command, with output, group and the error codes', () => {
    const doc = JSON.parse(renderDocs(fixture(), { format: 'json' }));
    expect(doc.formatVersion).toBe(1);
    expect(doc.errors.AUTH_FAILED).toBe(2);
    expect(Object.keys(doc.errors)).toContain('UNKNOWN_ERROR');
    const by = Object.fromEntries(doc.commands.map((c: { command: string }) => [c.command, c]));
    // Markdown leaves these out; JSON does not.
    expect(by['agentio status']).toMatchObject({ group: 'meta', output: 'text' });
    expect(by['agentio svc profile list']).toMatchObject({ group: 'profile' });
    expect(by['agentio svc channels list']).toMatchObject({ group: 'service' });
    expect(by['agentio login']).toMatchObject({ group: 'meta', output: 'events', events: { progress: ['code'], success: ['approved'], failure: ['denied'] } });
    expect(by['agentio svc get'].events).toBeUndefined();
  });

  test('--service still filters the json, and markdown keeps its filter', () => {
    const doc = JSON.parse(renderDocs(fixture(), { format: 'json', service: ['svc'] }));
    expect(doc.commands.every((c: { command: string }) => c.command.startsWith('agentio svc '))).toBe(true);
    const md = renderDocs(fixture(), {});
    expect(md).not.toContain('## agentio status');
    expect(md).not.toContain('profile list');
    expect(md).toContain('## agentio login <hub-url>');
  });
});

describe('docs through a pipe', () => {
  // Bun cut a console.log over 64 KiB short at an OS pipe once process.stdout
  // had been read, which @inquirer/core does on import: `agentio docs | …` got 65,536 bytes.
  // Bun.spawn's own stdout pipe never showed it, so a shell makes the pipe.
  let home: string;
  beforeAll(async () => { home = await mkdtemp(join(tmpdir(), 'agentio-docs-pipe-')); });
  afterAll(async () => { await rm(home, { recursive: true, force: true }); });

  async function sh(script: string): Promise<{ code: number; stdout: string }> {
    const proc = Bun.spawn(['sh', '-c', script], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
      env: { ...process.env, HOME: home, AGENTIO_HOME: home, AGENTIO_NO_AUTO_UPDATE: '1', AGENTIO_TOKEN: '' },
    });
    const stdout = await new Response(proc.stdout).text();
    return { code: await proc.exited, stdout };
  }

  for (const format of ['json', 'markdown']) {
    test(`--format ${format} piped to a slow reader is the same as written to a file`, async () => {
      const file = join(home, `docs.${format}`);
      const cli = `bun run src/index.ts docs --format ${format}`;
      const piped = await sh(`${cli} | (sleep 1; cat)`);
      const direct = await sh(`${cli} > '${file}' && cat '${file}'`);
      expect(piped.code).toBe(0);
      expect(direct.stdout.length).toBeGreaterThan(65536);
      expect(piped.stdout.length).toBe(direct.stdout.length);
      expect(piped.stdout).toBe(direct.stdout);
      if (format === 'json') expect(JSON.parse(piped.stdout).commands.length).toBeGreaterThan(100);
    });
  }
});

describe('docs json of the real CLI', () => {
  const doc = JSON.parse(renderDocs(createProgram(DEFAULT_PLUGIN_REGISTRY), { format: 'json' }));
  const by = Object.fromEntries(doc.commands.map((c: { command: string }) => [c.command, c]));

  test('every command has a group and an output; events only on event commands', () => {
    for (const c of doc.commands) {
      expect(['service', 'profile', 'meta']).toContain(c.group);
      expect(['json', 'text', 'events']).toContain(c.output);
      expect(c.events !== undefined).toBe(c.output === 'events');
    }
  });

  test('the event commands declare what they print', () => {
    expect(by['agentio login'].events).toEqual({ progress: ['code'], success: ['approved'], failure: ['denied', 'expired', 'error'] });
    expect(by['agentio whatsapp profile add'].events).toEqual({ progress: ['qr', 'code'], success: ['paired'], failure: ['expired', 'error'] });
    expect(by['agentio kite profile add'].events).toEqual({ progress: ['code'], failure: ['error'] });
    expect(by['agentio daemon start'].events).toEqual({ progress: ['listening'], success: ['stopped'], failure: ['error'] });
  });

  test('an input --json [file] is not JSON output', () => {
    expect(by['agentio slack send'].output).toBe('text');
  });

  test('options given several times are marked repeatable; single ones are not', () => {
    const opt = (command: string, long: string) => by[command].options.find((o: { long?: string }) => o.long === long);
    expect(opt('agentio gmail send', '--to')).toMatchObject({ repeatable: true });
    expect(opt('agentio jev choice', '--option')).toMatchObject({ repeatable: true });
    expect(opt('agentio login', '--scope')).toMatchObject({ repeatable: true });
    expect(opt('agentio memory search', '--group')).toMatchObject({ repeatable: true });
    expect(opt('agentio elastic search', '--sort')).toMatchObject({ repeatable: true });
    expect(opt('agentio falco invoices create', '--line')).toMatchObject({ repeatable: true });
    expect(opt('agentio gmail list', '--limit').repeatable).toBeUndefined();
    expect(doc.commands.flatMap((c: { options: { repeatable?: boolean }[] }) => c.options).filter((o: { repeatable?: boolean }) => o.repeatable).length).toBe(42);
    // a comma-split single value (`docs --service a,b`) is not a collector, wherever it appears
    expect(doc.commands.flatMap((c: { options: { long?: string; repeatable?: boolean }[] }) => c.options).filter((o: { long?: string; repeatable?: boolean }) => o.long === '--service' && o.repeatable)).toEqual([]);
  });

  test('nested and profile commands are grouped by their service', () => {
    expect(by['agentio slack channels list'].group).toBe('service');
    expect(by['agentio gmail profile list'].group).toBe('profile');
    expect(by['agentio vault status'].group).toBe('meta');
    expect(by['agentio claude ask'].group).toBe('service');
  });

  test('every top-level command that is not a registered service is meta', () => {
    for (const c of doc.commands) {
      const top = c.command.split(' ')[1];
      if (!findServicePlugin(top)) expect({ command: c.command, group: c.group }).toEqual({ command: c.command, group: 'meta' });
    }
  });
});
