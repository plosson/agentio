import { required } from '../../../src/utils/required';
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (process.env.STUB_CLAUDE_HUB_URL && url.startsWith(`${process.env.STUB_CLAUDE_HUB_URL}/v1/`)) return originalFetch(input, init);
  if (url !== 'https://api.anthropic.com/api/artifacts/mcp') throw new TypeError('Unexpected network request in the artifact CLI test');
  return originalFetch(required(process.env.STUB_CLAUDE_ARTIFACTS_URL), init);
}) as typeof fetch;
