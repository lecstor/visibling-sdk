// @visibling/sdk — public contract scaffold.
// The browser runtime lives in ./browser (exported as
// "@visibling/sdk/browser"); the first-party proxy lives in ./cloudflare
// ("@visibling/sdk/cloudflare") and implements the VisiblingProxyConfig
// contract declared here.

import type { IngestBatch, IngestItem } from "./types.js";

export type { IngestBatch, IngestItem };
export { maskTokenSegments } from "./scrub.js";

export interface VisiblingClientConfig {
  /**
   * First-party proxy base path (recommended), e.g. "/_v".
   * Without `publicKey`, every batch is posted to `<endpoint>/e`.
   */
  endpoint: string;
  /**
   * Optional public ingest key (`vis_pub_...`) for direct browser ingest.
   * When set, `endpoint` is posted to as-is — give it the Visibling ingest URL
   * (e.g. "https://visibling.example/api/v1/ingest") — and is sent as the
   * `x-visibling-key` header instead of going through the first-party proxy.
   */
  publicKey?: string;
  release?: string;
  environment?: string;
  /** Disable all capture and listeners. Default false. */
  disabled?: boolean;
  /**
   * Skip all capture when the browser reports Do Not Track
   * (`navigator.doNotTrack === "1"` or `"yes"`). Default false.
   */
  respectDnt?: boolean;
  /** Auto-capture the initial pageview plus History navigations. Default true. */
  autoPageviews?: boolean;
  /** Auto-capture window error and unhandledrejection events. Default true. */
  captureUnhandledErrors?: boolean;
  /** Sliding session idle window in ms. Default 30 minutes. */
  sessionTimeoutMs?: number;
  /** Items per batch before an immediate flush. Default 20, capped at 100. */
  maxBatchSize?: number;
  /** Automatic flush interval in ms. Default 2000. */
  flushIntervalMs?: number;
  /** Max identical errors per rolling minute, per tab. Default 10. */
  maxIdenticalErrorsPerMinute?: number;
  /**
   * Rewrite every path before it is recorded (pageviews and the `path` on every
   * other event). Query strings and fragments are already dropped; use this when
   * the path itself carries a secret, e.g. `maskTokenSegments` for share or invite
   * tokens. A throwing scrubber records `/` rather than the raw path.
   */
  scrubPath?: (path: string) => string;
}

export interface VisiblingProxyConfig {
  /** Visibling ingest URL, e.g. "https://visibling.com/api/v1/ingest". */
  ingestUrl?: string;
  /** Server ingest key (`vis_srv_...`). */
  serverKey: string;
  release?: string;
  environment?: string;
  /**
   * Rewrite each forwarded item's `path`, server-side, before it reaches Visibling.
   * The proxy is the trust boundary, so masking here also covers an old or tampered
   * browser bundle. A throwing scrubber forwards `/` rather than the raw path.
   */
  scrubPath?: (path: string) => string;
}
