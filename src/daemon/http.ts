import { CliError, type ErrorCode } from '../utils/errors';
import type { ServiceName } from '../types/config';
import { isInheritedName } from '../config/config-manager';

/** How the CLI's error codes surface over HTTP. Anything unlisted is a 500. */
const HTTP_STATUS: Partial<Record<ErrorCode, number>> = {
  AUTH_FAILED: 401,
  AUTH_EXPIRED: 409,
  PERMISSION_DENIED: 403,
  READ_ONLY_PROFILE: 403,
  PREMIUM_REQUIRED: 403,
  INVALID_PARAMS: 400,
  NOT_FOUND: 404,
  NO_ACTIVE_DEVICE: 404,
  PROFILE_NOT_FOUND: 404,
  TOKEN_EXPIRED: 409,
  RATE_LIMITED: 429,
  QUOTA_EXCEEDED: 429,
  VAULT_LOCKED: 503,
};

/**
 * One line of operator-facing log, as `<iso> <subsystem> k=v …`. The runbook
 * promises this shape for `docker logs`, so it is built in one place rather
 * than assembled at each site. Undefined fields are dropped.
 */
export function daemonLog(subsystem: string, fields: Record<string, string | number | boolean | undefined>): void {
  const pairs = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${value}`);
  console.log(`${new Date().toISOString()} ${subsystem} ${pairs.join(' ')}`);
}

/** An error's message for a log line, cut to 200 characters; `fallback` when it is not an Error. */
export function logReason(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message.slice(0, 200) : fallback;
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });
}

/** A file as the response body, with its type and suggested name in the headers. */
export function fileResponse(file: { data: Uint8Array<ArrayBuffer>; contentType: string; fileName: string }): Response {
  return new Response(file.data, {
    headers: {
      'Content-Type': file.contentType,
      'Content-Length': String(file.data.byteLength),
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
      'Cache-Control': 'no-store',
    },
  });
}

export function errorResponse(err: unknown): Response {
  if (err instanceof CliError) {
    return json(
      { error: err.message, code: err.code, ...(err.suggestion ? { suggestion: err.suggestion } : {}) },
      HTTP_STATUS[err.code] ?? 500,
    );
  }
  const message = err instanceof Error ? err.message : 'Unexpected error';
  return json({ error: message, code: 'API_ERROR' }, 500);
}

/** A service id as a path may name one: a plain lowercase slug that no object already has. */
export function isServiceId(id: string): boolean {
  return /^[a-z][a-z0-9-]*$/.test(id) && !isInheritedName(id);
}

/**
 * `<prefix>/<service>/<name>[/<action>]` → the parts, or null when the path is
 * not that shape or contains an invalid service id. Whether the current host
 * has the plugin is an operation-level decision: unknown ids must remain
 * representable so their vault data can survive plugin-set changes.
 */
export function profilePath(
  pathname: string,
  prefix: string,
): { service: ServiceName; name: string; action: string | null } | null {
  if (!pathname.startsWith(prefix + '/')) return null;
  const parts = pathname.slice(prefix.length + 1).split('/');
  if (parts.length < 2 || parts.length > 3 || parts.some((p) => p === '')) return null;
  const service = decodeURIComponent(parts[0]);
  if (!isServiceId(service)) return null;
  return { service: service as ServiceName, name: decodeURIComponent(parts[1]), action: parts[2] ?? null };
}

/**
 * Parsed JSON body. Every route takes an object, so a bad or missing body, or
 * one that parses to anything else (null, a number, an array), is
 * INVALID_PARAMS like any other bad input.
 */
export async function readJson<T>(request: Request): Promise<T> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new CliError('INVALID_PARAMS', 'Body must be JSON');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new CliError('INVALID_PARAMS', 'Body must be a JSON object');
  }
  return body as T;
}
