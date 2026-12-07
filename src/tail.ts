// @visibling/sdk/tail — a Tail Worker that forwards Cloudflare Workers failures
// into Visibling's error queue.
//
// A Tail Worker sees every invocation of the producer Worker, healthy or not.
// This handler filters to failures only (uncaught exceptions, non-`ok`
// outcomes, HTTP 5xx) and forwards just those as `cf_issues` error items, so
// Visibling stores errors rather than re-storing raw Workers Logs.
//
// The module is intentionally dependency-free at runtime: the shared ingest
// caps are mirrored below rather than imported, keeping the helper cheap to
// bundle into any Worker.

import type { ErrorLevel, IngestItem } from "./types.js";

/** Mirrors the `INGEST_CAPS` fields this handler enforces; `parity.test.ts` guards drift. */
export const TAIL_INGEST_CAPS = {
  maxBatchItems: 100,
  maxBatchBytes: 64 * 1024,
  maxStackChars: 16 * 1024,
  maxEventNameChars: 128,
} as const;

const MAX_BATCH_ITEMS = TAIL_INGEST_CAPS.maxBatchItems;
const MAX_BATCH_BYTES = TAIL_INGEST_CAPS.maxBatchBytes;
const MAX_STACK_CHARS = TAIL_INGEST_CAPS.maxStackChars;
const MAX_EVENT_NAME_CHARS = TAIL_INGEST_CAPS.maxEventNameChars;
const MAX_TYPE_CHARS = 128;
const MAX_MESSAGE_CHARS = 2048;
const MAX_URL_CHARS = 2048;
const MAX_ID_CHARS = 128;
/** Serialized size of `{"items":[]}` plus one separator. */
const BATCH_OVERHEAD = 12;

/** The structural slice of `TraceException` this handler reads. */
export interface TraceException {
  name?: string;
  message?: string;
  stack?: string;
  timestamp?: number;
}

/** The structural slice of `TraceItemFetchEventInfoRequest` this handler reads. */
export interface TraceRequest {
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  cf?: { ray?: string } & Record<string, unknown>;
}

/** The structural slice of `TraceItemFetchEventInfoResponse` this handler reads. */
export interface TraceResponse {
  status?: number;
}

/**
 * The structural slice of Cloudflare's `TraceItem` this handler reads.
 *
 * `event` is deliberately `unknown`: Cloudflare's real type is a union of ten
 * event shapes (fetch, scheduled, queue, alarm, …) and a typed Tail Worker
 * entrypoint hands over exactly that array. Widening here keeps every variant
 * assignable; the accessors below narrow it structurally, so fetch-shaped
 * traces still expose their request/response details.
 */
export interface TraceItem {
  event?: unknown;
  eventTimestamp?: number | null;
  exceptions?: readonly TraceException[] | null;
  outcome?: string | null;
  scriptName?: string | null;
}

/** The slice of Visibling's RPC entrypoint that a Service Binding exposes. */
export interface VisiblingTailServiceBinding {
  ingestBatch(serverKey: string, payload: unknown): Promise<unknown>;
}

/**
 * A Service Binding needs no URL. Without one, `ingestUrl` is required: a
 * self-hosted deployment must never ship its error payload to a default
 * vendor endpoint it did not configure.
 */
export type VisiblingTailConfig = {
  /** Server ingest key (`vis_srv_...`) for the Visibling project. */
  serverKey: string;
} & (
  | { serviceBinding: VisiblingTailServiceBinding; ingestUrl?: string }
  | { serviceBinding?: undefined; ingestUrl: string }
);

export interface VisiblingTailHandler {
  tail(events: readonly TraceItem[]): Promise<void>;
}

const utf8 = new TextEncoder();

function byteLength(value: string): number {
  return utf8.encode(value).byteLength;
}

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nested(record: Record<string, unknown> | null, key: string): Record<string, unknown> | null {
  return record ? asRecord(record[key]) : null;
}

function stringField(record: Record<string, unknown> | null, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" ? value : undefined;
}

function eventOf(item: TraceItem): Record<string, unknown> | null {
  return asRecord(item.event);
}

function requestOf(item: TraceItem): Record<string, unknown> | null {
  return nested(eventOf(item), "request");
}

function responseOf(item: TraceItem): Record<string, unknown> | null {
  return nested(eventOf(item), "response");
}

