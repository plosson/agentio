import { required } from '../utils/required';
import type { Server } from 'bun';
import type { DaemonAddress, HealthResponse } from './types';
import { isVaultUnlocked } from '../vault/vault';
import { clientIp } from './rate-limit';
import { handleUiRequest, iconPng, type UiContext } from './routes-ui';
import { handleV1Request } from './routes-v1';
import { json } from './http';
import { handleInstallGuide } from './install-guide';
import { handleMcp } from './mcp';

/** The slice of Bun's Server the handler needs; tests pass a stub. */
export interface PeerSource {
  requestIP(request: Request): { address: string } | null;
}

let server: Server<unknown> | null = null;
let startTime: number = 0;

/**
 * Liveness. Unauthenticated, and 200 whether or not the vault is unlocked so
 * a locked container is not killed before anyone can unlock it.
 */
function handleHealth(version: string): Response {
  const now = Date.now();
  const response: HealthResponse = {
    status: 'ok',
    version,
    timestamp: now,
    uptime: now - startTime,
    locked: !isVaultUnlocked(),
  };
  return json(response);
}

export function createRequestHandler(ctx: UiContext) {
  return async (request: Request, peer: PeerSource): Promise<Response> => {
    const path = new URL(request.url).pathname;

    if (path === '/health' && request.method === 'GET') return handleHealth(ctx.version);
    if (path === '/install.md' && request.method === 'GET') return handleInstallGuide(request);
    if (path === '/mcp') return handleMcp(request, ctx.version);
    // Browsers and favicon crawlers ask the root for it; the page links /ui/icon.png itself.
    if (path === '/favicon.ico' && request.method === 'GET') return iconPng();
    // The domain alone lands on the admin UI; the API lives under /v1 and /health.
    // Relative on purpose: behind the TLS proxy the daemon sees plain http, and an absolute
    // Location would send the browser to http://… for the proxy to bounce back to https.
    if (path === '/' && request.method === 'GET') return new Response(null, { status: 302, headers: { Location: '/ui' } });
    // The domain alone should land on the admin UI, not a JSON 404.
    if (path === '/' && request.method === 'GET') return Response.redirect(new URL('/ui', request.url), 302);

    const ip = clientIp(request, peer.requestIP(request)?.address ?? null);
    const v1 = await handleV1Request(request, ip);
    if (v1) return v1;
    const ui = await handleUiRequest(request, ip, ctx);
    if (ui) return ui;

    return json({ error: 'Not found', code: 'NOT_FOUND' }, 404);
  };
}

/** Start listening and return the port bound, which differs from `address.port` when that is 0. */
export function startApiServer(ctx: UiContext, address: DaemonAddress): number {
  startTime = Date.now();
  const handle = createRequestHandler(ctx);

  server = Bun.serve({
    port: address.port,
    hostname: address.host,
    // Bun's default of 10 seconds would cut off a session operation that waits on its service, such as a media download.
    idleTimeout: 255,
    fetch: (request, srv) => handle(request, srv),
  });
  return required(server.port);
}

export function stopApiServer(): void {
  if (server) {
    server.stop();
    server = null;
  }
}
