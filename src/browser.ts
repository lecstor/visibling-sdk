// @visibling/sdk/browser — the tiny zero-dependency browser client.
//
// Everything captured here leaves through the host app's own first-party
// proxy (`<endpoint>/e`), so no Visibling URL or server key reaches the browser.
// Types come from the local mirror in ./types: the published bundle carries no
// runtime dependency, which is what keeps it under the 4 KB gzip budget.

import type { Breadcrumb, DeviceType, IngestItem } from "./types.js";
import type { VisiblingClientConfig } from "./index.js";

export { maskTokenSegments } from "./scrub.js";

export interface VisiblingClient {
  /** Captures a custom product event. */
  track(name: string, props?: Record<string, unknown>): void;
  /** Captures a pageview; defaults to the current pathname. */
  pageview(path?: string): void;
  /** Links this anonymous session to a known user. */
  identify(distinctId: string, traits?: Record<string, unknown>): void;
  /** Captures an error (message, stack) with the current breadcrumb trail. */
  captureException(error: unknown, extra?: Record<string, unknown>): void;
  /** Adds one entry to the 20-item breadcrumb ring buffer. */
  addBreadcrumb(category: string, message: string, data?: Record<string, unknown>): void;
  /** Sends everything queued right now. */
  flush(): void;
  /** Flushes, removes every listener, and stops the flush timer. */
  destroy(): void;
}

const ANON_KEY = "vis_anon_id";
const SESSION_KEY = "vis_session";
const BREADCRUMB_LIMIT = 20;
const DEFAULT_FLUSH_MS = 2000;
const DEFAULT_SESSION_MS = 30 * 60 * 1000;
const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_STORM_LIMIT = 10;
const STORM_WINDOW_MS = 60 * 1000;
/**
 * Mirrors the `INGEST_CAPS` fields the browser enforces. Kept local so the
 * published bundle has no runtime import; `parity.test.ts` guards drift.
 */
export const BROWSER_INGEST_CAPS = {
  maxBatchItems: 100,
  maxBatchBytes: 64 * 1024,
} as const;
/** Batches stay under the ingest cap with room for the JSON envelope. */
const MAX_BATCH_BYTES = BROWSER_INGEST_CAPS.maxBatchBytes - 4 * 1024;
/** Serialized size of `{"items":[]}` plus one separator. */
const BATCH_OVERHEAD = 12;

