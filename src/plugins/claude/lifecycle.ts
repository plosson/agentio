import { required } from '../../utils/required';
import { CliError } from '../../utils/errors';
import type { SetupContext } from '../../plugin-sdk';
import { createSetupContext } from '../host-context';
import type { CredentialLifecycle } from '../types';
import { credentialsFromTokens, refreshTokens, signInWithClaude } from './oauth';
import type { ClaudeCredentials } from './types';

/** Only an account sign-in refreshes; setup tokens and API keys are left alone. */
export const claudeCredentialLifecycle: CredentialLifecycle<ClaudeCredentials> = {
  secretFields: ['refreshToken'],
  applies(credentials): credentials is ClaudeCredentials {
    const c = credentials as Partial<ClaudeCredentials> | null;
    return typeof c === 'object' && c !== null && c.kind === 'account' && typeof c.refreshToken === 'string';
  },
  isStale(credentials, now, bufferMs) {
    return credentials.expiresAt === undefined || now + bufferMs >= credentials.expiresAt;
  },
  async refresh(credentials) {
    return credentialsFromTokens(await refreshTokens(required(credentials.refreshToken)), credentials);
  },
};

/** Signs in again; uses nothing secret from `credentials`, which a remote reauth receives redacted. */
export async function reauthenticateClaude(
  credentials: ClaudeCredentials | null,
  profileName: string,
  context: SetupContext = createSetupContext(),
): Promise<ClaudeCredentials> {
  if (credentials && credentials.kind !== 'account') {
    throw new CliError('INVALID_PARAMS', `claude / ${profileName} uses a ${credentials.kind === 'apiKey' ? 'API key' : 'setup token'}; there is no sign-in to renew`,
      `Run: agentio claude profile add --method account --profile ${profileName}`);
  }
  context.log(`\nSigning in to Claude again for claude / ${profileName}...`);
  return signInWithClaude(context, credentials?.model);
}
