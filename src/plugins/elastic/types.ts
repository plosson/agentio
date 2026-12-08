/** One Elastic API: where it answers and the API key it takes. */
export interface ElasticEndpoint {
  url: string;
  /** Sent as `Authorization: ApiKey <key>`, only to `url`. */
  apiKey: string;
}

/** At least one endpoint is present. */
export interface ElasticCredentials {
  elasticsearch?: ElasticEndpoint;
  kibana?: ElasticEndpoint;
  cloud?: ElasticEndpoint;
}
