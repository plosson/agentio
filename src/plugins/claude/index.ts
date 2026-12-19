import { defineServicePlugin } from '../types';
import { ClaudeClient } from './client';
import { claudeProfileAdd, registerClaudeCommands } from './commands';
import { claudeCredentialLifecycle, reauthenticateClaude } from './lifecycle';
import type { ClaudeCredentials } from './types';

export default defineServicePlugin<ClaudeCredentials>()({
  apiVersion: 1,
  id: 'claude',
  displayName: 'Claude',
  description: 'Ask Claude through its CLI, or create, edit, search, export and manage Claude artifacts through its hosted MCP, using normal agentio profile credentials.',
  brand: { url: 'https://claude.ai' },
  registerCommands: registerClaudeCommands,
  profile: {
    setup: claudeProfileAdd,
    createClient: (credentials) => new ClaudeClient(credentials),
    describe: (credentials) => ({
      account: [credentials.kind === 'account' ? credentials.email ?? 'Claude account' : credentials.kind === 'oauth' ? 'subscription' : 'API key', credentials.model].filter(Boolean).join(' · '),
    }),
    reauthenticate: reauthenticateClaude,
  },
  credentialLifecycle: claudeCredentialLifecycle,
});
