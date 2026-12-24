import { required } from '../../utils/required';
import type { Command } from 'commander';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createClientGetter } from '../../utils/client-factory';
import { addExamples } from '../../utils/command-tree';
import { CliError, handleError } from '../../utils/errors';
import { addJsonOption, printJson } from '../../utils/output';
import { enforceWriteAccess } from '../../utils/read-only';
import { ClaudeArtifactsClient, validateArtifactBaseVersion, validateArtifactEdits, validateArtifactEditOptions, validateArtifactHtml, validateArtifactTitle } from './artifacts-client';
import type { ArtifactListOptions } from './artifacts-client';
import type { ClaudeCredentials } from './types';

/** The same profile/credential resolver as every other agentio service command. */
const getClient = createClientGetter<ClaudeCredentials, ClaudeArtifactsClient>({
  service: 'claude',
  createClient: (credentials) => new ClaudeArtifactsClient(credentials),
});

interface Options {
  profile?: string;
  json?: boolean;
  query?: string;
  limit?: string;
  cursor?: string;
  all?: boolean;
  sharedOnly?: boolean;
  output?: string;
  force?: boolean;
  confirmTitle?: string;
  file?: string;
  title?: string;
  icon?: string;
  label?: string;
  baseVersion?: string;
  edits?: string;
  path?: string;
}

function run<A extends unknown[]>(fn: (...args: A) => Promise<void>): (...args: A) => Promise<void> {
  return async (...args) => { try { await fn(...args); } catch (error) { handleError(error); } };
}

function leaf(parent: Command, name: string, description: string, example: string): Command {
  return addExamples(addJsonOption(parent.command(name).description(description).option('--profile <name>', 'Profile name (optional if only one profile exists)')), `Examples:\n\n  ${example}`);
}

function pageOptions(command: Command): Command {
  return command
    .option('--limit <n>', 'Page size, 1–100', '50')
    .option('--cursor <cursor>', 'Continue from the previous next_cursor')
    .option('--all', 'Read every matching page')
    .option('--shared-only', 'Only artifacts shared with you');
}

function listOptions(options: Options, query?: string): ArtifactListOptions {
  return { query: query ?? options.query, limit: Number(options.limit), cursor: options.cursor, all: options.all, sharedOnly: options.sharedOnly };
}

function display(text: unknown): string {
  return String(text ?? '').replace(/^<(untrusted-document-[A-Za-z0-9-]+)>([\s\S]*)<\/\1>$/, '$2');
}

/** Read literal UTF-8 bytes only from an explicitly selected file or stdin. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** One line of what the service tells about an entry. It sends no author, and an update time for your own artifacts only. */
function listDetails(item: Record<string, unknown>): string {
  const rel = item.rel === 'mine' ? 'mine' : item.rel === 'shared' ? ['shared', text(item.shared_with_you)].filter(Boolean).join(' ') : undefined;
  const type = text(item.type_title) ?? text(item.kind)?.split(',')[0];
  const updated = text(item.updated_at);
  const time = updated && !Number.isNaN(Date.parse(updated)) ? `updated ${new Date(updated).toISOString().slice(0, 16).replace('T', ' ')} UTC` : undefined;
  return [rel, type && display(type), time, item.pinned === true ? 'pinned' : undefined, item.soft_deleted === true ? 'deleted' : undefined].filter(Boolean).join(' · ');
}

function printListItem(item: Record<string, unknown>): void {
  const description = text(item.description);
  const lines = [display(item.title), listDetails(item), description && display(description), text(item.slug), text(item.url)];
  console.log(lines.filter(Boolean).map((line, i) => (i ? `  ${line}` : line)).join('\n'));
}

async function readInput(path: string): Promise<string> {
  if (path === '-' && process.stdin.isTTY) throw new CliError('INVALID_PARAMS', 'Pipe input on stdin when using - as the input file');
  let data: Buffer;
  try {
    data = path === '-' ? Buffer.from(await new Response(Bun.stdin.stream()).arrayBuffer()) : await readFile(path);
  } catch {
    throw new CliError('INVALID_PARAMS', 'Cannot read the artifact input', 'Check the input file path, or use - to read stdin');
  }
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data); }
  catch { throw new CliError('INVALID_PARAMS', 'Artifact input must be valid UTF-8'); }
}

