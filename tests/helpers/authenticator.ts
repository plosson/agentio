import { required } from '../../src/utils/required';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';

/** WebAuthn JSON carries base64url strings in place of the browser's binary salts. */
export type WireExtensions = { prf?: { eval?: { first: string }; evalByCredential?: Record<string, { first: string }> } };
export type WireResults = { prf: { enabled?: boolean; results: { first: unknown } } };

/** Minimal CBOR encoder: maps, byte strings, text, ints and negative ints. */
export type Cbor = number | string | Uint8Array | Map<Cbor, Cbor>;

function head(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 0xff]);
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(n, 1);
  return b;
}

export function cbor(v: Cbor): Buffer {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') {
    const t = Buffer.from(v, 'utf-8');
    return Buffer.concat([head(3, t.length), t]);
  }
  if (v instanceof Uint8Array) return Buffer.concat([head(2, v.length), v]);
  return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, val]) => [cbor(k), cbor(val)])]);
}

const sha256 = (...parts: (Uint8Array | string)[]) => {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return h.digest();
};

/** ECDSA P1363 (r||s) to the DER form WebAuthn carries. */
function toDer(raw: Uint8Array): Buffer {
  const int = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    let v = Buffer.from(b.subarray(i));
    if (v[0] & 0x80) v = Buffer.concat([Buffer.from([0]), v]);
    return Buffer.concat([Buffer.from([0x02, v.length]), v]);
  };
  const body = Buffer.concat([int(raw.subarray(0, 32)), int(raw.subarray(32))]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

export interface CeremonyBreaks {
  /** Clear the user-verified flag. */
  uv?: boolean;
  /** Leave PRF out (enabled: false and no results at create, no results at get). */
  prf?: boolean;
  /** The origin written into clientDataJSON. */
  origin?: string;
  /** The RP ID hashed into the authenticator data. */
  rpId?: string;
  /** The counter to report (and remember). */
  counter?: number;
}

/** A software passkey: ES256 key pair, random credential id and PRF secret. */
export class SoftAuthenticator {
  readonly id = randomBytes(32).toString('base64url');
  readonly prfSecret = randomBytes(32);
  counter = 0;
  private keys = crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);

  /**
   * `zeroCounter` keeps the counter at 0, like authenticators that do not count.
   * `prfAtCreate` answers a PRF eval in the creation options at creation, as recent platform
   * authenticators do; without it the create reply only says `enabled`, as older ones do.
   */
  constructor(private opts: { zeroCounter?: boolean; prfAtCreate?: boolean } = {}) {}

  /** What the authenticator returns for a PRF salt (the WebAuthn PRF input hashing). */
  prfOutput(salt: Uint8Array): Buffer {
    return createHmac('sha256', this.prfSecret).update(sha256('WebAuthn PRF\0', salt)).digest();
  }

  private clientData(type: string, challenge: string, origin: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  private authData(rpId: string, flags: number, counter: number, attested?: Buffer): Buffer {
    const c = Buffer.alloc(4);
    c.writeUInt32BE(counter);
    return Buffer.concat([sha256(rpId), Buffer.from([flags]), c, ...(attested ? [attested] : [])]);
  }

  private nextCounter(breaks: CeremonyBreaks): number {
    if (breaks.counter !== undefined) this.counter = breaks.counter;
    else if (!this.opts.zeroCounter) this.counter += 1;
    return this.counter;
  }

  async create(
    options: PublicKeyCredentialCreationOptionsJSON,
    origin: string,
    breaks: CeremonyBreaks = {},
  ): Promise<RegistrationResponseJSON> {
    const jwk = await crypto.subtle.exportKey('jwk', (await this.keys).publicKey);
    const cose = new Map<Cbor, Cbor>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(required(jwk.x), 'base64url')],
      [-3, Buffer.from(required(jwk.y), 'base64url')],
    ]);
    const credId = Buffer.from(this.id, 'base64url');
    const len = Buffer.alloc(2);
    len.writeUInt16BE(credId.length);
    const attested = Buffer.concat([Buffer.alloc(16), len, credId, cbor(cose)]);
    const flags = 0x01 | 0x40 | (breaks.uv === false ? 0 : 0x04);
    const authData = this.authData(breaks.rpId ?? required(options.rp.id), flags, this.nextCounter(breaks), attested);
    const attestationObject = cbor(new Map<Cbor, Cbor>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
    const prf: { enabled: boolean; results?: { first: string } } = { enabled: breaks.prf !== false };
    const salt = (options.extensions as unknown as WireExtensions)?.prf?.eval?.first;
    if (this.opts.prfAtCreate && salt && breaks.prf !== false) {
      prf.results = { first: this.prfOutput(Buffer.from(salt, 'base64url')).toString('base64url') };
    }
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: { prf: prf as unknown as AuthenticationExtensionsPRFOutputs },
      response: {
        clientDataJSON: this.clientData('webauthn.create', options.challenge, breaks.origin ?? origin).toString('base64url'),
        attestationObject: attestationObject.toString('base64url'),
        transports: ['internal'],
      },
    };
  }

  async get(
    options: PublicKeyCredentialRequestOptionsJSON,
    origin: string,
    breaks: CeremonyBreaks = {},
  ): Promise<AuthenticationResponseJSON> {
    const flags = 0x01 | (breaks.uv === false ? 0 : 0x04);
    const authData = this.authData(breaks.rpId ?? required(options.rpId), flags, this.nextCounter(breaks));
    const clientData = this.clientData('webauthn.get', options.challenge, breaks.origin ?? origin);
    const raw = new Uint8Array(
      await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, (await this.keys).privateKey, Buffer.concat([authData, sha256(clientData)])),
    );
    const prf = (options.extensions as unknown as WireExtensions)?.prf;
    const first: string | undefined = prf?.evalByCredential?.[this.id]?.first ?? prf?.eval?.first;
    const clientExtensionResults: Partial<WireResults> = {};
    if (first && breaks.prf !== false) {
      clientExtensionResults.prf = { results: { first: this.prfOutput(Buffer.from(first, 'base64url')).toString('base64url') } };
    }
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: clientExtensionResults as AuthenticationResponseJSON['clientExtensionResults'],
      response: {
        clientDataJSON: clientData.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: toDer(raw).toString('base64url'),
      },
    };
  }
}