function statusOf(item: TraceItem): number | undefined {
  const value = responseOf(item)?.["status"];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function headersOf(item: TraceItem): Record<string, unknown> | null {
  return nested(requestOf(item), "headers");
}

function headerValue(
  headers: Record<string, unknown> | null | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted && typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

/** Query strings and fragments are dropped before the URL leaves the Worker. */
function sanitizeUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const cut = value.search(/[?#]/);
  const withoutQuery = cut === -1 ? value : value.slice(0, cut);
  return withoutQuery || undefined;
}

function toIso(timestamp: number | null | undefined): string | undefined {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return undefined;
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** `cf-ray` header wins; the request's `cf.ray` is the fallback. */
function cfRayOf(item: TraceItem): string | undefined {
  const header = headerValue(headersOf(item), "cf-ray");
  if (header) return header;
  const ray = stringField(nested(requestOf(item), "cf"), "ray");
  return ray?.trim() || undefined;
}

/**
 * A trace is an error when the invocation threw, ended with any outcome other
 * than `ok` (CPU/memory/time limit, canceled, script failure), or returned an
 * HTTP 5xx. A clean 2xx/3xx/4xx trace is ignored.
 */
export function isErrorTraceItem(item: TraceItem): boolean {
  if (item.exceptions && item.exceptions.length > 0) return true;
  if (typeof item.outcome === "string" && item.outcome !== "ok") return true;
  const status = statusOf(item);
  return typeof status === "number" && status >= 500;
}

function errorType(item: TraceItem, exception: TraceException | undefined): string {
  const name = exception?.name?.trim();
  if (name) return clip(name, MAX_TYPE_CHARS);
  const status = statusOf(item);
  if (typeof status === "number" && status >= 500) return "WorkerHttpError";
  return "WorkerError";
}

function errorMessage(item: TraceItem, exception: TraceException | undefined): string {
  const message = exception?.message?.trim();
  if (message) return clip(message, MAX_MESSAGE_CHARS);
  const status = statusOf(item);
  if (typeof status === "number" && status >= 500) {
    return `Worker responded with HTTP ${status}`;
  }
  const outcome = item.outcome?.trim() || "unknown";
  return `Worker invocation ended with outcome "${outcome}"`;
}

function errorLevel(item: TraceItem, exception: TraceException | undefined): ErrorLevel {
  if (exception) return "error";
  // An invocation killed by a platform limit is a fatal failure, not a
  // recoverable exception; a plain non-ok outcome stays a normal error.
  const outcome = item.outcome?.trim().toLowerCase();
  if (outcome === "exceededcpu" || outcome === "exceededmemory") return "fatal";
  return "error";
}

/** Convert one failed trace into the ingest error item Visibling understands. */
export function toIngestItem(item: TraceItem): IngestItem {
  const exception = item.exceptions?.[0];
  const type = errorType(item, exception);
  const message = errorMessage(item, exception);
  const request = requestOf(item);
  const status = statusOf(item);
  const method = stringField(request, "method");
  const outcome = item.outcome?.trim();
  const cfRay = cfRayOf(item);
  const url = sanitizeUrl(stringField(request, "url"));
  const stack = exception?.stack;
  const ts = toIso(item.eventTimestamp);

  const props: Record<string, unknown> = {};
  if (item.scriptName) props.scriptName = clip(item.scriptName, MAX_ID_CHARS);
  if (outcome) props.outcome = clip(outcome, MAX_ID_CHARS);
  if (typeof status === "number") props.httpStatus = status;
  if (method) props.method = clip(method, 16);

  return {
    type: "error",
    name: clip(`${type}: ${message}`, MAX_EVENT_NAME_CHARS),
    errorSource: "cf_issues",
    errorLevel: errorLevel(item, exception),
    errorType: type,
    errorMessage: message,
    ...(stack ? { stack: clip(stack, MAX_STACK_CHARS) } : {}),
    ...(url ? { url: clip(url, MAX_URL_CHARS) } : {}),
    ...(cfRay ? { cfRay: clip(cfRay, MAX_ID_CHARS) } : {}),
    ...(ts ? { ts } : {}),
    ...(Object.keys(props).length > 0 ? { props } : {}),
  };
}

/**
 * Partition items into payloads that each serialize within the ingest batch
 * caps. An item too large to fit alone, or one that cannot be serialized, is
 * dropped rather than poisoning its whole batch.
 *
 * Exported for tests: the caps are the contract, and both drop branches need
 * to be pinned so a future change cannot silently discard error data.
 */
export function partitionItems(items: IngestItem[]): IngestItem[][] {
  const partitions: IngestItem[][] = [];
  let current: IngestItem[] = [];
  let bytes = BATCH_OVERHEAD;

  for (const item of items) {
    let json: string;
    try {
      json = JSON.stringify(item);
    } catch {
      continue;
    }
    const size = byteLength(json) + 1;
    if (size + BATCH_OVERHEAD > MAX_BATCH_BYTES) continue;
    if (
      current.length > 0 &&
      (current.length >= MAX_BATCH_ITEMS || bytes + size > MAX_BATCH_BYTES)
    ) {
      partitions.push(current);
      current = [];
      bytes = BATCH_OVERHEAD;
    }
    current.push(item);
    bytes += size;
  }

  if (current.length > 0) partitions.push(current);
  return partitions;
}

/**
 * Build the `tail()` handler to export from a Tail Worker:
 *
 *   export default createVisiblingTailHandler({
 *     serverKey: env.VISIBLING_SERVER_KEY,
 *     ingestUrl: "https://visibling.example.com/api/v1/ingest",
 *   });
 */
export function createVisiblingTailHandler(config: VisiblingTailConfig): VisiblingTailHandler {
  if (!/^vis_srv_.+/.test(config.serverKey)) {
    throw new Error("createVisiblingTailHandler requires a server ingest key (vis_srv_...)");
  }
  if (!config.serviceBinding && !config.ingestUrl) {
    throw new Error(
      "createVisiblingTailHandler requires ingestUrl when no serviceBinding is configured",
    );
  }

  async function forward(items: IngestItem[]): Promise<void> {
    const payload = { items };
    if (config.serviceBinding) {
      // Items carry their own cfRay; a tail batch can span several
      // invocations, so there is no single request-level ray to attach.
      await config.serviceBinding.ingestBatch(config.serverKey, payload);
      return;
    }

    const response = await fetch(config.ingestUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-visibling-key": config.serverKey,
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      console.warn(`[visibling] tail forward rejected with HTTP ${response.status}`);
    }
  }

  async function tail(events: readonly TraceItem[]): Promise<void> {
    const failed = events.filter(isErrorTraceItem);
    if (failed.length === 0) return;

    for (const partition of partitionItems(failed.map(toIngestItem))) {
      try {
        await forward(partition);
      } catch (error) {
        // Tail Worker failures must never affect the producer Worker, and one
        // failed partition must not drop the others.
        console.warn("[visibling] tail forward failed", error);
      }
    }
  }

  return { tail };
}
