import type { Command } from 'commander';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createClientGetter } from '../../utils/client-factory';
import { CliError, handleError } from '../../utils/errors';
import { addExamples } from '../../utils/command-tree';
import { addJsonOption, printJson } from '../../utils/output';
import { createProfileCommands } from '../../utils/profile-commands';
import { enforceWriteAccess } from '../../utils/read-only';
import { addProfileWithSetup } from '../profile-host';
import { createSetupContext } from '../host-context';
import type { InputSpec, SetupContext, SetupResult } from '../../plugin-sdk';
import type { ProfileAddOptions } from '../types';
import { KiteClient, normaliseBaseUrl, parseVersion, readDocumentFile } from './client';
import { registerCanvasCommands } from './canvas-commands';
import { deviceLabel, kiteDeviceLogin } from './device-auth';
import {
  printDeleted,
  printDocument,
  printDocumentList,
  printDocumentViews,
  printFetchedDocument,
  printLibrary,
  printMoved,
  printReply,
  printSharing,
  printThread,
  printThreads,
  printVersionDocument,
  printVersions,
  printViewsSummary,
  printWorkspace,
  printWorkspaces,
} from './output';
import type { KiteCredentials } from './types';

const URL_INPUT: InputSpec = { label: 'Kite server URL', kind: 'url', help: 'For example https://kite.example.com' };

export const getKiteClient = createClientGetter<KiteCredentials, KiteClient>({
  service: 'kite',
  createClient: (credentials) => new KiteClient(credentials),
});

/** The client for a command that changes something; a read-only profile is refused before any request. */
export async function getWritableClient(profileName: string | undefined, operation: string): Promise<KiteClient> {
  const { client, profile } = await getKiteClient(profileName);
  await enforceWriteAccess('kite', profile, operation);
  return client;
}

/** A leaf command with the options every Kite command takes. */
export function leaf(parent: Command, name: string, description: string, opts?: { isDefault?: boolean }): Command {
  return addJsonOption(
    parent
      .command(name, opts)
      .description(description)
      .option('--profile <name>', 'Profile name (optional if only one profile exists)'),
  );
}

/** Run a command's action, turning any failure into the standard error output. */
export function run<A extends unknown[]>(action: (...args: A) => Promise<void>): (...args: A) => Promise<void> {
  return async (...args: A) => {
    try {
      await action(...args);
    } catch (error) {
      handleError(error);
    }
  };
}

/** Refuse an `--out` path that cannot take a file, before anything is fetched. */
export async function checkOutPath(path: string): Promise<string> {
  const target = resolve(path);
  const info = await stat(target).catch(() => null);
  if (info?.isDirectory()) throw new CliError('INVALID_PARAMS', `--out is a directory: ${path}`, 'Name a file');
  if (!info) {
    const parent = await stat(dirname(target)).catch(() => null);
    if (!parent?.isDirectory()) throw new CliError('INVALID_PARAMS', `Cannot write ${path}: its folder does not exist`);
  }
  return target;
}

/** Write a fetched document's content to `target`; what to print instead of the content. */
async function saveContent<T extends { content: string }>(document: T, target: string, given: string): Promise<Omit<T, 'content'> & { file: string }> {
  const { content, ...rest } = document;
  try {
    await writeFile(target, content);
  } catch {
    throw new CliError('INVALID_PARAMS', `Cannot write ${given}`);
  }
  return { ...rest, file: target };
}

/** What `publish` and `describe` say about the steadiness of title, description and summary. */
const STABILITY = `Title, description and summary change less often than the content, in that order:
the title least often, then the description, then the summary. When you update,
leave them out to keep them. Change the title only when the subject changed, the
description only when the purpose or scope changed, and the summary only when the
main points changed. A wording fix or a small edit changes none of them.`;

