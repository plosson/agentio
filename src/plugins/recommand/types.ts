/**
 * Which kind of Recommand team a key belongs to. A key acts in its own team for life, and a playground
 * never becomes live, so this is read once when the profile is added.
 * - `live`: a production team; documents go over the real Peppol network.
 * - `playground`: a playground with simulated delivery; nothing leaves Recommand.
 * - `test-network`: a playground connected to the Peppol Test Network.
 */
export type RecommandEnvironment = 'live' | 'playground' | 'test-network';

export interface RecommandCredentials {
  /** Where the API answers; the key is only ever sent to this origin. */
  url: string;
  /** The API key id, sent as the Basic username. */
  apiKey: string;
  /** The API key secret, sent as the Basic password. */
  apiSecret: string;
  environment: RecommandEnvironment;
  /** The playground's team id and name; a live team's are not published by the API. */
  teamId?: string;
  teamName?: string;
  /** The company a command acts for when it is given no --company. */
  defaultCompanyId?: string;
}

/** Any JSON object the API answers with. Commands print what Recommand returns, as it returns it. */
export type ApiObject = Record<string, unknown>;

export interface Pagination {
  limit: number;
  page: number;
  total: number;
  totalPages: number;
}

export interface Company extends ApiObject {
  id: string;
  name: string;
  enterpriseNumber: string | null;
  vatNumber: string | null;
  country: string;
  isSmpRecipient: boolean;
  isVerified: boolean;
}

export interface Playground extends ApiObject {
  id: string;
  name: string;
  isPlayground: boolean;
  useTestNetwork: boolean;
}

/** A stored document as the list and get endpoints return it; `parsed` is the document's own fields. */
export interface TransmittedDocument extends ApiObject {
  id: string;
  companyId: string;
  direction: 'incoming' | 'outgoing';
  type: string;
  senderId: string;
  receiverId: string | null;
  readAt: string | null;
  createdAt: string;
  parsed?: ApiObject | null;
  deliveryStatus?: string | null;
  xml?: string | null;
}

export interface DocumentPage {
  documents: TransmittedDocument[];
  pagination: Pagination;
}

/** Bytes the API answered with (a zip, a PDF, an HTML page), with the content type it gave. */
export interface BinaryAnswer {
  bytes: Uint8Array;
  contentType: string;
}
