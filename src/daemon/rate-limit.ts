import { required } from '../utils/required';
import { isIPv6 } from 'node:net';
import { CliError } from '../utils/errors';

/** Above this many tracked keys, the oldest is dropped on insert instead of scanning the map. */
const MAX_TRACKED = 1000;

/**
 * Fixed-window counter per key. Good enough to blunt passphrase guessing on
 * a public host; not a fairness scheduler.
 */
export class RateLimiter {
  private readonly hits = new Map<string, { windowStart: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly message: string | ((limit: number) => string) = 'Too many attempts, try again in a minute',
  ) {}

  /**
   * Records a hit and says whether it is within the limit. `limit` overrides
   * the constructor's for this caller (a per-key setting); null or 0 means no
   * limit, and such a hit is not even counted.
   */
  allow(key: string, now = Date.now(), limit: number | null = this.limit): boolean {
    if (limit === null || limit <= 0) return true;
    const entry = this.hits.get(key);
    if (!entry || now - entry.windowStart >= this.windowMs) {
      this.hits.delete(key);
      this.hits.set(key, { windowStart: now, count: 1 });
      if (this.hits.size > MAX_TRACKED) this.hits.delete(required(this.hits.keys().next().value));
      return true;
    }
    entry.count += 1;
    return entry.count <= limit;
  }

  /** Records a hit and throws RATE_LIMITED when it is over the limit (see allow for `limit`). */
  check(key: string, now = Date.now(), limit: number | null = this.limit): void {
    if (!this.allow(key, now, limit)) {
      const message = typeof this.message === 'function' ? this.message(required(limit)) : this.message;
      throw new CliError('RATE_LIMITED', message);
    }
  }

  /**
   * Gives back one hit counted in the current window, for a caller that counts
   * before it acts and then learns the act should not count. A window that
   * started since holds no hit of the caller's, so nothing is given back there.
   */
  refund(key: string, now = Date.now()): void {
    const entry = this.hits.get(key);
    if (entry && now - entry.windowStart < this.windowMs && entry.count > 0) entry.count -= 1;
  }

  reset(): void {
    this.hits.clear();
  }
}

/**
 * The address to rate-limit on. A client-supplied `X-Forwarded-For` is
 * attacker-controlled — its leftmost token is whatever the client claimed — so
 * it is never trusted implicitly. When `AGENTIO_TRUSTED_IP_HEADER` names the
 * header the fronting proxy sets (e.g. `cf-connecting-ip` behind Cloudflare,
 * or `x-forwarded-for` behind a single appending proxy), its value is used,
 * taking the LAST comma token — the one the nearest trusted proxy appended,
 * never the leftmost. With no such config the socket peer is authoritative,
 * which is safe by default: a proxy that forwards without the env set collapses
 * every caller onto one bucket rather than trusting a spoofable header.
 */
export function clientIp(request: Request, socketAddress: string | null): string {
  const header = process.env.AGENTIO_TRUSTED_IP_HEADER?.toLowerCase().trim();
  if (header) {
    const raw = request.headers.get(header);
    if (raw) {
      const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
      const last = parts[parts.length - 1];
      if (last) return rateKey(last);
    }
  }
  return socketAddress ? rateKey(socketAddress) : 'unknown';
}

/**
 * One client's bucket for an address. An IPv6 client is handed a whole /64, so
 * keying on the full address would give it 2^64 fresh buckets; it is keyed on
 * the /64 instead. An IPv4-mapped address is its IPv4 address. Anything that
 * is not an IPv6 address is kept as it is.
 */
function rateKey(address: string): string {
  const bare = address.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const mapped = bare.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (mapped) return mapped[1];
  if (!isIPv6(bare)) return address;
  // A dotted IPv4 tail stands for two groups.
  const groups = (part: string) => (part ? part.split(':').flatMap((g) => (g.includes('.') ? ['0', '0'] : [g])) : []);
  const [head, tail] = bare.split('::');
  const left = groups(head);
  const right = tail === undefined ? [] : groups(tail);
  const full = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return `${full.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}
