// @visibling/sdk/server — server-side tracking for routes, jobs and Workers.
//
// Half of a product's important events only exist server-side:
// `signup_completed` with the auth method, `render_succeeded`, an authorised
// device. This helper sends them with a server key over HTTPS or a Cloudflare
// Service Binding, and derives a privacy-preserving anonymous id for
// unauthenticated API callers so they are recognisable for a day without their
// IP ever being stored or transmitted.
//
// Every method is fail-soft: analytics must never turn a working host request
// into a failure. Transport and serialization errors are swallowed, and with a
// Workers `ExecutionContext` delivery runs in `ctx.waitUntil` off the response
// path.
//
// The module is runtime-neutral (Web Crypto and `fetch` only), so it works in
// Cloudflare Workers, Next.js (Node or Edge), Express and Bun.

import type { ErrorLevel, IngestItem } from "./types.js";

/** Mirrors the `INGEST_CAPS` fields this helper enforces; `parity.test.ts` guards drift. */
export const SERVER_INGEST_CAPS = {
  maxEventNameChars: 128,
  maxDistinctIdChars: 256,
  maxStackChars: 16 * 1024,
  maxPropsJsonBytes: 4 * 1024,
  maxTraitsJsonBytes: 8 * 1024,
} as const;

const DEFAULT_ENDPOINT = "https://visibling.com/api/v1/ingest";
/** Mirrors `INGEST_KEY_PREFIXES.server` in `@visibling/shared`; `parity.test.ts` guards drift. */
export const SERVER_KEY_PREFIX = "vis_srv_";

const MAX_SESSION_ID_CHARS = 128;
const MAX_RELEASE_CHARS = 128;
const MAX_ENVIRONMENT_CHARS = 64;
const MAX_PATH_CHARS = 1024;
const MAX_URL_CHARS = 2048;
const MAX_CF_RAY_CHARS = 128;
const MAX_COUNTRY_CHARS = 8;
const MAX_ERROR_TYPE_CHARS = 128;
const MAX_ERROR_MESSAGE_CHARS = 2048;
const MAX_EMAIL_CHARS = 320;
const MAX_USER_NAME_CHARS = 256;
const MAX_EXTERNAL_ORG_ID_CHARS = 256;
const MAX_PLAN_CHARS = 64;

/**
 * Mirrors Zod's `email()` check used by the ingest item schema. An identity
 * email that would fail ingest validation is omitted instead of failing the
 * whole item, because a server key batch is rejected as a unit.
 * `parity.test.ts` guards drift against the shared schema.
 */
