import { required } from '../../src/utils/required';
import type { PluginStore } from '../../src/daemon/plugin-store';
import type { SessionHost, SessionLogFields } from '../../src/plugins/types';
import type { BaileysApi, MediaKind, WaAuthState, WaSocket, WaVersion } from '../../src/plugins/whatsapp/types';

type MessageKey = { remoteJid: string; id: string; participant?: string; fromMe: boolean };

/**
 * A stand-in for Baileys: sockets the test drives by emitting the events
 * WhatsApp would, and that record what the session asked of them. No network.
 */
export class FakeSocket implements WaSocket {
  private readonly listeners = new Map<string, Array<(payload: unknown) => void>>();
  readonly ev = {
    on: (event: string, listener: (payload: unknown) => void) => {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    },
    removeAllListeners: (event: string) => { this.listeners.delete(event); },
  };
  user?: { id: string; name?: string };
  sent: Array<{ jid: string; text: string }> = [];
  receipts: MessageKey[][] = [];
  /** Messages asked again from the phone. */
  resendRequests: MessageKey[] = [];
  /** History asked from the phone: how many, older than which message, and its time in ms. */
  historyRequests: Array<{ count: number; oldest: Omit<MessageKey, 'participant'>; oldestTimestampMs: number }> = [];
  /** What the phone answers a resend request with, if anything: emitted as WhatsApp would. */
  phoneHas = new Map<string, unknown>();
  /** Numbers WhatsApp knows, as digits; anything else is not on WhatsApp. */
  registered = new Map<string, string>();
  groups: Record<string, { id: string; subject: string }> = {};
  pairingCodes: string[] = [];
  resyncs = 0;
  loggedOut = false;
  ended = false;
  failSend = false;

  constructor(
    readonly auth: WaAuthState,
    readonly getMessage: (key: { id?: string | null; fromMe?: boolean | null }) => Promise<unknown>,
    readonly version?: WaVersion,
  ) {}

  emit(event: string, payload: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(payload);
  }

  open(id = '33600000000:3@s.whatsapp.net'): void {
    this.user = { id };
    this.emit('connection.update', { connection: 'open' });
  }

  close(statusCode?: number): void {
    this.emit('connection.update', { connection: 'close', lastDisconnect: { error: statusCode === undefined ? undefined : { output: { statusCode } } } });
  }

  async sendMessage(jid: string, content: { text: string }) {
    if (this.failSend) throw new Error('socket dropped');
    this.sent.push({ jid, text: content.text });
    const n = this.sent.length;
    return { key: { id: `SENT${n}`, remoteJid: jid, fromMe: true }, message: { conversation: content.text }, messageTimestamp: 1_800_000_000 + n };
  }

  async onWhatsApp(...numbers: string[]) {
    return numbers.map((n) => (this.registered.has(n) ? { jid: required(this.registered.get(n)), exists: true } : { jid: `${n}@s.whatsapp.net`, exists: false }));
  }

  async readMessages(keys: MessageKey[]) {
    this.receipts.push(keys);
  }

  async requestPlaceholderResend(key: MessageKey) {
    this.resendRequests.push(key);
    const answer = this.phoneHas.get(key.id);
    if (answer) setTimeout(() => this.emit('messages.upsert', { type: 'notify', requestId: 'PDO1', messages: [answer] }), 1);
    return undefined;
  }

  /** The phone answers with what it has of that chat, older than the anchor, as an on-demand history sync. */
  async fetchMessageHistory(count: number, oldest: Omit<MessageKey, 'participant'>, oldestTimestampMs: number) {
    this.historyRequests.push({ count, oldest, oldestTimestampMs });
    const messages = [...this.phoneHas.values()].filter((value) => {
      const m = value as { key: { remoteJid: string }; messageTimestamp: number };
      return m.key.remoteJid === oldest.remoteJid && m.messageTimestamp * 1000 < oldestTimestampMs;
    }).slice(-count);
    setTimeout(() => this.emit('messaging-history.set', { chats: [], contacts: [], messages, syncType: 6 }), 1);
    return 'PDO2';
  }

  async groupFetchAllParticipating() {
    return this.groups;
  }

  async requestPairingCode(phone: string) {
    this.pairingCodes.push(phone);
    return 'ABCD1234';
  }

  async resyncAppState() {
    this.resyncs++;
  }

  async logout() {
    this.loggedOut = true;
  }

  end(): void {
    this.ended = true;
  }
}

export class FakeBaileys implements BaileysApi {
  readonly sockets: FakeSocket[] = [];
  /** Groups every new socket reports, like WhatsApp would after connecting. */
  groups: Record<string, { id: string; subject: string }> = {};

  get last(): FakeSocket {
    return this.sockets[this.sockets.length - 1];
  }

  fetchVersion?: () => Promise<WaVersion | undefined>;

  makeSocket(options: {
    auth: WaAuthState;
    getMessage: (key: { id?: string | null; fromMe?: boolean | null }) => Promise<unknown>;
    version?: WaVersion;
  }): FakeSocket {
    const socket = new FakeSocket(options.auth, options.getMessage, options.version);
    socket.groups = this.groups;
    this.sockets.push(socket);
    return socket;
  }

  initAuthCreds() {
    return { noiseKey: { private: 'n' }, registered: false };
  }

  toJson(value: unknown) {
    return JSON.parse(JSON.stringify(value));
  }

  fromJson(value: unknown) {
    return JSON.parse(JSON.stringify(value));
  }

  appStateSyncKey(value: unknown) {
    return { proto: value };
  }

  /** Files WhatsApp's media servers hold, by direct path. Anything else answers 410 Gone. */
  readonly files = new Map<string, Uint8Array<ArrayBuffer>>();
  downloads: Array<{ kind: MediaKind; directPath: string; mediaKey: string }> = [];

  async downloadMedia(media: { kind: MediaKind; url?: string; directPath: string; mediaKey: string }) {
    this.downloads.push({ kind: media.kind, directPath: media.directPath, mediaKey: media.mediaKey });
    const file = this.files.get(media.directPath);
    if (!file) throw Object.assign(new Error('Failed to fetch stream'), { output: { statusCode: 410 } });
    return file;
  }
}

/** A store in memory, with the JSON round-trip the real one does. */
export function memoryStore(): PluginStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    async get(key) {
      const raw = data.get(key);
      return raw === undefined ? undefined : JSON.parse(raw);
    },
    async set(key, value) {
      if (value === undefined) data.delete(key);
      else data.set(key, JSON.stringify(value));
    },
    async delete(key) {
      data.delete(key);
    },
    async list(prefix) {
      return [...data.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key, value: JSON.parse(required(data.get(key))) }));
    },
  };
}

export function fakeHost(store: PluginStore = memoryStore()): SessionHost & { logs: SessionLogFields[] } {
  const logs: SessionLogFields[] = [];
  return { store, logs, log: (fields) => { logs.push(fields); } };
}

/** Wait until `check` holds, however slow the machine; fail with `what` after `timeoutMs`. */
export async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(2);
  }
}

/** Let queued store writes and timers run. */
export const tick = (ms = 5) => Bun.sleep(ms);
