import type { Command } from 'commander';
import { collectCommands, type CommandInfo } from '../utils/command-tree';
import { CliError, ERROR_CODES, exitCodeForError, handleError } from '../utils/errors';
import { findServicePlugin } from '../plugins/registry';

type DocsOption = CommandInfo['options'][number];

/** Whether the reference shows a default: Commander's value unless absent or ''. */
function shownDefault(opt: DocsOption): boolean {
  return opt.defaultValue !== undefined && opt.defaultValue !== '';
}

/** What a reader must know beyond the description: that it is required, and the values it accepts. */
export function optionNotes(opt: Pick<DocsOption, 'required' | 'choices'>): string {
  let notes = '';
  if (opt.required) notes += ' (required)';
  if (opt.choices) notes += ` (one of: ${opt.choices.join(', ')})`;
  return notes;
}

function formatOption(opt: DocsOption): string {
  let line = opt.flags;
  if (opt.description) {
    line += `: ${opt.description}`;
  }
  line += optionNotes(opt);
  if (shownDefault(opt)) {
    line += ` (default: ${opt.defaultValue})`;
  }
  return line;
}

// Commands excluded from docs output by default (utility/meta commands)
const EXCLUDED_COMMANDS = ['config', 'status', 'update', 'claude', 'docs'];

/** Bumped when the shape of the JSON changes, so readers can refuse what they do not know. */
export const DOCS_FORMAT_VERSION = 1;

/** Top-level commands that are agentio itself rather than a service. */
const META_COMMANDS = new Set(['mcp', 'config', 'daemon', 'docs', 'doctor', 'key', 'login', 'logout', 'plugin', 'profile', 'reauth', 'skill', 'status', 'update', 'usage', 'vault']);

/** service: a service's own command; profile: a service's profile subcommand; meta: agentio itself. */
function groupOf(cmd: CommandInfo): 'service' | 'profile' | 'meta' {
  const [, top, second] = cmd.fullPath.split(' ');
  if (!top || (META_COMMANDS.has(top) && !findServicePlugin(top))) return 'meta';
  return second === 'profile' ? 'profile' : 'service';
}

/** The markdown leaves out profile subcommands and utility commands; the JSON lists all but what --service filters. */
function selectCommands(program: Command, services: string[] | undefined, forMarkdown: boolean): CommandInfo[] {
  return collectCommands(program, 'agentio').filter((cmd) => {
    const service = cmd.fullPath.split(' ')[1];
    if (services && services.length > 0) return services.includes(service) && (!forMarkdown || !cmd.fullPath.includes(' profile '));
    if (!forMarkdown) return true;
    return !cmd.fullPath.includes(' profile ') && !EXCLUDED_COMMANDS.includes(service);
  });
}

function markdownDocs(version: string | undefined, commands: CommandInfo[]): string {
  const lines: string[] = [];
  lines.push(`# agentio CLI v${version}`);
  lines.push('');

  for (const cmd of commands) {
    // Header with full path and arguments
    let header = `## ${cmd.fullPath}`;
    if (cmd.arguments.length > 0) {
      header += ` ${cmd.arguments.join(' ')}`;
    }
    lines.push(header);

    // Description
    if (cmd.description) {
      lines.push(cmd.description);
    }

    // Options
    for (const opt of cmd.options) {
      lines.push(formatOption(opt));
    }

    lines.push('');
  }

  return lines.join('\n').trimEnd();
}

/** The same reference as structured data; a default is the text the Markdown shows. */
function jsonDocs(version: string | undefined, commands: CommandInfo[]): string {
  return JSON.stringify(
    {
      formatVersion: DOCS_FORMAT_VERSION,
      version,
      errors: Object.fromEntries(ERROR_CODES.map((code) => [code, exitCodeForError(code)])),
      commands: commands.map((cmd) => ({
        command: cmd.fullPath,
        description: cmd.description,
        group: groupOf(cmd),
        output: cmd.output,
        ...(cmd.events ? { events: cmd.events } : {}),
        arguments: cmd.arguments,
        // Only what is true is written, to keep the reference short.
        argumentDetails: cmd.argumentDetails.map((arg) => ({
          name: arg.name,
          description: arg.description,
          required: arg.required,
          ...(arg.variadic ? { variadic: true } : {}),
          ...(arg.choices ? { choices: arg.choices } : {}),
        })),
        options: cmd.options.map((opt) => ({
          flags: opt.flags,
          description: opt.description,
          ...(shownDefault(opt) ? { defaultValue: `${opt.defaultValue}` } : {}),
          ...(opt.long ? { long: opt.long } : {}),
          ...(opt.short ? { short: opt.short } : {}),
          ...(opt.takesValue !== 'none' ? { takesValue: opt.takesValue, valueName: opt.valueName } : {}),
          ...(opt.required ? { required: true } : {}),
          ...(opt.variadic ? { variadic: true } : {}),
          ...(opt.repeatable ? { repeatable: true } : {}),
          ...(opt.negates ? { negates: true } : {}),
          ...(opt.choices ? { choices: opt.choices } : {}),
        })),
      })),
    },
    null,
    2,
  );
}

export function renderDocs(program: Command, options: { service?: string[]; format?: string }): string {
  const format = options.format ?? 'markdown';
  if (format !== 'markdown' && format !== 'json') {
    throw new CliError('INVALID_PARAMS', `Unknown format: ${format}`, 'Use --format markdown or --format json');
  }
  const commands = selectCommands(program, options.service, format === 'markdown');
  return format === 'json' ? jsonDocs(program.version(), commands) : markdownDocs(program.version(), commands);
}

export function registerDocsCommand(program: Command): void {
  program
    .command('docs', { hidden: true })
    .description('Output CLI reference for LLMs')
    .option('--service <names>', 'Filter by service (comma-separated)', (val) => val.split(',').map((s: string) => s.trim()))
    .option('--format <format>', 'Output format: markdown or json', 'markdown')
    .action((options) => {
      try {
        console.log(renderDocs(program, options));
      } catch (error) {
        handleError(error);
      }
    });
}