export const SERVER_EMAIL_PATTERN =
  /^(?!\.)(?!.*\.\.)([A-Z0-9_'+\-.]*)[A-Z0-9_+-]@([A-Z0-9][A-Z0-9-]*\.)+[A-Z]{2,}$/i;

/** The structural slice of Cloudflare's `ExecutionContext` this helper needs. */
export interface VisiblingExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

/** Same-account transport: bind Visibling's ingest entrypoint and skip the network. */
export interface VisiblingServerServiceBinding {
  ingestBatch(projectKey: string, batch: unknown, meta?: Record<string, unknown>): Promise<unknown>;
}

export interface VisiblingServerConfig {
  /** Server ingest key (`vis_srv_...`). */
  ingestKey: string;
  /** Ingest URL used without a Service Binding. */
  endpoint?: string;
  /** Preferred transport when the app runs in the same Cloudflare account. */
  serviceBinding?: VisiblingServerServiceBinding;
  /** Default environment for every item ("production", "preview", …). */
  environment?: string;
  /** Default release for every item (a version or commit SHA). */
  release?: string;
  /**
   * Secret used to salt daily anonymous ids. Defaults to a value derived from
   * `ingestKey`; set it explicitly when several services must agree on ids.
   */
  anonSecret?: string;
  /**
   * Honour an inbound `X-No-Telemetry: true` request header by skipping the
   * event. Default false: an explicit server-side event is intentional.
   */
  respectNoTelemetry?: boolean;
  /** Injectable `fetch` for tests or custom runtimes. */
  fetch?: typeof fetch;
  /** Injectable clock for tests and deterministic ids. */
  now?: () => Date;
}

export interface VisiblingTrackInput {
  name: string;
  distinctId?: string;
  anonId?: string;
  sessionId?: string;
  path?: string;
  props?: Record<string, unknown>;
  /** The inbound host request, used only for `cf-ray` and country metadata. */
  request?: Request;
  environment?: string;
  release?: string;
  /** Per-call override of the client-level `respectNoTelemetry` setting. */
  respectNoTelemetry?: boolean;
}

export interface VisiblingIdentifyInput {
  distinctId: string;
  anonId?: string;
  email?: string;
  userName?: string;
  externalOrgId?: string;
  plan?: string;
  traits?: Record<string, unknown>;
  request?: Request;
  /** Per-call override of the client-level `respectNoTelemetry` setting. */
  respectNoTelemetry?: boolean;
}

export interface VisiblingExceptionExtra {
  distinctId?: string;
  sessionId?: string;
  path?: string;
  url?: string;
  props?: Record<string, unknown>;
  request?: Request;
  level?: ErrorLevel;
  /** Per-call override of the client-level `respectNoTelemetry` setting. */
  respectNoTelemetry?: boolean;
}

/** Options for {@link VisiblingServer.deriveDailyAnonId}. */
export interface VisiblingDailyAnonOptions {
  /** Separates ids between products/tenants that share one ingest key. */
  scope?: string;
  /** Clock override; defaults to the client's `now`. */
  now?: Date;
}

export interface VisiblingServer {
  /** Sends one `track` item. Never rejects. */
  track(input: VisiblingTrackInput, ctx?: VisiblingExecutionContext): Promise<void>;
  /** Sends one trusted `identify` item. Never rejects. */
  identify(input: VisiblingIdentifyInput, ctx?: VisiblingExecutionContext): Promise<void>;
  /** Sends one `error` item (`errorSource: "worker"`). Never rejects. */
  captureException(
    error: unknown,
    extra?: VisiblingExceptionExtra,
    ctx?: VisiblingExecutionContext,
  ): Promise<void>;
  /**
   * Derives a daily-salted anonymous caller id from the request's IP:
   * `anon:<YYYY-MM-DD>:<16-hex>`, or `anon:<YYYY-MM-DD>:unknown` without an IP
   * header. The raw IP is never returned or transmitted.
   */
  deriveDailyAnonId(request: Request, options?: VisiblingDailyAnonOptions): Promise<string>;
}

const utf8 = new TextEncoder();

function byteLength(value: string): number {
  return utf8.encode(value).byteLength;
}

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

/** A non-empty trimmed string, or undefined for anything else. */
function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function safeString(value: unknown): string {
  try {
    return typeof value === "string" ? value : String(value);
  } catch {
    return "Unknown error";
  }
}

/**
 * Snapshots custom payload data at capture time and drops it when it cannot be
 * represented as a JSON object or would exceed the ingest cap. Losing props is
 * better than losing the event that carries them.
 */
function jsonClone(value: unknown, maxBytes: number): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  try {
    const json = JSON.stringify(value);
    if (!json || json === "null" || byteLength(json) > maxBytes) return undefined;
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

interface CapturedError {
  type: string;
  message: string;
  stack?: string;
}

/** Normalizes anything thrown, including hostile getters, into ingest fields. */
function toCapturedError(value: unknown): CapturedError {
  try {
    if (value instanceof Error) {
      return {
        type: clip(
          typeof value.name === "string" && value.name ? value.name : "Error",
          MAX_ERROR_TYPE_CHARS,
        ),
        message: clip(
          typeof value.message === "string" && value.message ? value.message : "Unknown error",
          MAX_ERROR_MESSAGE_CHARS,
        ),
        stack:
          typeof value.stack === "string" && value.stack
            ? clip(value.stack, SERVER_INGEST_CAPS.maxStackChars)
            : undefined,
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
        type: clip(type, MAX_ERROR_TYPE_CHARS),
        message: clip(message, MAX_ERROR_MESSAGE_CHARS),
        stack:
          typeof candidate.stack === "string" && candidate.stack
            ? clip(candidate.stack, SERVER_INGEST_CAPS.maxStackChars)
            : undefined,
      };
    }
    return {
      type: "Error",
      message: clip(safeString(value ?? "Unknown error"), MAX_ERROR_MESSAGE_CHARS),
    };
  } catch {
    return { type: "Error", message: "Unknown error" };
  }
}

interface RequestMeta {
  cfRay?: string;
  country?: string;
}

/** `request.cf.country` is authoritative; `cf-ipcountry` covers non-Cloudflare hosts. */
function requestMeta(request: Request | undefined): RequestMeta {
  if (!request) return {};
  try {
    const cfRay = clip(request.headers.get("cf-ray")?.trim() ?? "", MAX_CF_RAY_CHARS) || undefined;
    const cf = (request as Request & { cf?: { country?: unknown } }).cf;
    const country =
      typeof cf?.country === "string" && cf.country
        ? cf.country
        : (request.headers.get("cf-ipcountry")?.trim() ?? "");
    return {
      cfRay,
      country: clip(country, MAX_COUNTRY_CHARS) || undefined,
    };
  } catch {
    return {};
  }
}

/** `cf-connecting-ip` wins; a proxy chain falls back to its first hop. */
function callerIp(request: Request): string | undefined {
  try {
    const direct = request.headers.get("cf-connecting-ip")?.trim();
    if (direct) return direct;
    const forwarded = request.headers.get("x-forwarded-for");
    if (!forwarded) return undefined;
    const first = forwarded.split(",")[0]?.trim();
    return first || undefined;
  } catch {
    return undefined;
  }
}

/** True only for an opt-out value; anything else (including absent) allows the event. */
function optedOutByHeader(request: Request | undefined): boolean {
  if (!request) return false;
  try {
    const value = request.headers.get("x-no-telemetry")?.trim().toLowerCase();
    return value === "true" || value === "1" || value === "yes";
  } catch {
    return false;
  }
}

/** A structural check for the RPC entrypoint's flat rejection result. */
function isRejectedResult(result: unknown): result is { ok: false; status?: number } {
  return typeof result === "object" && result !== null && (result as { ok?: unknown }).ok === false;
}

function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/**
 * Builds a server tracking client.
 *
 * Throws only at construction time for a missing/non-server key: a public or
 * source-map key would make every delivery fail after the fact, so it is worth
 * failing loudly once rather than silently dropping every event.
 */
export function createVisiblingServer(config: VisiblingServerConfig): VisiblingServer {
  const rawKey = text(config.ingestKey);
  if (!rawKey || !rawKey.startsWith(SERVER_KEY_PREFIX) || rawKey.length === SERVER_KEY_PREFIX.length) {
    throw new Error(
      `createVisiblingServer requires a server ingest key ("${SERVER_KEY_PREFIX}...")`,
    );
  }
  const ingestKey: string = rawKey;

  const endpoint = (text(config.endpoint) ?? DEFAULT_ENDPOINT).replace(/\/+$/, "");
  const release = text(config.release);
  const environment = text(config.environment);
  const serviceBinding = config.serviceBinding;
  const fetchImpl = config.fetch;
  const anonSecret = text(config.anonSecret) ?? `${ingestKey}:anon`;
  const respectNoTelemetry = config.respectNoTelemetry === true;

  let hmacKey: { secret: string; key: Promise<CryptoKey | undefined> } | undefined;

  function warn(message: string, error?: unknown): void {
    try {
      if (error === undefined) console.warn(message);
      else console.warn(message, error);
    } catch {
      // A broken console must never affect the host request either.
    }
  }

  function currentDate(): Date {
    try {
      const candidate = config.now ? config.now() : new Date();
      if (candidate instanceof Date && !Number.isNaN(candidate.getTime())) return candidate;
    } catch {
      // Fall through to the real clock.
    }
    return new Date();
  }

  function eventTimestamp(): string {
    return currentDate().toISOString();
  }

  function utcDay(date: Date): string {
    try {
      return date.toISOString().slice(0, 10);
    } catch {
      return new Date().toISOString().slice(0, 10);
    }
  }

  /** Respect the configured/per-call opt-out only when the inbound request says so. */
  function telemetryAllowed(request: Request | undefined, override: boolean | undefined): boolean {
    const respect = override ?? respectNoTelemetry;
    return !respect || !optedOutByHeader(request);
  }

  function deliver(item: IngestItem): Promise<void> {
    const payload = { items: [item] };
    return (async () => {
      try {
        const meta = { cfRay: item.cfRay, country: item.country };
        if (serviceBinding) {
          const result = await serviceBinding.ingestBatch(ingestKey, payload, meta);
          // The RPC entrypoint reports a rejection as `{ ok: false, status }`
          // rather than throwing, so an un-inspected result would be silent.
          if (isRejectedResult(result)) {
            warn(`[visibling] server event was rejected over the Service Binding (${result.status})`);
          }
          return;
        }
        // The ingest hop is a fresh edge request, so its own cf-ray and country
        // would replace the caller's. Relay them in the proxy-marked headers the
        // ingest route prefers for a server key; without this the stored row and
        // the error trace lookup get the wrong edge metadata.
        const headers: Record<string, string> = {
          "content-type": "application/json",
          "x-visibling-key": ingestKey,
        };
        if (item.cfRay) {
          headers["cf-ray"] = item.cfRay;
          headers["x-visibling-proxy-cf-ray"] = item.cfRay;
        }
        if (item.country) {
          headers["x-visibling-proxy-country"] = item.country;
        }
        const response = await (fetchImpl ?? globalThis.fetch)(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
        });
        if (!response.ok) {
          warn(`[visibling] server event was rejected with HTTP ${response.status}`);
        }
      } catch (error) {
        warn("[visibling] server event delivery failed", error);
      }
    })();
  }

  function schedule(task: Promise<void>, ctx?: VisiblingExecutionContext): Promise<void> {
    if (ctx && typeof ctx.waitUntil === "function") {
      try {
        ctx.waitUntil(task);
        // Delivery is the runtime's responsibility now: resolving here keeps
        // the host response from waiting on the network.
        return Promise.resolve();
      } catch (error) {
        // A closing execution context must not swallow the caller's request;
        // fall back to awaiting the delivery in the caller's turn.
        warn("[visibling] could not schedule server event delivery", error);
      }
    }
    return task;
  }

  function itemDefaults(): Pick<IngestItem, "ts" | "release" | "environment"> {
    return {
      ts: eventTimestamp(),
      release: release ? clip(release, MAX_RELEASE_CHARS) : undefined,
      environment: environment ? clip(environment, MAX_ENVIRONMENT_CHARS) : undefined,
    };
  }

  async function track(input: VisiblingTrackInput, ctx?: VisiblingExecutionContext): Promise<void> {
    if (!telemetryAllowed(input.request, input.respectNoTelemetry)) return;
    const item: IngestItem = {
      ...itemDefaults(),
      type: "track",
      name: clip(text(input.name) ?? "", SERVER_INGEST_CAPS.maxEventNameChars) || "unnamed",
    };
    const distinctId = text(input.distinctId);
    if (distinctId) item.distinctId = clip(distinctId, SERVER_INGEST_CAPS.maxDistinctIdChars);
    const anonId = text(input.anonId);
    if (anonId) item.anonId = clip(anonId, SERVER_INGEST_CAPS.maxDistinctIdChars);
    const sessionId = text(input.sessionId);
    if (sessionId) item.sessionId = clip(sessionId, MAX_SESSION_ID_CHARS);
    const path = text(input.path);
    if (path) item.path = clip(path, MAX_PATH_CHARS);
    const itemRelease = text(input.release);
    if (itemRelease) item.release = clip(itemRelease, MAX_RELEASE_CHARS);
    const itemEnvironment = text(input.environment);
    if (itemEnvironment) item.environment = clip(itemEnvironment, MAX_ENVIRONMENT_CHARS);
    const props = jsonClone(input.props, SERVER_INGEST_CAPS.maxPropsJsonBytes);
    if (props) item.props = props;
    const meta = requestMeta(input.request);
    if (meta.cfRay) item.cfRay = meta.cfRay;
    if (meta.country) item.country = meta.country;
    return schedule(deliver(item), ctx);
  }

  async function identify(
    input: VisiblingIdentifyInput,
    ctx?: VisiblingExecutionContext,
  ): Promise<void> {
    if (!telemetryAllowed(input.request, input.respectNoTelemetry)) return;
    const distinctId = text(input.distinctId);
    if (!distinctId) return;
    const item: IngestItem = {
      ...itemDefaults(),
      type: "identify",
      name: "$identify",
      distinctId: clip(distinctId, SERVER_INGEST_CAPS.maxDistinctIdChars),
    };
    const anonId = text(input.anonId);
    if (anonId) item.anonId = clip(anonId, SERVER_INGEST_CAPS.maxDistinctIdChars);
    const email = text(input.email);
    // An unusable email fails ingest validation for the item; omit it instead.
    if (email && email.length <= MAX_EMAIL_CHARS && SERVER_EMAIL_PATTERN.test(email)) item.email = email;
    const userName = text(input.userName);
    if (userName) item.userName = clip(userName, MAX_USER_NAME_CHARS);
    const externalOrgId = text(input.externalOrgId);
    if (externalOrgId) item.externalOrgId = clip(externalOrgId, MAX_EXTERNAL_ORG_ID_CHARS);
    const plan = text(input.plan);
    if (plan) item.plan = clip(plan, MAX_PLAN_CHARS);
    const traits = jsonClone(input.traits, SERVER_INGEST_CAPS.maxTraitsJsonBytes);
    if (traits) item.traits = traits;
    const meta = requestMeta(input.request);
    if (meta.cfRay) item.cfRay = meta.cfRay;
    if (meta.country) item.country = meta.country;
    return schedule(deliver(item), ctx);
  }

  async function captureException(
    error: unknown,
    extra: VisiblingExceptionExtra = {},
    ctx?: VisiblingExecutionContext,
  ): Promise<void> {
    if (!telemetryAllowed(extra.request, extra.respectNoTelemetry)) return;
    const captured = toCapturedError(error);
    const item: IngestItem = {
      ...itemDefaults(),
      type: "error",
      name: clip(`${captured.type}: ${captured.message}`, SERVER_INGEST_CAPS.maxEventNameChars),
      errorSource: "worker",
      errorLevel: extra.level === "fatal" || extra.level === "warning" ? extra.level : "error",
      errorType: captured.type,
      errorMessage: captured.message,
    };
    if (captured.stack) item.stack = captured.stack;
    const distinctId = text(extra.distinctId);
    if (distinctId) item.distinctId = clip(distinctId, SERVER_INGEST_CAPS.maxDistinctIdChars);
    const sessionId = text(extra.sessionId);
    if (sessionId) item.sessionId = clip(sessionId, MAX_SESSION_ID_CHARS);
    const path = text(extra.path);
    if (path) item.path = clip(path, MAX_PATH_CHARS);
    const url = text(extra.url);
    if (url) item.url = clip(url, MAX_URL_CHARS);
    const props = jsonClone(extra.props, SERVER_INGEST_CAPS.maxPropsJsonBytes);
    if (props) item.props = props;
    const meta = requestMeta(extra.request);
    if (meta.cfRay) item.cfRay = meta.cfRay;
    if (meta.country) item.country = meta.country;
    return schedule(deliver(item), ctx);
  }

  function hmacKeyFor(secret: string): Promise<CryptoKey | undefined> {
    if (hmacKey?.secret === secret) return hmacKey.key;
    const key = (async () => {
      try {
        const subtle = globalThis.crypto?.subtle;
        if (!subtle) return undefined;
        return await subtle.importKey(
          "raw",
          utf8.encode(secret),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign"],
        );
      } catch {
        return undefined;
      }
    })();
    hmacKey = { secret, key };
    return key;
  }

  async function sign(message: string): Promise<string | undefined> {
    try {
      const key = await hmacKeyFor(anonSecret);
      if (!key) return undefined;
      const signature = await globalThis.crypto.subtle.sign(
        "HMAC",
        key,
        utf8.encode(message),
      );
      // 8 bytes / 16 hex chars: daily-unlinkable at scale, plenty within a day.
      return toHex(new Uint8Array(signature).slice(0, 8));
    } catch {
      return undefined;
    }
  }

  async function deriveDailyAnonId(
    request: Request,
    options: VisiblingDailyAnonOptions = {},
  ): Promise<string> {
    let date = options.now ?? currentDate();
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) date = currentDate();
    const day = utcDay(date);
    const ip = callerIp(request);
    if (!ip) return `anon:${day}:unknown`;
    const signature = await sign(`${day}:${options.scope ?? ""}:${ip}`);
    // A missing Web Crypto (very old Node) degrades to the shared unknown id
    // rather than leaking the raw address into the identifier.
    return signature ? `anon:${day}:${signature}` : `anon:${day}:unknown`;
  }

  return { track, identify, captureException, deriveDailyAnonId };
}
