import { required } from '../../../src/utils/required';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { InputSpec } from '../../../src/plugin-sdk';
import { join } from 'node:path';
import { withTempVault } from '../../helpers/vault';
import { fakeSetupContext } from '../../helpers/setup-context';
import { claudeProfileAdd, claudeMethodInput } from '../../../src/plugins/claude/commands';
import { caught, FakeFetch } from '../../helpers/fake-fetch';
import { installFakeCli, type FakeCli } from '../../helpers/fake-cli';

withTempVault('agentio-claude-setup-', () => ({ config: { profiles: {} } as never }));

test('the kind follows the prefix, the token is trimmed, a blank model is no model', async () => {
  const oauth = await claudeProfileAdd({ token: ' sk-ant-oat01-abc\n', model: '' }, fakeSetupContext({}));
  expect(oauth.credentials).toEqual({ token: 'sk-ant-oat01-abc', kind: 'oauth' });
  const api = await claudeProfileAdd({}, fakeSetupContext({ 'How do you want to add Claude?': 'paste', 'Token or API key': 'sk-ant-api03-abc', 'Default model': 'opus' }));
  expect(api.credentials).toEqual({ token: 'sk-ant-api03-abc', kind: 'apiKey', model: 'opus' });
  expect(api.suggestedProfileName).toBe('default');
  expect(api.info ?? '').not.toContain('sk-ant-api03-abc');
});

test('a token of another provider is refused before anything is saved, and never repeated', async () => {
  for (const token of ['sk-proj-SECRET', 'sk-ant-SECRET', 'oat01-SECRET']) {
    const err = await claudeProfileAdd({ token, model: '' }, fakeSetupContext({})).catch((e) => e);
    expect(err).toMatchObject({ code: 'INVALID_PARAMS', message: expect.stringContaining('not a Claude') });
    expect(`${err.message} ${err.suggestion ?? ''}`).not.toContain('SECRET');
  }
});

test('setup never runs claude: it works with no claude on PATH', async () => {
  const path = process.env.PATH;
  process.env.PATH = '/nonexistent';
  try {
    expect((await claudeProfileAdd({ token: 'sk-ant-oat01-abc', model: '' }, fakeSetupContext({}))).credentials.kind).toBe('oauth');
  } finally {
    process.env.PATH = path;
  }
});

/** A terminal-like context: records the logs and the programs run in the terminal. */
function terminalContext(answers: Record<string, string>, exit = 0) {
  const ran: (readonly string[])[] = [];
  const logs: string[] = [];
  const context = {
    ...fakeSetupContext(answers),
    log: (...parts: unknown[]) => { logs.push(parts.join(' ')); },
    async runInTerminal(command: readonly string[]) { ran.push(command); return exit; },
  };
  // fakeSetupContext records into its own `asked`; keep the same array visible on the copy.
  return { context, ran, logs };
}

async function withFakeClaude<T>(fn: (cli: FakeCli) => Promise<T>): Promise<T> {
  const cli = await installFakeCli('claude');
  try {
    return await fn(cli);
  } finally {
    await cli.restore();
  }
}

const TOKEN = 'sk-ant-oat01-abc';

test('terminal setup offers to create the token, runs claude setup-token, then asks for the token and model', async () => {
  await withFakeClaude(async (cli) => {
    const { context, ran, logs } = terminalContext({ 'How do you want to add Claude?': 'setupToken', 'Token or API key': TOKEN, 'Default model': 'opus' });
    const result = await claudeProfileAdd({}, context);
    expect(context.asked.map((s) => s.label)).toEqual(['How do you want to add Claude?', 'Token or API key', 'Default model']);
    expect(context.asked[0]).toEqual(claudeMethodInput(true));
    expect(ran).toEqual([[join(cli.binDir, 'claude'), 'setup-token']]);
    expect(logs.some((l) => l.includes('claude setup-token'))).toBe(true);
    expect(result.credentials).toEqual({ token: TOKEN, kind: 'oauth', model: 'opus' });
  });
});

test('the question defaults to the account sign-in, and offers setup-token only where claude is installed', () => {
  expect(claudeMethodInput(true)).toEqual({
    label: 'How do you want to add Claude?', kind: 'choice', default: 'account',
    choices: [
      { value: 'account', label: 'Sign in with my Claude account in the browser (renews itself)' },
      { value: 'setupToken', label: 'Create a subscription token now (runs claude setup-token; lasts a year)' },
      { value: 'paste', label: 'Paste a token or API key I already have' },
    ],
  });
  expect(required(claudeMethodInput(false).choices).map((c) => c.value)).toEqual(['account', 'paste']);
});

test('pasting a token runs nothing', async () => {
  await withFakeClaude(async () => {
    const { context, ran } = terminalContext({ 'How do you want to add Claude?': 'paste', 'Token or API key': TOKEN, 'Default model': '' });
    await claudeProfileAdd({}, context);
    expect(ran).toEqual([]);
    expect(context.asked.map((s) => s.label)).toEqual(['How do you want to add Claude?', 'Token or API key', 'Default model']);
  });
});