interface ClientStorage {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

interface StoredSession {
  id?: unknown;
  ts?: unknown;
}

interface QueuedItem {
  /** Pre-serialized item: building the batch can never throw on a bad prop. */
  json: string;
  bytes: number;
}

const utf8 = typeof TextEncoder === "undefined" ? undefined : new TextEncoder();

function byteLength(value: string): number {
  return utf8 ? utf8.encode(value).byteLength : value.length;
}

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function randomId(): string {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  } catch {
    // Fall through to the Math.random id: randomUUID needs a secure context.
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * localStorage is not guaranteed: private modes, sandboxed iframes and cookie
 * blockers can make even reading it throw. A client without storage still
 * works for the lifetime of the page, remembering ids in closure state.
 */
function createStorage(): ClientStorage | null {
  try {
    const ls = globalThis.localStorage;
    const probe = "__vis_probe__";
    ls.setItem(probe, "1");
    ls.removeItem(probe);
    return {
      get: (key) => ls.getItem(key),
      set: (key, value) => ls.setItem(key, value),
    };
  } catch {
    return null;
  }
}

/**
 * Snapshots custom payload data (props, traits, breadcrumb data) at capture
 * time: later mutation cannot rewrite a queued event, and a circular, BigInt
 * or otherwise unserializable value is dropped instead of poisoning the batch.
 */
function jsonClone(value: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!value) return undefined;
  try {
    const text = JSON.stringify(value);
    if (!text || text === "null") return undefined;
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Query strings and fragments are dropped, then `scrub` (the app's `scrubPath`)
 * rewrites what is left, for apps whose path segments carry secrets.
 */
function pathFrom(input?: string, scrub?: (path: string) => string): string {
  const path = normalizePath(input ?? globalThis.location?.pathname ?? "/");
  if (!scrub) return path;
  try {
    return normalizePath(scrub(path));
  } catch {
    // Never fall back to the unscrubbed path: it is the thing being protected.
    return "/";
  }
}

function normalizePath(raw: string): string {
  let path = String(raw);
  path = path.split(/[?#]/, 1)[0] || "/";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path) || path.startsWith("//")) {
    try {
      path = new URL(path, "https://visibling.invalid").pathname;
    } catch {
      // Keep the query-free string; it is still a usable path.
    }
  }
  if (!path.startsWith("/")) path = `/${path}`;
  return clip(path, 1024);
}

function referrerHost(): string | undefined {
  try {
    const referrer = globalThis.document?.referrer;
    if (!referrer) return undefined;
    return clip(new URL(referrer).host, 256) || undefined;
  } catch {
    return undefined;
  }
}

const BOT_UA =
  /bot|crawl|spider|slurp|preview|headless|phantomjs|puppeteer|playwright|lighthouse|pingdom|uptime|ahrefs|semrush|curl\/|wget\/|python-requests|python-urllib|go-http-client|java\/|okhttp|node-fetch|axios\/|libwww|http-client|scrapy|facebookexternalhit|ia_archiver/i;
const DESKTOP_UA = /windows nt|macintosh|mac os x|x11|linux|cros|chrome os/i;

/**
 * Do Not Track is a user preference, not a guarantee: only an explicit opt-out
 * counts, and reading it must never throw in a sandboxed frame.
 */
function dntOptedOut(): boolean {
  try {
    const value = globalThis.navigator?.doNotTrack;
    return value === "1" || value === "yes";
  } catch {
    return false;
  }
}

/**
 * Mirrors the shared classifier: bots first, then form factor, then desktop
 * OS tokens. Anything unrecognised stays unset so the server's own UA
 * detection is not overridden by a wrong "desktop" guess.
 */
function currentDeviceType(): DeviceType | undefined {
  const ua = globalThis.navigator?.userAgent ?? "";
  if (!ua) return undefined;
  if (BOT_UA.test(ua)) return "bot";
  if (/iPad|Tablet|Android(?!.*Mobile)/i.test(ua)) return "tablet";
  if (/Mobi|iPhone|iPod|Android/i.test(ua)) return "mobile";
  if (DESKTOP_UA.test(ua)) return "desktop";
  return undefined;
}

interface CapturedError {
  type: string;
  message: string;
  stack?: string;
}

function safeString(value: unknown): string {
  try {
    return typeof value === "string" ? value : String(value);
  } catch {
    return "Unknown error";
  }
}

/** Normalizes anything thrown or rejected into the ingest error fields. */
function toCapturedError(value: unknown): CapturedError {
  try {
    if (value instanceof Error) {
      return {
        type: clip(typeof value.name === "string" && value.name ? value.name : "Error", 128),
        message: clip(
          typeof value.message === "string" && value.message ? value.message : "Unknown error",
          2048,
        ),
        stack: typeof value.stack === "string" && value.stack ? clip(value.stack, 16 * 1024) : undefined,
      };
    }
    if (value && typeof value === "object") {
      const candidate = value as { name?: unknown; message?: unknown; stack?: unknown };
      const type = typeof candidate.name === "string" && candidate.name ? candidate.name : "Error";
      const message =
        typeof candidate.message === "string" && candidate.message
          ? candidate.message
          : safeString(value);
      return {
        type: clip(type, 128),
        message: clip(message, 2048),
        stack:
          typeof candidate.stack === "string" && candidate.stack
            ? clip(candidate.stack, 16 * 1024)
            : undefined,
      };
    }
    return { type: "Error", message: clip(safeString(value ?? "Unknown error"), 2048) };
  } catch {
    // Accessor-throwing or otherwise hostile values must never escape.
    return { type: "Error", message: "Unknown error" };
  }
}

interface HistoryPatch {
  method: "pushState" | "replaceState";
  original: History["pushState"];
  wrapped: History["pushState"];
}

export function createVisiblingClient(config: VisiblingClientConfig): VisiblingClient {
  const disabled = config.disabled === true;
  // An opt-out is treated like `disabled`: nothing is captured, queued or
  // persisted, so a DNT browser never gets an identifier it asked us not to set.
  const optedOut = !disabled && config.respectDnt === true && dntOptedOut();
  const storage = disabled || optedOut ? null : createStorage();
  const sessionTimeoutMs = config.sessionTimeoutMs ?? DEFAULT_SESSION_MS;
  const flushIntervalMs = config.flushIntervalMs ?? DEFAULT_FLUSH_MS;
  const maxBatchSize = Math.min(
    Math.max(config.maxBatchSize ?? DEFAULT_BATCH_SIZE, 1),
    BROWSER_INGEST_CAPS.maxBatchItems,
  );
  const stormLimit = Math.max(config.maxIdenticalErrorsPerMinute ?? DEFAULT_STORM_LIMIT, 1);
  const captureUnhandled = config.captureUnhandledErrors !== false;
  const autoPageviews = config.autoPageviews !== false;

  const queue: QueuedItem[] = [];
  const breadcrumbs: Breadcrumb[] = [];
  const errorWindow = new Map<string, number[]>();
  const historyPatches: HistoryPatch[] = [];
  let queuedBytes = 0;
  let sessionDirty = false;
  let destroyed = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  function stopped(): boolean {
    return destroyed || disabled || optedOut;
  }

  function read(key: string): string | null {
    try {
      return storage?.get(key) ?? null;
    } catch {
      return null;
    }
  }

  function persist(key: string, value: string): void {
    try {
      storage?.set(key, value);
    } catch {
      // In-memory ids are enough; never break the host app over storage.
    }
  }

  const anonId = (() => {
    if (disabled || optedOut) return randomId();
    const stored = read(ANON_KEY);
    if (stored) return clip(stored, 256);
    const id = randomId();
    persist(ANON_KEY, id);
    return id;
  })();

  let session = (() => {
    if (disabled || optedOut) return { id: randomId(), ts: Date.now() };
    const raw = read(SESSION_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as StoredSession;
        const now = Date.now();
        if (
          typeof parsed.id === "string" &&
          parsed.id &&
          typeof parsed.ts === "number" &&
          parsed.ts <= now &&
          now - parsed.ts <= sessionTimeoutMs
        ) {
          return { id: clip(parsed.id, 128), ts: parsed.ts };
        }
      } catch {
        // Corrupt session state is simply replaced.
      }
    }
    return { id: randomId(), ts: Date.now() };
  })();

  /** 30-minute sliding window: activity keeps the session, idleness rotates it. */
  function touchSession(): string {
    const now = Date.now();
    if (now - session.ts > sessionTimeoutMs) session = { id: randomId(), ts: now };
    else session.ts = now;
    sessionDirty = true;
    return session.id;
  }

  /** One storage write per flush instead of one per queued item. */
  function persistSession(): void {
    if (!sessionDirty) return;
    sessionDirty = false;
    persist(SESSION_KEY, JSON.stringify(session));
  }

  function base(): Omit<IngestItem, "type" | "name"> {
    return {
      anonId,
      sessionId: touchSession(),
      ts: new Date().toISOString(),
      release: config.release ? clip(config.release, 128) : undefined,
      environment: config.environment ? clip(config.environment, 64) : undefined,
      path: pathFrom(undefined, config.scrubPath),
      referrerHost: referrerHost(),
      deviceType: currentDeviceType(),
    };
  }

  function endpointUrl(): string {
    const raw = config.endpoint || "/_v";
    // Direct mode posts to the Visibling ingest URL the host configured, not a
    // first-party proxy path, so the `/e` segment must not be appended.
    if (config.publicKey) return raw.replace(/\/+$/, "");
    const queryAt = raw.indexOf("?");
    const path = (queryAt < 0 ? raw : raw.slice(0, queryAt)).replace(/\/+$/, "");
    const search = queryAt < 0 ? "" : raw.slice(queryAt + 1);
    const url = path.endsWith("/e") ? path : `${path}/e`;
    return search ? `${url}?${search}` : url;
  }

  function send(items: QueuedItem[], preferBeacon: boolean): void {
    // Every item was serialized when it entered the queue, so joining them
    // cannot throw: one bad prop can no longer discard a whole batch.
    const body = `{"items":[${items.map((item) => item.json).join(",")}]}`;
    const url = endpointUrl();

    if (preferBeacon && !config.publicKey) {
      // sendBeacon cannot attach the `x-visibling-key` header direct mode needs,
      // so a public-key client falls through to fetch(keepalive) instead.
      try {
        const nav = globalThis.navigator;
        if (nav && typeof nav.sendBeacon === "function") {
          const blob =
            typeof Blob === "undefined" ? body : new Blob([body], { type: "application/json" });
          if (nav.sendBeacon(url, blob)) return;
        }
      } catch {
        // Fall through to fetch(keepalive) when beacon is unavailable.
      }
    }

    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (config.publicKey) headers["x-visibling-key"] = config.publicKey;
      void fetch(url, {
        method: "POST",
        headers,
        body,
        keepalive: true,
      }).catch(() => {
        // Analytics is best-effort; a failed post never surfaces to the app.
      });
    } catch {
      // A synchronous fetch throw (unsupported keepalive) is equally harmless.
    }
  }

  function sendPending(preferBeacon: boolean): void {
    if (!queue.length) return;
    persistSession();
    while (queue.length) {
      const batch: QueuedItem[] = [];
      let bytes = BATCH_OVERHEAD;
      while (queue.length && batch.length < maxBatchSize) {
        const next = queue[0]!;
        if (batch.length && bytes + next.bytes + 1 > MAX_BATCH_BYTES) break;
        queue.shift();
        queuedBytes -= next.bytes;
        batch.push(next);
        bytes += next.bytes + 1;
      }
      send(batch, preferBeacon);
    }
  }

  function serialize(item: IngestItem): QueuedItem | null {
    try {
      const json = JSON.stringify(item);
      if (json === undefined) return null;
      return { json, bytes: byteLength(json) };
    } catch {
      return null;
    }
  }

  function enqueue(item: IngestItem): void {
    if (stopped()) return;
    let entry = serialize(item);
    if (entry && entry.bytes + BATCH_OVERHEAD > MAX_BATCH_BYTES) {
      // Shed the unbounded custom payload before giving up on the event
      // itself: an error report matters more than its context.
      entry =
        serialize({ ...item, breadcrumbs: undefined, props: undefined, traits: undefined }) ?? entry;
    }
    if (!entry || entry.bytes + BATCH_OVERHEAD > MAX_BATCH_BYTES) return;
    queue.push(entry);
    queuedBytes += entry.bytes;
    if (queue.length >= maxBatchSize || queuedBytes >= MAX_BATCH_BYTES) sendPending(false);
  }

  function allowError(type: string, message: string): boolean {
    const now = Date.now();
    const key = `${type}\u0000${message}`;
    const recent = (errorWindow.get(key) ?? []).filter((at) => now - at < STORM_WINDOW_MS);
    if (recent.length >= stormLimit) {
      errorWindow.set(key, recent);
      return false;
    }
    recent.push(now);
    errorWindow.set(key, recent);
    if (errorWindow.size > 100) {
      for (const [otherKey, times] of errorWindow) {
        if (!times.some((at) => now - at < STORM_WINDOW_MS)) errorWindow.delete(otherKey);
      }
    }
    return true;
  }

  function track(name: string, props?: Record<string, unknown>): void {
    if (stopped()) return;
    enqueue({ ...base(), type: "track", name: clip(name, 128) || "unnamed", props: jsonClone(props) });
  }

  function pageview(path?: string): void {
    if (stopped()) return;
    enqueue({ ...base(), type: "pageview", name: "$pageview", path: pathFrom(path, config.scrubPath) });
  }

  function identify(distinctId: string, traits?: Record<string, unknown>): void {
    if (stopped()) return;
    const id = clip(distinctId ?? "", 256);
    if (!id) return;
    enqueue({ ...base(), type: "identify", name: "$identify", distinctId: id, traits: jsonClone(traits) });
  }

  function captureException(error: unknown, extra?: Record<string, unknown>): void {
    if (stopped()) return;
    const captured = toCapturedError(error);
    if (!allowError(captured.type, captured.message)) return;
    enqueue({
      ...base(),
      type: "error",
      name: clip(`${captured.type}: ${captured.message}`, 128),
      errorSource: "browser",
      errorLevel: "error",
      errorType: captured.type,
      errorMessage: captured.message,
      stack: captured.stack,
      breadcrumbs: breadcrumbs.length ? breadcrumbs.slice() : undefined,
      props: jsonClone(extra),
    });
  }

  function addBreadcrumb(
    category: string,
    message: string,
    data?: Record<string, unknown>,
  ): void {
    if (stopped()) return;
    breadcrumbs.push({
      ts: new Date().toISOString(),
      category: clip(category, 64),
      message: clip(message, 512),
      data: jsonClone(data),
    });
    while (breadcrumbs.length > BREADCRUMB_LIMIT) breadcrumbs.shift();
  }

  function flush(): void {
    sendPending(false);
  }

  function onError(event: ErrorEvent): void {
    captureException(event.error ?? event.message, {
      filename: event.filename || undefined,
      lineno: event.lineno || undefined,
      colno: event.colno || undefined,
    });
  }

  function onUnhandledRejection(event: PromiseRejectionEvent): void {
    captureException(event.reason);
  }

  function onVisibilityChange(): void {
    if (globalThis.document?.visibilityState === "hidden") sendPending(true);
  }

  function onPageHide(): void {
    sendPending(true);
  }

  function onPopState(): void {
    pageview();
  }

  function patchHistory(): void {
    const history = globalThis.history;
    if (!history) return;
    for (const method of ["pushState", "replaceState"] as const) {
      const original = history[method];
      const wrapped: History["pushState"] = function (this: History, ...args) {
        original.apply(this, args);
        pageview();
      };
      history[method] = wrapped;
      historyPatches.push({ method, original, wrapped });
    }
    globalThis.window?.addEventListener("popstate", onPopState);
  }

  if (!stopped() && typeof window !== "undefined") {
    if (captureUnhandled) {
      window.addEventListener("error", onError);
      window.addEventListener("unhandledrejection", onUnhandledRejection);
    }
    window.addEventListener("pagehide", onPageHide);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (autoPageviews) {
      patchHistory();
      pageview();
    }
    timer = setInterval(() => sendPending(false), flushIntervalMs);
  }

  function destroy(): void {
    if (destroyed) return;
    sendPending(true);
    destroyed = true;
    if (timer !== undefined) clearInterval(timer);
    if (typeof window !== "undefined") {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("popstate", onPopState);
    }
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    const history = globalThis.history;
    if (history) {
      for (const patch of historyPatches) {
        // Only unpatch if nobody wrapped History after us.
        if (history[patch.method] === patch.wrapped) history[patch.method] = patch.original;
      }
    }
  }

  return { track, pageview, identify, captureException, addBreadcrumb, flush, destroy };
}
