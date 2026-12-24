import { required } from '../../utils/required';
import { OAuth2Client } from 'google-auth-library';
import { GOOGLE_OAUTH_CONFIG } from '../../config/credentials';
import { createSetupContext } from '../host-context';
import type { SetupContext } from '../../plugin-sdk';
import type { OAuthTokens } from './tokens';

export const SCOPES = {
  gmail: [
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/gmail.send',
    'https://www.googleapis.com/auth/gmail.compose',
    'https://www.googleapis.com/auth/gmail.modify',
    'https://www.googleapis.com/auth/gmail.settings.basic',
    'https://www.googleapis.com/auth/userinfo.email',
  ],
  gchat: [
    'https://www.googleapis.com/auth/chat.messages.create',
    'https://www.googleapis.com/auth/chat.messages.readonly',
    'https://www.googleapis.com/auth/chat.spaces.readonly',
    'https://www.googleapis.com/auth/chat.memberships.readonly',
    'https://www.googleapis.com/auth/directory.readonly',
    // `gchat attachments` / `gchat download`: Drive files shared in a message.
    'https://www.googleapis.com/auth/drive.readonly',
    'https://www.googleapis.com/auth/userinfo.email',
  ],
  gdocs: [
    'https://www.googleapis.com/auth/documents',
    // Full drive, not drive.file: `gdocs update` rewrites docs agentio did not create.
    'https://www.googleapis.com/auth/drive',
    'https://www.googleapis.com/auth/userinfo.email',
  ],
  'gdrive-readonly': [
    'https://www.googleapis.com/auth/drive.readonly',
    'https://www.googleapis.com/auth/userinfo.email',
  ],
  'gdrive-full': [
    'https://www.googleapis.com/auth/drive',
    'https://www.googleapis.com/auth/userinfo.email',
  ],
  gcal: [
    'https://www.googleapis.com/auth/calendar',
    'https://www.googleapis.com/auth/userinfo.email',
  ],
  gtasks: [
    'https://www.googleapis.com/auth/tasks',
    'https://www.googleapis.com/auth/userinfo.email',
  ],
  gsheets: [
    'https://www.googleapis.com/auth/spreadsheets',
    'https://www.googleapis.com/auth/drive.file',
    'https://www.googleapis.com/auth/drive.readonly',
    'https://www.googleapis.com/auth/userinfo.email',
  ],
  gslides: [
    'https://www.googleapis.com/auth/presentations',
    'https://www.googleapis.com/auth/drive.file',
    'https://www.googleapis.com/auth/drive.readonly',
    'https://www.googleapis.com/auth/userinfo.email',
  ],
  gscript: [
    'https://www.googleapis.com/auth/script.projects',
    'https://www.googleapis.com/auth/drive',
    'https://www.googleapis.com/auth/userinfo.email',
  ],
} as const;

export type OAuthService = keyof typeof SCOPES;

export async function performOAuthFlow(service: OAuthService, context: SetupContext = createSetupContext()): Promise<OAuthTokens> {
  const client = (redirectUri: string) => new OAuth2Client(GOOGLE_OAUTH_CONFIG.clientId, GOOGLE_OAUTH_CONFIG.clientSecret, redirectUri);
  const { code, redirectUri } = await context.oauth({
    serviceName: 'Google',
    authorizationUrl: (redirect) => client(redirect).generateAuthUrl({ access_type: 'offline', scope: [...SCOPES[service]], prompt: 'consent' }),
  });
  // The code is only valid with the redirect the provider saw.
  const { tokens } = await client(redirectUri).getToken(code);

  return {
    access_token: required(tokens.access_token, 'access token in Google response'),
    refresh_token: tokens.refresh_token || undefined,
    expiry_date: tokens.expiry_date || undefined,
    token_type: tokens.token_type || 'Bearer',
    scope: tokens.scope || undefined,
  };
}
