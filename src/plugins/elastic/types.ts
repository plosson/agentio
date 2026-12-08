/** One endpoint of the elastic CLI's context: where it is and the API key it takes. */
export interface ElasticEndpoint {
  url: string;
  /** Only `elastic` ever receives it, through an environment variable. */
  apiKey: string;
}

/** At least one endpoint is present. */
export interface ElasticCredentials {
  elasticsearch?: ElasticEndpoint;
  kibana?: ElasticEndpoint;
  cloud?: ElasticEndpoint;
}
