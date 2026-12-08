import { defineServicePlugin } from '../types';
import { ElasticClient } from './client';
import { elasticProfileAdd, registerElasticCommands } from './commands';
import type { ElasticCredentials } from './types';

export default defineServicePlugin<ElasticCredentials>()({
  apiVersion: 1,
  id: 'elastic',
  displayName: 'Elastic',
  description: 'Use when an agent needs to search or manage Elasticsearch, or call the Kibana or Elastic Cloud APIs, with API keys from the agentio vault.',
  brand: { url: 'https://cloud.elastic.co' },
  registerCommands: registerElasticCommands,
  profile: {
    setup: elasticProfileAdd,
    createClient: (credentials) => new ElasticClient(credentials),
    describe: (credentials) => ({
      account: Object.keys(credentials).join(' · '),
      url: credentials.elasticsearch?.url ?? credentials.kibana?.url,
    }),
  },
});