/** The summary from --summary or --summary-file; both at once is refused. */
export async function summaryFrom(options: { summary?: string; summaryFile?: string }): Promise<string | undefined> {
  if (options.summary !== undefined && options.summaryFile !== undefined) {
    throw new CliError('INVALID_PARAMS', 'Pass --summary or --summary-file, not both');
  }
  if (options.summaryFile === undefined) return options.summary;
  try {
    return await readFile(options.summaryFile, 'utf8');
  } catch {
    throw new CliError('INVALID_PARAMS', `Cannot read ${options.summaryFile}`);
  }
}

/** The options that say what a document is, shared by `publish` and `describe`. */
export function withDescriptionOptions(command: Command): Command {
  return command
    .option('--title <title>', 'Document title')
    .option('--description <text>', 'One line, at most 160 characters, on what the document is and what it is for')
    .option('--summary <text>', 'At most 10 lines and 1200 characters on what the document says')
    .option('--summary-file <file>', 'Read the summary from this file instead');
}

export interface KiteProfileAddOptions extends ProfileAddOptions {
  url?: string;
  /** `--no-browser` sets this to false. */
  browser?: boolean;
  json?: boolean;
}

/** What setup reaches outside the process through; tests replace all of it. */
export interface KiteSetupDeps {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Browser sign-in against `baseUrl`, then who the token belongs to. Nothing is stored here. */
async function signIn(
  baseUrl: string,
  options: KiteProfileAddOptions,
  context: SetupContext,
  deps: KiteSetupDeps,
): Promise<KiteCredentials> {
  const { token, expiresAt } = await kiteDeviceLogin({
    baseUrl,
    label: deviceLabel(),
    sleep: deps.sleep,
    now: deps.now,
    onCode: ({ userCode, verificationUrl, expiresInSeconds }) => {
      if (options.json) {
        printJson({ event: 'code', userCode, verificationUrl, expiresIn: expiresInSeconds });
      } else {
        context.log(`\nTo sign in to Kite, open:\n  ${verificationUrl}\nand check that it shows the code ${userCode}.\n`);
      }
      if (options.browser !== false) context.openUrl(verificationUrl);
      context.log('Waiting for approval…');
    },
  });
  const me = await new KiteClient({ baseUrl, token }).me();
  return { baseUrl, token, email: me.email, expiresAt };
}

export async function kiteProfileAdd(
  options: KiteProfileAddOptions,
  context: SetupContext,
  deps: KiteSetupDeps = {},
): Promise<SetupResult<KiteCredentials>> {
  const baseUrl = normaliseBaseUrl(options.url ?? (await context.ask(URL_INPUT)));
  const credentials = await signIn(baseUrl, options, context, deps);
  return {
    credentials,
    suggestedProfileName: credentials.email,
    info: `Signed in to ${new URL(baseUrl).host} as ${credentials.email}`,
  };
}

/** A new sign-in against the stored URL; the profile keeps its name. */
export async function reauthenticateKite(
  credentials: KiteCredentials | null,
  profileName: string,
  context: SetupContext = createSetupContext(),
  deps: KiteSetupDeps = {},
): Promise<KiteCredentials> {
  if (!credentials?.baseUrl) {
    throw new CliError('CONFIG_ERROR', `Kite profile "${profileName}" has no URL`,
      `Run: agentio kite profile add --profile ${profileName} --url <url>`);
  }
  context.log(`\nRe-authenticating kite / ${profileName}...`);
  const replacement = await signIn(credentials.baseUrl, {}, context, deps);
  context.log(`  Done (${replacement.email})`);
  return replacement;
}

export function registerKiteCommands(program: Command): void {
  const kite = program.command('kite').description('Publish Markdown and HTML documents as private web pages on Kite, share them, and work with their comments');

  addExamples(
    withDescriptionOptions(
      leaf(kite, 'publish', 'Publish a Markdown or HTML file as a new document, or update one with --id')
        .argument('<file>', 'A .md, .markdown, .html or .htm file')
        .option('--id <id>', 'Update this document (art_…) instead of publishing a new one'),
    ).action(run(async (file: string, options) => {
      const id: string | undefined = options.id;
      const summary = await summaryFrom(options);
      const document = await readDocumentFile(file);
      const client = await getWritableClient(options.profile, id ? 'update a document' : 'publish a document');
      const input = { ...document, title: options.title, description: options.description, summary };
      printDocument(id ? await client.update(id, input) : await client.publish(input), options.json);
    })),
    `Examples:

  # publish a Markdown file; prints its id and private link
  agentio kite publish notes.md --title "Weekly notes" \\
    --description "What the team shipped this week" --summary-file summary.txt --json

  # publish a new version of an existing document, keeping its description and summary
  agentio kite publish notes.md --id art_abc123

A new document needs --description and --summary (or --summary-file).

${STABILITY}

Updating fails if someone changed the document since you last read it;
read it again with \`agentio kite get\` and re-apply your change.`,
  );

  addExamples(
    leaf(kite, 'get', 'Read a document by id or link')
      .argument('<id-or-link>', 'A document id (art_…) or its link (https://…/a/<slug>)')
      .option('--out <file>', 'Write the content to this file (replacing it if it exists) instead of printing it')
      .action(run(async (reference: string, options) => {
        const out = options.out !== undefined ? await checkOutPath(options.out) : undefined;
        const { client } = await getKiteClient(options.profile);
        const document = await client.get(reference);
        printFetchedDocument(out ? await saveContent(document, out, options.out) : document, options.json);
      })),
    `Examples:

  # read a document someone sent you a link to
  agentio kite get https://kite.example.com/a/Xy7fQ2

  # save your own document to a file, to edit and publish again
  agentio kite get art_abc123 --out notes.md --json

  # an earlier version of your own document
  agentio kite versions get art_abc123 2`,
  );

  registerVersionCommands(kite);
  registerCanvasCommands(kite);

  addExamples(
    leaf(kite, 'views', 'Who opened one of your documents, or how all of them have been read')
      .argument('[id-or-link]', 'A document id (art_…) or its link; leave out for every document you own')
      .action(run(async (reference: string | undefined, options) => {
        const { client } = await getKiteClient(options.profile);
        if (reference === undefined) printViewsSummary(await client.viewsSummary(), options.json);
        else printDocumentViews(await client.views(reference), options.json);
      })),
    `Examples:

  # every document you own: views, readers, and which current versions nobody opened
  agentio kite views

  # one document: each reader, how they got in, and the last version they saw
  agentio kite views art_abc123 --json

A view is a browser open, yours included. Reads by agents, such as this
command line, are counted apart as agent reads. Needs Kite 1.2.0 or later.`,
  );

  addExamples(
    leaf(kite, 'list', 'List your documents, newest first')
      .action(run(async (options) => {
        const { client } = await getKiteClient(options.profile);
        printDocumentList(await client.list(), options.json);
      })),
    `Examples:

  # every document you own
  agentio kite list --json`,
  );

  addExamples(
    leaf(kite, 'delete', 'Delete a document for good')
      .argument('<id>', 'Document id (art_…)')
      .option('--confirm', 'Required: deleting cannot be undone')
      .action(run(async (id: string, options) => {
        if (!options.confirm) {
          throw new CliError('INVALID_PARAMS', 'Deleting a document cannot be undone', 'Pass --confirm to delete it');
        }
        const client = await getWritableClient(options.profile, 'delete a document');
        await client.delete(id);
        printDeleted(id.trim(), options.json);
      })),
    `Examples:

  # delete a document and its link
  agentio kite delete art_abc123 --confirm`,
  );

  addExamples(
    withDescriptionOptions(
      leaf(kite, 'describe', 'Change a document\'s title, description or summary without touching its content')
        .argument('<id>', 'Document id (art_…)'),
    ).action(run(async (id: string, options) => {
      const summary = await summaryFrom(options);
      const client = await getWritableClient(options.profile, 'describe a document');
      printDocument(await client.describe(id, { title: options.title, description: options.description, summary }), options.json);
    })),
    `Examples:

  # retitle a document; no new version is written
  agentio kite describe art_abc123 --title "Q3 launch plan"

  # write a summary that is missing or out of date
  agentio kite describe art_abc123 --summary-file summary.txt

${STABILITY}`,
  );

  addExamples(
    leaf(kite, 'move', 'Move a document into one of your workspaces, or back to the inbox')
      .argument('<id>', 'Document id (art_…)')
      .argument('<workspace>', 'A workspace name or id, or inbox')
      .action(run(async (id: string, workspace: string, options) => {
        const client = await getWritableClient(options.profile, 'move a document');
        printMoved(await client.move(id, workspace), options.json);
      })),
    `Examples:

  agentio kite move art_abc123 Research
  agentio kite move art_abc123 inbox

Where you sort a document is private to you.`,
  );

  addExamples(
    leaf(kite, 'organize', 'Every workspace and every document, with descriptions and summaries, to propose a tidier library')
      .action(run(async (options) => {
        const { client } = await getKiteClient(options.profile);
        printLibrary(await client.organize(), options.json);
      })),
    `Examples:

  agentio kite organize --json

Propose new titles, descriptions and moves to the user before applying any of
them with \`agentio kite describe\` and \`agentio kite move\`.`,
  );

  registerWorkspaceCommands(kite);
  registerShareCommands(kite);
  registerCommentCommands(kite);

  const profile = createProfileCommands<KiteCredentials>(kite, {
    service: 'kite',
    displayName: 'Kite',
    getExtraInfo: (credentials) => (credentials?.baseUrl ? ` - ${credentials.baseUrl}` : ''),
  });

  addExamples(
    addJsonOption(
      profile
        .command('add')
        .description('Sign in to a Kite server in the browser and store the profile')
        .option('--url <url>', 'Kite server URL (asked for when absent)')
        .option('--profile <name>', 'Profile name (defaults to the account email)')
        .option('--read-only', 'Create as read-only profile (blocks write operations)')
        .option('--no-browser', 'Print the sign-in link without opening a browser'),
      'Print the sign-in code as a JSON event (code); exits 0 once the profile is saved',
      { progress: ['code'], failure: ['error'] },
    ).action(run(async (options: KiteProfileAddOptions) => {
      await addProfileWithSetup('kite', (o, context) => kiteProfileAdd(o as KiteProfileAddOptions, context), options);
    })),
    `Examples:

  # sign in to a Kite server; the browser opens on the approval page
  agentio kite profile add --url https://kite.example.com

  # over SSH: print the link and code instead of opening a browser
  agentio kite profile add --url https://kite.example.com --no-browser

  # a second, read-only account under a chosen name
  agentio kite profile add --url https://kite.example.com --profile team --read-only`,
  );
}

function registerVersionCommands(kite: Command): void {
  const versions = kite.command('versions').description('The earlier versions of your own documents (Kite 1.3.0+)');

  addExamples(
    leaf(versions, 'list', 'List every version of one of your documents, newest first, with view counts', { isDefault: true })
      .argument('<id-or-link>', 'A document id (art_…) or its link (https://…/a/<slug>)')
      .action(run(async (reference: string, options) => {
        const { client } = await getKiteClient(options.profile);
        printVersions(await client.versions(reference), options.json);
      })),
    `Examples:

  # every version, with when it was written and how often it was opened
  agentio kite versions art_abc123

  # the same; list is the default
  agentio kite versions list https://kite.example.com/a/Xy7fQ2 --json

Only the owner sees earlier versions; people the document is shared with see
the current one. Needs Kite 1.3.0 or later.`,
  );

  addExamples(
    leaf(versions, 'get', 'Read one version of one of your documents, as it was then')
      .argument('<id-or-link>', 'A document id (art_…) or its link (https://…/a/<slug>)')
      .argument('<version>', 'The version number, from agentio kite versions')
      .option('--out <file>', 'Write the content to this file (replacing it if it exists) instead of printing it')
      .action(run(async (reference: string, version: string, options) => {
        const n = parseVersion(version);
        const out = options.out !== undefined ? await checkOutPath(options.out) : undefined;
        const { client } = await getKiteClient(options.profile);
        const document = await client.getVersion(reference, n);
        printVersionDocument(out ? await saveContent(document, out, options.out) : document, options.json);
      })),
    `Examples:

  # version 2 as it was then
  agentio kite versions get art_abc123 2

  # save version 1, to compare it with the current one
  agentio kite versions get art_abc123 1 --out v1.md --json

The description and summary are not versioned: they are always the current
ones. Reading a version is not recorded: it is neither a view nor an agent read.
Needs Kite 1.3.0 or later.`,
  );
}

function registerWorkspaceCommands(kite: Command): void {
  const workspaces = kite.command('workspaces').description('The workspaces you sort documents into');

  addExamples(
    leaf(workspaces, 'list', 'List your workspaces, with what belongs in each')
      .action(run(async (options) => {
        const { client } = await getKiteClient(options.profile);
        printWorkspaces(await client.workspaces(), options.json);
      })),
    `Examples:

  agentio kite workspaces list --json`,
  );

  addExamples(
    leaf(workspaces, 'create', 'Create a workspace')
      .argument('<name>', 'At most 60 characters; "Inbox" is reserved')
      .requiredOption('--description <text>', 'What belongs in it, at most 500 characters')
      .action(run(async (name: string, options) => {
        const client = await getWritableClient(options.profile, 'create a workspace');
        printWorkspace(await client.createWorkspace(name, options.description), options.json);
      })),
    `Examples:

  agentio kite workspaces create Research --description "Papers, notes and reading lists"

Write what belongs in it, not what it is called: assistants read the
description to decide where a document goes.`,
  );
}

function registerShareCommands(kite: Command): void {
  const share = kite.command('share').description('See and change who can open a document');

  addExamples(
    leaf(share, 'show', 'Show who can open a document')
      .argument('<id>', 'Document id (art_…)')
      .action(run(async (id: string, options) => {
        const { client } = await getKiteClient(options.profile);
        printSharing(await client.sharing(id), options.json);
      })),
    `Examples:

  agentio kite share show art_abc123 --json`,
  );

  addExamples(
    leaf(share, 'add', 'Share a document with a person (emailed) or everyone at a domain')
      .argument('<id>', 'Document id (art_…)')
      .argument('<email-or-domain>', 'An email address, or a domain such as example.com')
      .action(run(async (id: string, target: string, options) => {
        const client = await getWritableClient(options.profile, 'share a document');
        printSharing(await client.share(id, target), options.json);
      })),
    `Examples:

  # share with one person; they get an email the first time
  agentio kite share add art_abc123 alice@example.com

  # share with everyone signed in with an example.com address
  agentio kite share add art_abc123 example.com`,
  );

  addExamples(
    leaf(share, 'remove', 'Stop sharing a document with a person or a domain')
      .argument('<id>', 'Document id (art_…)')
      .argument('<email-or-domain>', 'The email address or domain to remove')
      .action(run(async (id: string, target: string, options) => {
        const client = await getWritableClient(options.profile, 'unshare a document');
        printSharing(await client.unshare(id, target), options.json);
      })),
    `Examples:

  agentio kite share remove art_abc123 alice@example.com`,
  );

  for (const [name, isPublic, description] of [
    ['public', true, 'Let anyone with the link open the document'],
    ['private', false, 'Only the people and domains it is shared with can open the document'],
  ] as const) {
    addExamples(
      leaf(share, name, description)
        .argument('<id>', 'Document id (art_…)')
        .action(run(async (id: string, options) => {
            const client = await getWritableClient(options.profile, `make a document ${name}`);
          printSharing(await client.setPublic(id, isPublic), options.json);
        })),
      `Examples:

  agentio kite share ${name} art_abc123`,
    );
  }

  addExamples(
    leaf(share, 'expiry', 'Set when sharing ends')
      .argument('<id>', 'Document id (art_…)')
      .argument('<duration>', 'Hours or days from now (12h, 30d, 2 days), or forever')
      .action(run(async (id: string, duration: string, options) => {
        const client = await getWritableClient(options.profile, 'change when sharing ends');
        printSharing(await client.setExpiry(id, duration), options.json);
      })),
    `Examples:

  # sharing ends in 30 days
  agentio kite share expiry art_abc123 30d

  # sharing never ends
  agentio kite share expiry art_abc123 forever`,
  );
}

function registerCommentCommands(kite: Command): void {
  const comments = kite.command('comments').description('Read and answer comments on a document');

  addExamples(
    leaf(comments, 'list', 'List comment threads on a document')
      .argument('<id>', 'Document id (art_…)')
      .option('--status <status>', 'open or resolved')
      .option('--since <timestamp>', 'Only threads with a comment after this ISO 8601 time')
      .action(run(async (id: string, options) => {
        const { client } = await getKiteClient(options.profile);
        printThreads(await client.comments(id, { status: options.status, since: options.since }), options.json);
      })),
    `Examples:

  # open threads on a document
  agentio kite comments list art_abc123 --status open --json

  # what is new since you last looked
  agentio kite comments list art_abc123 --since 2026-01-31T09:00:00Z`,
  );

  addExamples(
    leaf(comments, 'add', 'Comment on a document, a passage or an element')
      .argument('<id>', 'Document id (art_…)')
      .requiredOption('--body <text>', 'The comment; @email mentions notify people')
      .option('--snippet <text>', 'Exact text of the passage, as rendered (8 to 2000 characters)')
      .option('--heading <id>', 'Search for the snippet only under this heading id (needs --snippet)')
      .option('--element-id <id>', 'HTML documents: the id of the element to comment on')
      .action(run(async (id: string, options) => {
        const client = await getWritableClient(options.profile, 'comment');
        const input = { body: options.body, snippet: options.snippet, heading: options.heading, elementId: options.elementId };
        printThread(await client.comment(id, input), options.json);
      })),
    `Examples:

  # a comment on the whole document
  agentio kite comments add art_abc123 --body "Looks good overall"

  # a comment on a passage, found anywhere in the document
  agentio kite comments add art_abc123 --snippet "ship it by Friday" --body "Is Friday realistic?"

  # only look for the passage under one heading
  agentio kite comments add art_abc123 --snippet "ship it by Friday" --heading timeline --body "Which Friday?"`,
  );

  addExamples(
    leaf(comments, 'reply', 'Reply to a comment thread')
      .argument('<thread-id>', 'Thread id (thr_…)')
      .requiredOption('--body <text>', 'The reply')
      .action(run(async (threadId: string, options) => {
        const client = await getWritableClient(options.profile, 'reply to a comment');
        printReply(await client.reply(threadId, options.body), options.json);
      })),
    `Examples:

  agentio kite comments reply thr_abc123 --body "Done, see version 3"`,
  );

  for (const [name, status, description] of [
    ['resolve', 'resolved', 'Mark a comment thread resolved'],
    ['reopen', 'open', 'Reopen a resolved comment thread'],
  ] as const) {
    addExamples(
      leaf(comments, name, description)
        .argument('<thread-id>', 'Thread id (thr_…)')
        .action(run(async (threadId: string, options) => {
          const client = await getWritableClient(options.profile, `${name} a comment thread`);
          printThread(await client.setThreadStatus(threadId, status), options.json);
        })),
      `Examples:

  agentio kite comments ${name} thr_abc123`,
    );
  }
}
