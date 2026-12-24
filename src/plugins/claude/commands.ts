import type { Command } from 'commander';
import { CLAUDE_CLI, whichOnPath } from '../../utils/external-cli';
import { createClientGetter } from '../../utils/client-factory';
import { CliError, handleError } from '../../utils/errors';
import { addExamples } from '../../utils/command-tree';
import { registerAskCommand } from '../../utils/llm-ask';
import { createProfileCommands } from '../../utils/profile-commands';
import { addProfileWithSetup } from '../profile-host';
import type { InputSpec, SetupContext, SetupResult } from '../../plugin-sdk';
import { answerOrAsk, checkAnswer } from '../setup-inputs';
import type { ProfileAddOptions } from '../types';
import { ClaudeClient, tokenKind } from './client';
import { signInWithClaude } from './oauth';
import type { ClaudeCredentials } from './types';
import { registerArtifactCommands } from './artifacts-commands';

const ACCOUNT_CHOICE = { value: 'account', label: 'Sign in with my Claude account in the browser (renews itself)' };
const SETUP_TOKEN_CHOICE = { value: 'setupToken', label: 'Create a subscription token now (runs claude setup-token; lasts a year)' };
const PASTE_CHOICE = { value: 'paste', label: 'Paste a token or API key I already have' };

/** `claude setup-token` is offered only where `claude` is installed. */
export function claudeMethodInput(claudeInstalled: boolean): InputSpec {
  return {
    label: 'How do you want to add Claude?', kind: 'choice', default: 'account',
    choices: [ACCOUNT_CHOICE, ...(claudeInstalled ? [SETUP_TOKEN_CHOICE] : []), PASTE_CHOICE],
  };
}
const CLAUDE_TOKEN_INPUT: InputSpec = {
  label: 'Token or API key', kind: 'secret',
  help: 'Run `claude setup-token` for your subscription, or create an API key at console.anthropic.com',
};
const CLAUDE_MODEL_INPUT: InputSpec = { label: 'Default model', kind: 'text', required: false, help: 'Such as opus or sonnet; blank for Claude Code\'s default' };

const getClaudeClient = createClientGetter<ClaudeCredentials, ClaudeClient>({
  service: 'claude',
  createClient: (credentials) => new ClaudeClient(credentials),
});

export interface ClaudeProfileAddOptions extends ProfileAddOptions {
  method?: string;
  token?: string;
  model?: string;
}

const INSTALL_HINT = '`claude` is not installed here; prompts need it. Install it with `curl -fsSL https://claude.ai/install.sh | bash`.';

/** Run `claude setup-token` so the token it shows can be pasted next. */
async function runSetupToken(context: SetupContext, claude: string | null): Promise<void> {
  if (!claude) return;
  context.log('Opening `claude setup-token`; copy the token it shows, then paste it below.');
  if ((await context.runInTerminal([claude, 'setup-token'])) !== 0) {
    context.log('`claude setup-token` did not finish. A token can still be pasted below.');
  }
}

export async function claudeProfileAdd(options: ClaudeProfileAddOptions, context: SetupContext): Promise<SetupResult<ClaudeCredentials>> {
  const chosen = options.method !== undefined ? checkAnswer(claudeMethodInput(true), options.method) : undefined;
  if (options.token !== undefined && chosen !== undefined && chosen !== 'paste') {
    throw new CliError('INVALID_PARAMS', `--token cannot be used with --method ${chosen}`);
  }
  let method = options.token !== undefined ? 'paste' : chosen;
  if (method === undefined) {
    const claude = whichOnPath('claude');
    if (!claude) context.log(INSTALL_HINT);
    method = await context.ask(claudeMethodInput(claude !== null));
  }

  if (method === 'account') {
    const model = (await answerOrAsk(context, CLAUDE_MODEL_INPUT, options.model)) || undefined;
    const signedIn = await signInWithClaude(context, model);
    return {
      credentials: signedIn,
      suggestedProfileName: 'default',
      info: `Signed in to Claude${signedIn.email ? ` as ${signedIn.email}` : ''}; prompts and artifacts use this sign-in, and agentio refreshes it`,
    };
  }
  if (method === 'setupToken') {
    const claude = whichOnPath('claude');
    if (!claude) context.log(`${INSTALL_HINT} A token can still be pasted now.`);
    await runSetupToken(context, claude);
  }
  const token = await answerOrAsk(context, CLAUDE_TOKEN_INPUT, options.token);
  const kind = tokenKind(token);
  const model = (await answerOrAsk(context, CLAUDE_MODEL_INPUT, options.model)) || undefined;
  return {
    credentials: { token, kind, ...(model ? { model } : {}) },
    suggestedProfileName: 'default',
    info: `Claude ${kind === 'oauth' ? 'subscription token' : 'API key'} saved; prompts run through the claude CLI`,
  };
}

export function registerClaudeCommands(program: Command): void {
  const claude = program.command('claude').description('Ask Claude through its CLI, or manage Claude artifacts, with profile credentials');

  registerAskCommand(claude, 'claude', 'Claude', CLAUDE_CLI, async (request, profile) => {
    const { client } = await getClaudeClient(profile);
    return client.ask(request);
  });

  registerArtifactCommands(claude);

  const profile = createProfileCommands<ClaudeCredentials>(claude, { service: 'claude', displayName: 'Claude' });

  addExamples(
    profile
      .command('add')
      .description('Sign in with your Claude account, or add a subscription token or an API key')
      .option('--method <method>', 'account (sign in in the browser), setupToken (runs claude setup-token) or paste')
      .option('--token <token>', 'Token from `claude setup-token`, or an API key; implies --method paste')
      .option('--model <model>', 'Default model, such as opus')
      .option('--profile <name>', 'Profile name (default: default)')
      .option('--read-only', 'Create as read-only profile (blocks write operations)')
      .action(async (options: ClaudeProfileAddOptions) => {
        try {
          await addProfileWithSetup('claude', (o, context) => claudeProfileAdd(o as ClaudeProfileAddOptions, context), options);
        } catch (error) {
          handleError(error);
        }
      }),
    `Examples:

  # opens the browser to sign in with your Claude account
  agentio claude profile add --method account

  # runs claude setup-token, then asks for the token it shows
  agentio claude profile add --method setupToken

  # a token or API key you already have
  agentio claude profile add --token sk-ant-api03-... --model opus`,
  );
}
