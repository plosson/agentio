import type { Command } from 'commander';
import { homedir } from 'node:os';
import { format } from 'node:util';

/** Replace $HOME prefix with `~` for display. */
export function abbrHome(p: string, home: string = homedir()): string {
  if (p === home) return '~';
  if (p.startsWith(`${home}/`)) return `~${p.slice(home.length)}`;
  return p;
}

/**
 * Make console.error and console.warn print in bold on a terminal, and as
 * plain text elsewhere or with NO_COLOR. Bun prints them in red (or yellow),
 * but agentio's stderr also carries progress and instructions ("Waiting for
 * approval…"), which then look like errors.
 */
export function boldStderr(
  stream: { write(text: string): unknown; isTTY?: boolean } = process.stderr,
  env: Record<string, string | undefined> = process.env,
): void {
  const bold = stream.isTTY === true && !env.NO_COLOR;
  const write = (...args: unknown[]): void => {
    const text = format(...args);
    stream.write(`${bold && text !== '' ? `\x1b[1m${text}\x1b[22m` : text}\n`);
  };
  console.error = write;
  console.warn = write;
}

/**
 * Send console.log and console.info through the stdout stream. Bun's own
 * console.log cuts a write over 64 KiB short at a pipe once process.stdout
 * has been read, which @inquirer/core does on import, so `agentio docs | …`
 * or a long document piped to another program lost all but 65,536 bytes.
 */
export function logThroughStdout(stream: { write(text: string): unknown } = process.stdout): void {
  const write = (...args: unknown[]): void => {
    stream.write(`${format(...args)}\n`);
  };
  console.log = write;
  console.info = write;
}

/** Version of the `--json` output format; every printed object carries it as `v`. */
export const JSON_OUTPUT_VERSION = 1;

/** What an event command prints, one JSON object per line, by role. */
export interface JsonEvents {
  /** Shown while the command waits, e.g. a code to approve. */
  progress: string[];
  /** Final events of a success. When absent, exiting 0 is the success. */
  success?: string[];
  /** Final events of a failure (besides exiting non-zero). */
  failure?: string[];
}

/** Commands whose `--json` is an output switch, and the events of those that stream. */
const JSON_COMMANDS = new WeakMap<Command, JsonEvents | null>();
let jsonMode = false;

/**
 * Add `--json` to a command whose output programs read. Only commands added
 * here switch errors to JSON, so a service's own `--json [file]` input option
 * never does. `events` declares a command that prints one event per line.
 */
export function addJsonOption(cmd: Command, description = 'Output JSON for programs to read', events?: JsonEvents): Command {
  if (events && events.progress.length === 0) throw new Error('An event command needs at least one progress event');
  const frozen = (list: string[]) => Object.freeze([...list]) as string[];
  JSON_COMMANDS.set(cmd, events ? Object.freeze({ progress: frozen(events.progress), ...(events.success ? { success: frozen(events.success) } : {}), ...(events.failure ? { failure: frozen(events.failure) } : {}) }) : null);
  return cmd.option('--json', description);
}

/** Whether `cmd` prints JSON, events, or text for people. */
export function outputOf(cmd: Command): { output: 'json' | 'text' | 'events'; events?: JsonEvents } {
  if (!JSON_COMMANDS.has(cmd)) return { output: 'text' };
  const events = JSON_COMMANDS.get(cmd);
  return events ? { output: 'events', events } : { output: 'json' };
}

/**
 * Turn on JSON mode when `cmd` was added through `addJsonOption` and `--json`
 * was passed. Stdout then carries only what `writeJson` writes: any other log,
 * from the command or the code under it, goes to stderr.
 */
export function enterJsonMode(cmd: Command): void {
  if (!JSON_COMMANDS.has(cmd) || cmd.opts().json !== true) return;
  jsonMode = true;
  console.log = console.error;
  console.info = console.error;
}

export function isJsonMode(): boolean {
  return jsonMode;
}

/** Write JSON text to stdout, bypassing console.log, which JSON mode sends to stderr. */
export function writeJson(value: unknown, space?: number): void {
  process.stdout.write(`${JSON.stringify(value, null, space)}\n`);
}

/** Print one JSON object on its own line of stdout, tagged with the output version. */
export function printJson(object: Record<string, unknown>): void {
  writeJson({ v: JSON_OUTPUT_VERSION, ...object });
}
