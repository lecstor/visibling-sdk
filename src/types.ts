// Ingest contract mirrored from `@visibling/shared`.
//
// Published declarations must not reference the private workspace package, so
// the ingest shapes are restated here. `parity.test.ts` asserts they stay
// mutually assignable with `@visibling/shared` and that runtime caps still match.

export type EventType = "pageview" | "track" | "identify" | "error" | "agent";

export type DeviceType = "desktop" | "mobile" | "tablet" | "bot" | "unknown";

export type ErrorSource = "browser" | "worker" | "cf_issues";

export type ErrorLevel = "fatal" | "error" | "warning";

export interface Breadcrumb {
  ts: string;
  category: string;
  message: string;
  data?: Record<string, unknown>;
}

export interface IngestItem {
  eventId?: string;
  type: EventType;
  name: string;
  ts?: string;
  distinctId?: string;
  anonId?: string;
  sessionId?: string;
  release?: string;
  environment?: string;
  path?: string;
  url?: string;
  referrerHost?: string;
  country?: string;
  deviceType?: DeviceType;
  cfRay?: string;
  traceId?: string;
  props?: Record<string, unknown>;
  email?: string;
  userName?: string;
  externalOrgId?: string;
  plan?: string;
  traits?: Record<string, unknown>;
  errorSource?: ErrorSource;
  errorLevel?: ErrorLevel;
  errorType?: string;
  errorMessage?: string;
  stack?: string;
  breadcrumbs?: Breadcrumb[];
}

export interface IngestBatch {
  items: IngestItem[];
}
