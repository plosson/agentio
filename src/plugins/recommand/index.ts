import { defineServicePlugin } from '../types';
import { RecommandClient } from './client';
import { recommandProfileAdd, registerRecommandCommands } from './commands';
import type { RecommandCredentials } from './types';

export default defineServicePlugin<RecommandCredentials>()({
  apiVersion: 1,
  id: 'recommand',
  displayName: 'Recommand',
  description: 'Use when an agent needs to send or receive Peppol invoices and credit notes, look up Peppol participants, or manage companies, documents and webhooks on Recommand.eu.',
  brand: { url: 'https://app.recommand.eu' },
  registerCommands: registerRecommandCommands,
  profile: {
    setup: recommandProfileAdd,
    createClient: (credentials) => new RecommandClient(credentials),
    describe: (credentials) => ({
      account: [credentials.environment, credentials.teamName].filter(Boolean).join(' · '),
    }),
  },
});