async function writableClient(options: Options, operation: string): Promise<ClaudeArtifactsClient> {
  const { client, profile } = await getClient(options.profile);
  await enforceWriteAccess('claude', profile, operation);
  return client;
}

function printWritten(result: Record<string, unknown>, json?: boolean): void {
  if (json) printJson(result);
  else console.log(JSON.stringify(result, null, 2));
}

export function registerArtifactCommands(claude: Command): void {
  const artifacts = claude.command('artifacts').description('Read, create, update and manage Claude artifacts through the hosted MCP (no model call)');
  artifacts.addHelpText('after', '\nUses normal Claude profile credentials. Sharing permissions are not exposed by the upstream MCP.\n');

  const list = async (options: Options, query?: string) => {
    const params = listOptions(options, query);
    if (params.limit === undefined || !Number.isInteger(params.limit) || params.limit < 1 || params.limit > 100) throw new CliError('INVALID_PARAMS', 'Artifact page size must be an integer from 1 to 100');
    const { client } = await getClient(options.profile);
    const result = await client.list(params);
    if (options.json) printJson(result);
    else {
      for (const item of result.artifacts) printListItem(item);
      if (!result.artifacts.length) console.log('No artifacts');
      if (result.next_cursor) console.log(`Next cursor: ${result.next_cursor}`);
      if (result.search_incomplete) console.error('The service marked this search incomplete.');
    }
  };

  pageOptions(leaf(artifacts, 'list', 'List artifacts you own and those shared with you', 'agentio claude artifacts list --all --json'))
    .option('--query <text>', 'Filter titles and descriptions')
    .action(run((options: Options) => list(options)));

  pageOptions(leaf(artifacts, 'search <query>', 'Search artifact titles and descriptions', 'agentio claude artifacts search "infra" --all --json'))
    .action(run((query: string, options: Options) => list(options, query)));

  leaf(artifacts, 'create', 'Create a private artifact from a complete HTML document', 'agentio claude artifacts create --title "Report" --file report.html --json')
    .requiredOption('--title <title>', 'Title of the new artifact')
    .requiredOption('-f, --file <file>', 'Complete HTML file, or - for stdin')
    .option('--icon <name>', 'Generic tab icon name, such as document or chart', 'document')
    .option('--label <label>', 'Version label')
    .action(run(async (options: Options) => {
      const title = validateArtifactTitle(required(options.title));
      const content = await readInput(required(options.file));
      validateArtifactHtml(content);
      const client = await writableClient(options, 'create artifacts');
      printWritten(await client.create(content, { title, icon: options.icon, label: options.label }), options.json);
    }));

  leaf(artifacts, 'update <artifact>', 'Replace an artifact\'s complete HTML using the version you read', 'agentio claude artifacts update <url> --file revised.html --base-version <version> --json')
    .requiredOption('-f, --file <file>', 'Complete HTML file, or - for stdin')
    .requiredOption('--base-version <version>', 'Version you read; a newer version is never overwritten automatically')
    .option('--title <title>', 'New title; omitted to keep the current title')
    .option('--label <label>', 'Version label')
    .action(run(async (artifact: string, options: Options) => {
      const baseVersion = validateArtifactBaseVersion(required(options.baseVersion), true);
      if (options.title !== undefined) validateArtifactTitle(options.title);
      const content = await readInput(required(options.file));
      validateArtifactHtml(content);
      const client = await writableClient(options, 'update artifacts');
      printWritten(await client.update(artifact, content, { baseVersion, title: options.title, label: options.label }), options.json);
    }));

  leaf(artifacts, 'edit <artifact>', 'Publish atomic exact-text replacements using the version you read', 'agentio claude artifacts edit <url> --edits changes.json --base-version <version> --json')
    .requiredOption('--edits <file>', 'JSON array of {old_text, new_text} replacements, or - for stdin')
    .requiredOption('--base-version <version>', 'Version you read; a newer version is never edited automatically')
    .option('--title <title>', 'New artifact title; cannot be combined with --path')
    .option('--path <path>', 'Served text file to edit in place of index.html')
    .option('--label <label>', 'Version label')
    .action(run(async (artifact: string, options: Options) => {
      const writeOptions = { baseVersion: required(options.baseVersion), title: options.title, path: options.path, label: options.label };
      validateArtifactEditOptions(writeOptions);
      const input = await readInput(required(options.edits));
      let value: unknown;
      try { value = JSON.parse(input); }
      catch { throw new CliError('INVALID_PARAMS', 'The edits input is not valid JSON'); }
      const edits = validateArtifactEdits(value);
      const client = await writableClient(options, 'edit artifacts');
      printWritten(await client.edit(artifact, edits, writeOptions), options.json);
    }));

  leaf(artifacts, 'info <artifact>', 'Read metadata and current visibility; accepts a Claude artifact URL or UUID', 'agentio claude artifacts info <url> --json')
    .action(run(async (artifact: string, options: Options) => {
      const { client } = await getClient(options.profile);
      const info = await client.info(artifact);
      if (options.json) printJson(info);
      else console.log(`${display(info.title)}\n  ID: ${info.slug}\n  Version: ${info.version}\n  Visibility: ${info.read ?? 'unknown'}\n  ${info.url ?? ''}`);
    }));

  leaf(artifacts, 'get <artifact>', 'Print the complete original HTML; --json includes metadata and html', 'agentio claude artifacts get <url> > document.html')
    .action(run(async (artifact: string, options: Options) => {
      const { client } = await getClient(options.profile);
      const { info, data } = await client.document(artifact);
      if (options.json) printJson({ ...info, html: data.toString('utf8'), bytes: data.length });
      else process.stdout.write(data);
    }));

  leaf(artifacts, 'fetch <artifact>', 'Save the complete original HTML to a file', 'agentio claude artifacts fetch <url> --output document.html --json')
    .requiredOption('-o, --output <file>', 'Destination HTML file')
    .option('--force', 'Replace an existing destination file')
    .action(run(async (artifact: string, options: Options) => {
      const { client } = await getClient(options.profile);
      const { info, data } = await client.document(artifact);
      const path = resolve(required(options.output));
      try {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, data, { flag: options.force ? 'w' : 'wx', mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new CliError('INVALID_PARAMS', 'The destination already exists', 'Choose another file, or pass --force to replace it');
        throw new CliError('CONFIG_ERROR', `Cannot save the artifact to ${path}`);
      }
      const result = { ...info, path, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
      if (options.json) printJson(result);
      else console.log(`${display(info.title)} saved to ${path} (${data.length} bytes)`);
    }));

  leaf(artifacts, 'files <artifact>', 'List the published files; HTML export downloads index.html only', 'agentio claude artifacts files <url> --json')
    .action(run(async (artifact: string, options: Options) => {
      const { client } = await getClient(options.profile);
      const result = await client.files(artifact);
      if (options.json) printJson(result);
      else console.log(JSON.stringify(result, null, 2));
    }));

  leaf(artifacts, 'delete <artifact>', 'Permanently delete an owned artifact and every version and file; cannot be undone', 'agentio claude artifacts delete <url> --confirm-title "Exact current title" --json')
    .requiredOption('--confirm-title <title>', 'Confirm deletion with the exact current title')
    .action(run(async (artifact: string, options: Options) => {
      const { client, profile } = await getClient(options.profile);
      await enforceWriteAccess('claude', profile, 'delete artifacts');
      const result = await client.delete(artifact, required(options.confirmTitle));
      if (options.json) printJson(result);
      else console.log(`Deleted ${display(result.title)} (${result.slug})`);
    }));

  leaf(artifacts, 'tools', 'Inspect the hosted MCP tool names and schemas (does not call them)', 'agentio claude artifacts tools --json')
    .action(run(async (options: Options) => {
      const { client } = await getClient(options.profile);
      const result = await client.tools();
      if (options.json) printJson(result);
      else for (const tool of result.tools as Array<{ name: string; description?: string }>) console.log(`${tool.name}: ${tool.description ?? ''}`);
    }));
}
