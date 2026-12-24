import { required } from '../../src/utils/required';
import { describe, expect, it, test } from 'bun:test';
import { Command } from 'commander';
import { addJsonOption } from '../../src/utils/output';
import { addExamples, collectCommands, getExamples } from '../../src/utils/command-tree';

describe('command-tree', () => {
  it('collectCommands walks nested subcommands and returns leaf commands', () => {
    const program = new Command('root');
    const svc = program.command('svc').description('a service');
    svc.command('do <thing>').description('do a thing').action(() => {});

    const commands = collectCommands(program, 'root');
    const paths = commands.map((c) => c.fullPath);

    expect(paths).toContain('root svc do');
  });

  it('addExamples stores the text in a side-table accessible via getExamples', () => {
    const cmd = new Command('demo').action(() => {});
    addExamples(
      cmd,
      `Examples:

  # demo it
  agentio demo`,
    );

    const text = getExamples(cmd);
    expect(text).toContain('# demo it');
    expect(text).toContain('agentio demo');
  });

  it('addExamples also registers the text with Commander so it appears in helpInformation', () => {
    const cmd = new Command('demo').action(() => {});
    addExamples(cmd, 'Examples:\n\n  # x\n  agentio demo');

    const help = cmd.helpInformation();
    expect(help).toContain('Examples:');
    expect(help).toContain('agentio demo');
  });

  it('getExamples returns undefined when no examples were registered', () => {
    const cmd = new Command('demo').action(() => {});
    expect(getExamples(cmd)).toBeUndefined();
  });

  it('each command carries its output kind and events', () => {
    const program = new Command('agentio');
    const svc = program.command('svc');
    addJsonOption(svc.command('list'));
    svc.command('send').option('--json [file]', 'Block Kit input');
    addJsonOption(program.command('login'), 'events', { progress: ['code'], success: ['approved'] });
    const byPath = Object.fromEntries(collectCommands(program, 'agentio').map((c) => [c.fullPath, c]));
    expect(byPath['agentio svc list'].output).toBe('json');
    expect(byPath['agentio svc send'].output).toBe('text');
    expect(byPath['agentio login'].output).toBe('events');
    expect(byPath['agentio login'].events).toEqual({ progress: ['code'], success: ['approved'] });
    expect(byPath['agentio svc list'].events).toBeUndefined();
  });
  test('options whose parser collects values are repeatable; others are not', () => {
    const program = new Command('agentio');
    program.command('svc').command('go')
      .option('--to <email>', 'collector with a default', (v: string, acc: string[]) => [...acc, v], [])
      .option('--group <id>', 'collector without a default', (v: string, prev: string[] = []) => [...prev, v])
      .option('--limit <n>', 'number parser', (v: string) => parseInt(v, 10), 10)
      .option('--mode <m>', 'validator', (v: string) => { if (v !== 'a') throw new Error('bad'); return v; })
      .option('--plain <p>', 'no parser')
      .option('--tags <t...>', 'variadic')
      .option('--names <list>', 'comma splitter', (v: string) => v.split(','))
      .option('--odd <v>', 'throws a non-Error', () => { throw 'nope'; })
      .option('--flag', 'switch');
    const go = required(collectCommands(program, 'agentio').find((c) => c.fullPath === 'agentio svc go'));
    const repeatable = Object.fromEntries(go.options.map((o) => [o.long, o.repeatable]));
    expect(repeatable).toEqual({ '--to': true, '--group': true, '--limit': false, '--mode': false, '--plain': false, '--tags': false, '--names': false, '--odd': false, '--flag': false });
  });
});