test('a setup-token that fails is logged, and the token can still be pasted', async () => {
  await withFakeClaude(async () => {
    const { context, ran, logs } = terminalContext({ 'How do you want to add Claude?': 'setupToken', 'Token or API key': TOKEN, 'Default model': '' }, 1);
    const result = await claudeProfileAdd({}, context);
    expect(ran).toHaveLength(1);
    expect(logs.some((l) => l.includes('did not finish') && l.includes('paste'))).toBe(true);
    expect(context.asked.map((s) => s.label)).toEqual(['How do you want to add Claude?', 'Token or API key', 'Default model']);
    expect(result.credentials.token).toBe(TOKEN);
  });
});

test('terminal setup without claude on PATH still asks how, offers no setup-token, runs nothing, and says how to install it', async () => {
  const path = process.env.PATH;
  process.env.PATH = '/nonexistent';
  try {
    const { context, ran, logs } = terminalContext({ 'How do you want to add Claude?': 'paste', 'Token or API key': TOKEN, 'Default model': '' });
    await claudeProfileAdd({}, context);
    expect(context.asked.map((s) => s.label)).toEqual(['How do you want to add Claude?', 'Token or API key', 'Default model']);
    expect(context.asked[0]).toEqual(claudeMethodInput(false));
    expect(ran).toEqual([]);
    expect(logs.filter((l) => l.includes('curl -fsSL https://claude.ai/install.sh | bash'))).toHaveLength(1);
  } finally {
    process.env.PATH = path;
  }
});

test('--token given: nothing about creating is asked or run, and no install hint is logged', async () => {
  await withFakeClaude(async () => {
    const { context, ran, logs } = terminalContext({ 'Default model': '' });
    await claudeProfileAdd({ token: TOKEN }, context);
    expect(context.asked.map((s) => s.label)).toEqual(['Default model']);
    expect(ran).toEqual([]);
    expect(logs).toEqual([]);
  });
  const path = process.env.PATH;
  process.env.PATH = '/nonexistent';
  try {
    const { context, logs } = terminalContext({ 'Default model': '' });
    await claudeProfileAdd({ token: TOKEN }, context);
    expect(logs).toEqual([]);
  } finally {
    process.env.PATH = path;
  }
});

describe('the account sign-in', () => {
  const ACCESS = 'sk-ant-oat01-ACCOUNT-ACCESS';
  let auth: FakeFetch;
  beforeEach(() => { auth = new FakeFetch(); });
  afterEach(() => auth.restore());

  /** Answers the pasted code with this sign-in's own state, read from the address it opened. */
  function accountContext(answers: Record<string, string>, paste: (state: string) => string = (state) => `code1#${state}`) {
    const base = terminalContext(answers);
    let opened = '';
    const context = {
      ...base.context,
      openUrl: (url: string) => { opened = url; return true; },
      async ask(spec: InputSpec) {
        if (spec.label === 'Code shown after signing in') { base.context.asked.push(spec); return paste(required(new URL(opened).searchParams.get('state'))); }
        return base.context.ask(spec);
      },
    };
    return { ...base, context };
  }

  test('--method account signs in, runs nothing, and saves a refreshable sign-in without asking for a token', async () => {
    await withFakeClaude(async () => {
      auth.answer({ status: 200, body: { access_token: ACCESS, refresh_token: 'REFRESH-1', expires_in: 3600, account: { email_address: 'me@example.com' } } });
      const { context, ran } = accountContext({ 'Default model': 'opus' });
      const result = await claudeProfileAdd({ method: 'account' }, context);
      expect(ran).toEqual([]);
      expect(context.asked.map((s) => s.label)).toEqual(['Default model', 'Code shown after signing in']);
      expect(result.credentials).toMatchObject({ kind: 'account', token: ACCESS, refreshToken: 'REFRESH-1', email: 'me@example.com', model: 'opus' });
      expect(result.info).toContain('me@example.com');
      expect(result.info).not.toContain(ACCESS);
      expect(result.info).not.toContain('REFRESH-1');
    });
  });

  test('the account sign-in needs no claude on PATH', async () => {
    const path = process.env.PATH;
    process.env.PATH = '/nonexistent';
    try {
      auth.answer({ status: 200, body: { access_token: ACCESS, refresh_token: 'REFRESH-1' } });
      const { context } = accountContext({ 'How do you want to add Claude?': 'account', 'Default model': '' });
      expect((await claudeProfileAdd({}, context)).credentials.kind).toBe('account');
    } finally {
      process.env.PATH = path;
    }
  });

  test('a forged code saves nothing and never reaches the token endpoint', async () => {
    const { context } = accountContext({ 'Default model': '' }, () => 'code1#forged');
    expect((await caught(claudeProfileAdd({ method: 'account' }, context))).code).toBe('AUTH_FAILED');
    expect(auth.log).toHaveLength(0);
  });

  test('--token with another method, or an unknown method, is refused before anything runs', async () => {
    for (const method of ['account', 'setupToken']) {
      const err = await caught(claudeProfileAdd({ method, token: TOKEN }, fakeSetupContext({})));
      expect(err.code).toBe('INVALID_PARAMS');
      expect(err.message).not.toContain(TOKEN);
    }
    expect((await caught(claudeProfileAdd({ method: 'browser' }, fakeSetupContext({})))).code).toBe('INVALID_PARAMS');
    expect(auth.log).toHaveLength(0);
  });

  test('--method paste with --token is accepted', async () => {
    const result = await claudeProfileAdd({ method: 'paste', token: TOKEN, model: '' }, fakeSetupContext({}));
    expect(result.credentials).toEqual({ token: TOKEN, kind: 'oauth' });
  });
});
