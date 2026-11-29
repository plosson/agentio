import { Command, type Option } from 'commander';
import { outputOf, type JsonEvents } from './output';

export interface OptionInfo {
  flags: string;
  description: string;
  defaultValue?: unknown;
  long?: string;
  short?: string;
  /** Whether the option takes a value: never (a switch), always, or optionally. */
  takesValue: 'none' | 'required' | 'optional';
  /** The value's placeholder, e.g. "file" for `--source <file>`. */
  valueName?: string;
  /** Must be given (Commander's requiredOption), unless it has a default. */
  required: boolean;
  /** Takes several values (`<tags...>`). */
  variadic: boolean;
  /** Given several times, collecting every value (`--to a --to b`): a Commander parser that accumulates. */
  repeatable: boolean;
  /** A `--no-…` switch that turns something off. */
  negates: boolean;
  choices?: string[];
}

export interface ArgumentInfo {
  name: string;
  description: string;
  required: boolean;
  variadic: boolean;
  choices?: string[];
}

export interface CommandInfo {
  fullPath: string;
  description: string;
  /** As usage shows them: <required>, [optional], name... for several. */
  arguments: string[];
  argumentDetails: ArgumentInfo[];
  options: OptionInfo[];
  /** json: has an output --json switch; events: streams JSON events; text: for people. */
  output: 'json' | 'text' | 'events';
  events?: JsonEvents;
  examples?: string;
}

const EXAMPLES = new WeakMap<Command, string>();

/**
 * Records `text` for `cmd` in the side-table AND patches `cmd.helpInformation`
 * so `--help` appends the block. Returns `cmd` for chaining.
 *
 * Caveat: if the same command also has a prior `cmd.addHelpText('after', ...)`
 * call, `--help` will render two trailing blocks. Delete any prior
 * `addHelpText('after', ...)` before adopting `addExamples` on a command.
 */
export function addExamples(cmd: Command, text: string): Command {
  const isFirstRegistration = !EXAMPLES.has(cmd);
  EXAMPLES.set(cmd, text);

  // Patch `helpInformation` once so the example text is appended to the
  // returned string. `outputHelp()` (used by `--help`) calls
  // `helpInformation()` internally, so this single mechanism covers both
  // interactive `--help` output and direct `helpInformation` inspection
  // (used by the gate test and `agentio skill`). Calling
  // `cmd.addHelpText('after', ...)` in addition would cause `--help` to
  // render the EXAMPLES block twice.
  if (isFirstRegistration) {
    const original = cmd.helpInformation.bind(cmd);
    cmd.helpInformation = function patchedHelpInformation(
      ...args: Parameters<typeof original>
    ): string {
      const base = original(...args);
      const examples = EXAMPLES.get(cmd);
      if (!examples) return base;
      const trailingNewline = base.endsWith('\n') ? '' : '\n';
      return `${base}${trailingNewline}\n${examples}\n`;
    } as typeof cmd.helpInformation;
  }
  return cmd;
}

export function getExamples(cmd: Command): string | undefined {
  return EXAMPLES.get(cmd);
}

/** Whether an option collects its values: its parser returns a list that keeps earlier values when called again. */
function collectsValues(opt: Option): boolean {
  if (!(opt.required || opt.optional) || opt.variadic || typeof opt.parseArg !== 'function') return false;
  try {
    const once = opt.parseArg('x', []);
    const twice = opt.parseArg('y', once);
    return Array.isArray(once) && Array.isArray(twice) && twice.length > once.length;
  } catch {
    return false;
  }
}

export function collectCommands(cmd: Command, parentPath: string = ''): CommandInfo[] {
  const results: CommandInfo[] = [];
  const help = cmd.createHelp();
  const subcommands = help.visibleCommands(cmd).filter((c) => c.name() !== 'help');

  for (const subcmd of subcommands) {
    const fullPath = parentPath ? `${parentPath} ${subcmd.name()}` : subcmd.name();

    const visibleArgs = help.visibleArguments(subcmd);
    const args = visibleArgs.map((arg) => {
      const argName = arg.variadic ? `${arg.name()}...` : arg.name();
      return arg.required ? `<${argName}>` : `[${argName}]`;
    });
    const argumentDetails = visibleArgs.map((arg): ArgumentInfo => ({
      name: arg.name(),
      description: arg.description ?? '',
      required: arg.required,
      variadic: arg.variadic,
      ...(arg.argChoices ? { choices: [...arg.argChoices] } : {}),
    }));

    const options = help
      .visibleOptions(subcmd)
      .filter((opt) => !opt.long?.includes('help'))
      .map((opt): OptionInfo => ({
        flags: opt.flags,
        description: opt.description,
        defaultValue: opt.defaultValue,
        ...(opt.long ? { long: opt.long } : {}),
        ...(opt.short ? { short: opt.short } : {}),
        takesValue: opt.required ? 'required' : opt.optional ? 'optional' : 'none',
        ...(opt.required || opt.optional ? { valueName: /[<[]([^>\]]+?)(?:\.\.\.)?[>\]]/.exec(opt.flags)?.[1] } : {}),
        required: opt.mandatory,
        variadic: opt.variadic,
        repeatable: collectsValues(opt),
        negates: opt.negate,
        ...(opt.argChoices ? { choices: [...opt.argChoices] } : {}),
      }));

    const description = subcmd.description() || '';

    const childCommands = help.visibleCommands(subcmd).filter((c) => c.name() !== 'help');
    if (childCommands.length === 0 || options.length > 0 || args.length > 0) {
      results.push({
        fullPath,
        description,
        arguments: args,
        argumentDetails,
        options,
        ...outputOf(subcmd),
        examples: getExamples(subcmd),
      });
    }

    results.push(...collectCommands(subcmd, fullPath));
  }

  return results;
}
