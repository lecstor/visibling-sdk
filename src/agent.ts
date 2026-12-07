// @visibling/sdk/agent — one-file AI-agent and MCP request telemetry.
//
// Customers want to know which agents and MCP clients use their site or server
// from the first hit, without adding latency and without collecting raw IP
// addresses, User-Agent strings, or MCP tool arguments. This module is that
// one-file drop-in: it classifies the request against a small allowlist,
// derives a daily rotating nickname (HMAC of the in-memory IP + coarse UA
// signature), and delivers one `agent` event off the response path.
//
// Zero Node-only imports (Web Crypto, fetch, TextEncoder only), so the same
// entry runs in Cloudflare Workers, the Next.js Edge Runtime, and Node/Express.
// Every code path is fail-soft: telemetry can never fail or slow the host app.

import {
  classifyAgentRequest,
  deriveDailyAgentIdentity,
} from "./agent-classify.js";
import type { IngestItem } from "./types.js";
export { maskTokenSegments } from "./scrub.js";

/** Mirrors the ingest caps this helper relies on; `parity.test.ts` guards drift. */
export const AGENT_INGEST_CAPS = {
  maxEventNameChars: 128,
  maxDistinctIdChars: 256,
  maxPropsJsonBytes: 4 * 1024,
} as const;

/** Mirrors `INGEST_KEY_PREFIXES.server` in `@visibling/shared`. */
export const AGENT_KEY_PREFIX = "vis_srv_";

export const AGENT_EVENT_NAMES = {
  request: "$agent_request",
  mcpCall: "$mcp_call",
} as const;

const DEFAULT_ENDPOINT = "https://visibling.com/api/v1/ingest";
const DEFAULT_MCP_PATH = "/mcp";
const DEFAULT_MAX_BODY_INSPECT_BYTES = 16_384;

/** Paths that can never carry agent traffic worth a network round trip. */
const DEFAULT_IGNORE_PATHS: readonly string[] = ["/_v", "/_next", "/favicon.ico"];

/**
 * Static asset suffixes. `text/html`, `.txt`, and `.json` are deliberately
 * absent: `/llms.txt` and MCP `/.well-known/*.json` are agent signals, and an
 * API path ending in `.json` is still an API request.
 */
const STATIC_ASSET_SUFFIX =
  /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|mp4|m4v|webm|ogg|mp3|wav|flac)$/i;

/*
 * Names are compared (and stored) lowercased, so the camel-cased spec methods
 * appear here in lowercase too.
 */
const MCP_METHODS: ReadonlySet<string> = new Set([
  "initialize",
  "ping",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/read",
  "resources/templates/list",
  "resources/subscribe",
  "resources/unsubscribe",
  "prompts/list",
  "prompts/get",
  "completion/complete",
  "logging/setlevel",
  "sampling/createmessage",
  "elicitation/create",
  "roots/list",
  "tasks/get",
  "tasks/result",
  "tasks/cancel",
  "tasks/list",
  "notifications/initialized",
  "notifications/cancelled",
  "notifications/progress",
  "notifications/message",
  "notifications/resources/updated",
  "notifications/resources/list_changed",
  "notifications/tools/list_changed",
  "notifications/prompts/list_changed",
  "notifications/roots/list_changed",
]);

const MAX_PATH_CHARS = 1024;
const MAX_CF_RAY_CHARS = 128;
const MAX_COUNTRY_CHARS = 8;
const MAX_RELEASE_CHARS = 128;
const MAX_ENVIRONMENT_CHARS = 64;
const MAX_METHOD_CHARS = 16;
const MAX_TOOL_CHARS = 64;
const MAX_CLIENT_NAME_CHARS = 128;
const MAX_IP_CHARS = 64;
const MAX_CONTENT_TYPE_CHARS = 64;

/** The slice of Cloudflare's `ExecutionContext` this helper needs. */
export interface VisiblingAgentExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

/** Same-account transport: bind Visibling's ingest entrypoint and skip the network. */
export interface VisiblingAgentServiceBinding {
  ingestBatch(projectKey: string, batch: unknown, meta?: Record<string, unknown>): Promise<unknown>;
}

export interface VisiblingAgentRequestMeta {
  /**
   * The framework's resolved client IP (`req.ip` in Express). Only ever fed to
   * the in-memory HMAC; never stored or transmitted.
   */
  ip?: string | null;
  /**
   * An already-parsed request body (Express `req.body`), when the host has one.
   * Used instead of cloning the request so MCP JSON-RPC metadata is available
   * where a body stream is not. Only a JSON object is inspected.
   */
  body?: unknown;
}

export type VisiblingAgentClientResolver = (
  request: Request,
) => string | null | undefined | Promise<string | null | undefined>;

export interface VisiblingAgentTrackerOptions {
  /** Server ingest key (`vis_srv_...`). Agent telemetry is server-credential only. */
  ingestKey: string;
  /** Ingest URL used without a Service Binding. */
  endpoint?: string;
  /** Preferred transport when the app runs in the same Cloudflare account. */
  serviceBinding?: VisiblingAgentServiceBinding;
  /**
   * Secret used to salt daily nicknames. Defaults to a value derived from
   * `ingestKey`, so one-file setup works without extra configuration.
   */
  nicknameSecret?: string;
  /**
   * Path prefixes treated as MCP endpoints. Defaults to `["/mcp"]`; pass `[]`
   * to disable MCP path detection entirely. A matching `POST` with
   * `content-type: application/json` has its JSON-RPC method and tool name
   * inspected. Entries are path prefixes; a missing leading slash is added.
   */
  mcpPaths?: readonly string[];
  /**
   * Optional resolver for stateless MCP endpoints, where `tools/call` carries
   * no `initialize` clientInfo and the User-Agent is generic. Resolve the OAuth
   * `azp` client name (or a custom header) here; the result is allowlist-
   * normalized and the raw string is never stored. A thrown resolver is
   * swallowed and treated as unknown.
   */
  resolveClient?: VisiblingAgentClientResolver;
  /**
   * Explicit client header (`<kind>/<version>`, e.g. `x-makespdf-client`),
   * parsed only when `resolveClient` is not set. Contents are allowlist-
   * normalized and never stored raw.
   */
  clientHeader?: string;
  /**
   * Honour an inbound `X-No-Telemetry: true|1|yes` header by skipping
   * telemetry with zero network I/O. Default true.
   */
  respectNoTelemetry?: boolean;
  /**
   * Upper bound on the cloned body inspected for MCP JSON-RPC metadata.
   * Default 16 384 bytes; anything larger is left unread.
   */
  maxBodyInspectBytes?: number;
  /**
   * Extra path prefixes to ignore, in addition to the built-in `/_v`, `/_next`,
   * `/favicon.ico` and static-asset suffixes. Entries are path prefixes; a
   * missing leading slash is added (`"health"` matches `/health/live`).
   */
  ignorePaths?: readonly string[];
  /**
   * Rewrite the recorded path, e.g. `maskTokenSegments` when share or invite
   * tokens live in the path. The query string is already dropped. Ignore and MCP
   * path matching still use the real path; only what is stored is rewritten. A
   * throwing scrubber records `/` rather than the raw path.
   */
  scrubPath?: (path: string) => string;
  environment?: string;
  release?: string;
  /** Injectable `fetch` for tests or custom runtimes. */
  fetch?: typeof fetch;
  /** Injectable clock for deterministic tests and daily rotation. */
  now?: () => Date;
}

export type VisiblingAgentResponse = Response | { status?: number } | null;

export interface VisiblingAgentCapture {
  /** False when `begin` already decided this request cannot be telemetry. */
  readonly active: boolean;
  /**
   * Delivers (or skips) telemetry for this request/response pair. Never
   * rejects, so it is safe to hand straight to `waitUntil`.
   */
  finish(response?: VisiblingAgentResponse): Promise<void>;
}

export interface VisiblingAgentTracker {
  /**
   * Start observing a request. Call it before the host handler consumes the
   * body: a potential MCP body is cloned here so inspection cannot disturb the
   * stream the host app receives.
   */
  begin(request: Request, meta?: VisiblingAgentRequestMeta): VisiblingAgentCapture;
}

interface McpRequestMetadata {
  method: string;
  tool?: string;
  clientName?: string;
  contentType: string;
}

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function clipText(value: unknown, max: number): string | undefined {
  const raw = text(value);
  return raw ? clip(raw, max) : undefined;
}

function warn(message: string, error?: unknown): void {
  try {
    if (error === undefined) console.warn(message);
    else console.warn(message, error);
  } catch {
    // A broken console must never affect the host request.
  }
}

function header(request: Request, name: string): string | undefined {
  try {
    return request.headers.get(name) ?? undefined;
  } catch {
    return undefined;
  }
}

/** The query-free pathname: query strings can carry tokens and are never stored. */
function requestPath(request: Request): string {
  try {
    return new URL(request.url).pathname || "/";
  } catch {
    return "";
  }
}

/**
 * Boundary-aware prefix matching: `/mcp` matches `/mcp` and `/mcp/sse`, but
 * never `/mcp-other`, and `/_next` matches `/_next/static/...`.
 */
/** The app's `scrubPath` result, or `/` when it throws: never the raw path. */
function scrubbedPath(path: string, scrub: (path: string) => string): string {
  try {
    const next = String(scrub(path)).split(/[?#]/, 1)[0] || "/";
    return next.startsWith("/") ? next : `/${next}`;
  } catch {
    return "/";
  }
}

function matchesPath(path: string, entries: readonly string[]): boolean {
  const candidate = path.toLowerCase();
  return entries.some((entry) => {
    const raw = entry.trim();
    if (!raw) return false;
    let prefix = raw.toLowerCase().replace(/\/+$/, "");
    if (!prefix) return false;
    // Normalize the accepted form: `/health` and `health` mean the same
    // prefix, so a configuration typo cannot silently disable an ignore.
    if (!prefix.startsWith("/")) prefix = `/${prefix}`;
    return candidate === prefix || candidate.startsWith(`${prefix}/`);
  });
}

function optedOutByHeader(request: Request): boolean {
  const value = header(request, "x-no-telemetry")?.trim().toLowerCase();
  return value === "true" || value === "1" || value === "yes";
}

function baseMediaType(value: string | undefined): string {
  if (!value) return "";
  return clip(value.split(";", 1)[0]?.trim().toLowerCase() ?? "", MAX_CONTENT_TYPE_CHARS);
}

/** `cf-connecting-ip` wins; a proxy chain falls back to its first hop. */
function callerIp(request: Request, override?: string | null): string | undefined {
  const explicit = text(override);
  if (explicit) return clip(explicit, MAX_IP_CHARS);

  const direct = text(header(request, "cf-connecting-ip"));
  if (direct) return clip(direct, MAX_IP_CHARS);

  const forwarded = header(request, "x-forwarded-for");
  if (!forwarded) return undefined;
  const first = forwarded.split(",")[0]?.trim();
  return first ? clip(first, MAX_IP_CHARS) : undefined;
}

/** `request.cf.country` is authoritative; `cf-ipcountry` covers other hosts. */
function requestCountry(request: Request): string | undefined {
  try {
    const cf = (request as Request & { cf?: { country?: unknown } }).cf;
    if (typeof cf?.country === "string" && cf.country) {
      return clip(cf.country, MAX_COUNTRY_CHARS);
    }
  } catch {
    // Fall through to the header.
  }
  return clipText(header(request, "cf-ipcountry"), MAX_COUNTRY_CHARS);
}

/**
 * Coarse, low-cardinality UA signature for the HMAC fingerprint. The raw UA is
 * never part of the input: two `claude-code` builds on the same platform land
 * on the same daily identity even if their patch versions differ.
 */
function coarseUaSignature(userAgent: string | undefined): string {
  if (!userAgent) return "unknown";

  const ua = userAgent.toLowerCase();
  const platform = ua.includes("android")
    ? "android"
    : ua.includes("iphone") || ua.includes("ipad") || ua.includes("ios")
      ? "ios"
      : ua.includes("windows")
        ? "windows"
        : ua.includes("macintosh") || ua.includes("mac os x")
          ? "macos"
          : ua.includes("linux")
            ? "linux"
            : "other";

  const products: ReadonlyArray<readonly [string, RegExp]> = [
    ["claude-code", /claude-code\/?(\d+)/i],
    ["claude", /claude\/?(\d+)/i],
    ["cursor", /cursor\/?(\d+)/i],
    ["vscode", /(?:vscode|visual studio code)\/?(\d+)/i],
    ["zed", /\bzed\/?(\d+)/i],
    ["cline", /\bcline\/?(\d+)/i],
    ["windsurf", /windsurf\/?(\d+)/i],
    ["continue", /\bcontinue\/?(\d+)/i],
    ["roo", /\broo(?:[-_ ]?code)?\/?(\d+)/i],
    ["codex", /codex[_/ ]?([a-z]+|\d+)/i],
    ["mcp", /mcp-client\/?(\d+)/i],
    ["curl", /curl\/?(\d+)/i],
    ["axios", /axios\/?(\d+)/i],
    ["node-fetch", /node-fetch\/?(\d+)/i],
    ["undici", /undici\/?(\d+)/i],
    ["python-requests", /python-requests\/?(\d+)/i],
    ["go-http-client", /go-http-client\/?(\d+)/i],
    ["okhttp", /okhttp\/?(\d+)/i],
    ["postmanruntime", /postmanruntime\/?(\d+)/i],
  ];

  for (const [name, pattern] of products) {
    const match = pattern.exec(userAgent);
    if (match) return `${name}/${match[1] ?? "0"}/${platform}`;
  }

  const engine =
    ua.includes("chrome") ? "chrome"
    : ua.includes("firefox") ? "firefox"
    : ua.includes("safari") ? "safari"
    : "other";
  return `${engine}/${platform}`;
}

function outcomeFor(status: number | undefined): string {
  if (status === undefined) return "unknown";
  if (status >= 500) return "server_error";
  if (status >= 400) return "client_error";
  return "ok";
}

function readStatus(response: VisiblingAgentResponse | undefined): number | undefined {
  if (!response) return undefined;
  let status: unknown;
  try {
    status = (response as { status?: unknown }).status;
  } catch {
    return undefined;
  }
  return typeof status === "number" && Number.isFinite(status)
    ? Math.trunc(status)
    : undefined;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function isRejectedResult(result: unknown): result is { ok: false; status?: number } {
  return typeof result === "object" && result !== null && (result as { ok?: unknown }).ok === false;
}

/**
 * Read at most `maxBytes` from a cloned request body, cancelling the stream the
 * moment the cap is crossed. Returns null on oversize, decode failure, or a
 * bodyless request — inspection never becomes an unbounded read.
 */
async function readLimitedBody(request: Request, maxBytes: number): Promise<string | null> {
  if (maxBytes <= 0) return null;

  let body: ReadableStream<Uint8Array> | null;
  try {
    body = request.body;
  } catch {
    return null;
  }
  if (!body) return null;

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = body.getReader();
  } catch {
    return null;
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // The stream may already be closed; nothing to clean up.
        }
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // A cancelled reader has already released its lock.
    }
  }

  if (total === 0) return null;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder().decode(merged);
  } catch {
    return null;
  }
}

/**
 * Extract only the metadata this SDK persists from an already-parsed MCP
 * JSON-RPC envelope. The Express adapter hands the host's parsed `req.body`
 * here so it gets the same metadata without a second read.
 *
 * `params.arguments` (tool inputs) is deliberately never read, copied, or
 * returned: the envelope is inspected only for `method`, `tools/call`'s
 * `params.name`, and `initialize`'s `params.clientInfo.name`. A batch envelope
 * is not an object and is not inspected.
 */
function inspectMcpPayload(payload: unknown, contentType: string): McpRequestMetadata | null {
  if (!isJsonObject(payload)) return null;

  const rawMethod = text(payload.method)?.toLowerCase();
  if (!rawMethod) return null;
  const method = MCP_METHODS.has(rawMethod) ? rawMethod : "other";

  const params = isJsonObject(payload.params) ? payload.params : null;

  // Tool inputs live under `params.arguments`; only the tool's name is read.
  const tool =
    method === "tools/call" ? clipText(asString(params?.name), MAX_TOOL_CHARS) : undefined;

  const clientInfo = isJsonObject(params?.clientInfo) ? params.clientInfo : null;
  const clientName =
    method === "initialize"
      ? clipText(asString(clientInfo?.name), MAX_CLIENT_NAME_CHARS)
      : undefined;

  return { method, tool, clientName, contentType };
}

/** Read and parse at most `maxBytes` of a cloned request body, then inspect. */
async function inspectMcpBody(
  request: Request,
  maxBytes: number,
  contentType: string,
): Promise<McpRequestMetadata | null> {
  const raw = await readLimitedBody(request, maxBytes);
  if (!raw) return null;

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return null;
  }
  return inspectMcpPayload(payload, contentType);
}

/**
 * Builds the core tracker. Throws only at construction time for a missing or
 * non-server ingest key: agent telemetry is a server-credential feature, so a
 * public key would drop every event after the fact.
 */
export function createVisiblingAgentTracker(
  config: VisiblingAgentTrackerOptions,
): VisiblingAgentTracker {
  const rawKey = text(config.ingestKey);
  if (
    !rawKey ||
    !rawKey.startsWith(AGENT_KEY_PREFIX) ||
    rawKey.length === AGENT_KEY_PREFIX.length
  ) {
    throw new Error(
      `createVisiblingAgentTracker requires a server ingest key ("${AGENT_KEY_PREFIX}...")`,
    );
  }
  const ingestKey: string = rawKey;

  const endpoint = (text(config.endpoint) ?? DEFAULT_ENDPOINT).replace(/\/+$/, "");
  const nicknameSecret = text(config.nicknameSecret) ?? `${ingestKey}:agent`;
  // `undefined` means the default; an explicit `[]` disables MCP detection.
  const mcpPaths =
    config.mcpPaths !== undefined ? [...config.mcpPaths] : [DEFAULT_MCP_PATH];
  const extraIgnorePaths = config.ignorePaths ? [...config.ignorePaths] : [];
  const scrubPath = config.scrubPath;
  const serviceBinding = config.serviceBinding;
  const resolveClient = config.resolveClient;
  // Documented precedence: an explicit resolver replaces the simple header.
  const clientHeader = resolveClient ? undefined : text(config.clientHeader);
  const respectNoTelemetry = config.respectNoTelemetry !== false;
  const maxBodyInspectBytes = Number.isFinite(config.maxBodyInspectBytes)
    ? Math.max(0, Math.floor(config.maxBodyInspectBytes as number))
    : DEFAULT_MAX_BODY_INSPECT_BYTES;
  const fetchImpl = config.fetch;
  const environment = clipText(config.environment, MAX_ENVIRONMENT_CHARS);
  const release = clipText(config.release, MAX_RELEASE_CHARS);

  function currentDate(): Date {
    try {
      const candidate = config.now ? config.now() : new Date();
      if (candidate instanceof Date && !Number.isNaN(candidate.getTime())) return candidate;
    } catch {
      // Fall through to the real clock.
    }
    return new Date();
  }

  function utcDay(date: Date): string {
    try {
      return date.toISOString().slice(0, 10);
    } catch {
      return new Date().toISOString().slice(0, 10);
    }
  }

  function isIgnored(path: string): boolean {
    if (STATIC_ASSET_SUFFIX.test(path)) return true;
    return matchesPath(path, DEFAULT_IGNORE_PATHS) || matchesPath(path, extraIgnorePaths);
  }

  async function deliver(item: IngestItem): Promise<void> {
    const payload = { items: [item] };
    try {
      const meta: Record<string, unknown> = {};
      if (item.cfRay) meta.cfRay = item.cfRay;
      if (item.country) meta.country = item.country;

      if (serviceBinding) {
        const result = await serviceBinding.ingestBatch(
          ingestKey,
          payload,
          Object.keys(meta).length > 0 ? meta : undefined,
        );
        if (isRejectedResult(result)) {
          warn(`[visibling] agent event was rejected over the Service Binding (${result.status})`);
        }
        return;
      }

      // The ingest hop is a fresh edge request; relay the caller's edge
      // metadata in the proxy-marked headers the ingest route trusts.
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-visibling-key": ingestKey,
      };
      if (item.cfRay) {
        headers["cf-ray"] = item.cfRay;
        headers["x-visibling-proxy-cf-ray"] = item.cfRay;
      }
      if (item.country) headers["x-visibling-proxy-country"] = item.country;

      const response = await (fetchImpl ?? globalThis.fetch)(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        warn(`[visibling] agent event was rejected with HTTP ${response.status}`);
      }
    } catch (error) {
      warn("[visibling] agent event delivery failed", error);
    }
  }

  const noop: VisiblingAgentCapture = {
    active: false,
    finish: () => Promise.resolve(),
  };

  function begin(
    request: Request,
    meta: VisiblingAgentRequestMeta = {},
  ): VisiblingAgentCapture {
    try {
      if (respectNoTelemetry && optedOutByHeader(request)) return noop;

      const path = requestPath(request);
      if (!path || isIgnored(path)) return noop;

      const method = (request.method || "GET").toUpperCase();
      const userAgent = header(request, "user-agent");
      const accept = header(request, "accept");
      const contentType = baseMediaType(header(request, "content-type"));
      const mcpPath = matchesPath(path, mcpPaths);
      const mcpSignal =
        mcpPath ||
        header(request, "mcp-session-id") !== undefined ||
        header(request, "mcp-protocol-version") !== undefined;

      const headerClient = clientHeader
        ? parseClientHeader(header(request, clientHeader))
        : undefined;

      const early = classifyAgentRequest({
        userAgent,
        accept,
        path,
        mcpClientName: headerClient,
        hasMcpHeader: mcpSignal,
      });
      // A plain human page request with no resolver has nothing to contribute:
      // skip before cloning, timing, or touching the network.
      if (!early.detected && !mcpPath && !resolveClient) return noop;

      const declaredBytes = Number(header(request, "content-length") ?? "");
      const declaredTooLarge =
        Number.isFinite(declaredBytes) && declaredBytes > maxBodyInspectBytes;
      const inspectBody =
        mcpPath &&
        method === "POST" &&
        contentType === "application/json" &&
        !declaredTooLarge;

      // An Express host has already parsed the body. Reuse that object rather
      // than cloning (there is no stream to clone) — inspectMcpPayload reads
      // only the method and two names from it.
      const parsedBody = inspectBody && isJsonObject(meta.body) ? meta.body : undefined;

      // Clone before the host handler consumes the body: the clone is the only
      // branch inspection reads, so the upstream stream stays untouched.
      let bodyCopy: Request | undefined;
      if (inspectBody && !parsedBody) {
        try {
          // The cast keeps this compiling under both DOM and Workers `Request` typings.
          bodyCopy = request.clone() as Request;
        } catch {
          bodyCopy = undefined;
        }
      }

      const startedAt = currentDate().getTime();
      const ip = callerIp(request, meta.ip);
      const country = requestCountry(request);
      const cfRay = clipText(header(request, "cf-ray"), MAX_CF_RAY_CHARS);

      async function run(observed: VisiblingAgentResponse | undefined): Promise<void> {
        try {
          const finishedAt = currentDate();
          // Telemetry work below must not inflate the measured handling time.
          const durationMs = Math.max(0, finishedAt.getTime() - startedAt);

          const [mcp, resolvedClient] = await Promise.all([
            parsedBody
              ? Promise.resolve(inspectMcpPayload(parsedBody, contentType))
              : bodyCopy
                ? inspectMcpBody(bodyCopy, maxBodyInspectBytes, contentType).catch(() => null)
                : Promise.resolve(null),
            resolveClient
              ? Promise.resolve()
                  .then(() => resolveClient(request))
                  .then((value) => clipText(value, MAX_CLIENT_NAME_CHARS))
                  .catch(() => undefined)
              : Promise.resolve(headerClient),
          ]);

          const clientName = mcp?.clientName ?? resolvedClient;
          const classification = classifyAgentRequest({
            userAgent,
            accept,
            path,
            mcpClientName: clientName,
            hasMcpHeader: mcpSignal,
          });
          const isMcp = mcpSignal || mcp !== null;
          if (!classification.detected && !isMcp) return;

          const family = classification.family ?? "mcp-client";
          const kind = classification.kind ?? "mcp";

          let identity;
          try {
            identity = await deriveDailyAgentIdentity({
              secret: nicknameSecret,
              utcDate: utcDay(finishedAt),
              family,
              fingerprintInput: `${ip ?? ""}|${coarseUaSignature(userAgent)}`,
            });
          } catch {
            // No Web Crypto (or a broken clock): drop telemetry, never throw.
            return;
          }

          const status = readStatus(observed);
          const props: Record<string, unknown> = {
            agent_family: family,
            agent_kind: kind,
            nickname: identity.nickname,
            method: clip(method, MAX_METHOD_CHARS),
            duration_ms: durationMs,
            outcome: outcomeFor(status),
          };
          if (status !== undefined) props.status = status;
          if (mcp) {
            props.mcp_method = mcp.method;
            if (mcp.tool) props.mcp_tool = mcp.tool;
            props.content_type = mcp.contentType;
          } else if (inspectBody) {
            props.content_type = contentType;
          }

          const item: IngestItem = {
            type: "agent",
            name: isMcp ? AGENT_EVENT_NAMES.mcpCall : AGENT_EVENT_NAMES.request,
            ts: finishedAt.toISOString(),
            distinctId: clip(identity.distinctId, AGENT_INGEST_CAPS.maxDistinctIdChars),
            sessionId: clip(identity.sessionId, 128),
            path: clip(scrubPath ? scrubbedPath(path, scrubPath) : path, MAX_PATH_CHARS),
            ...(country ? { country } : {}),
            ...(cfRay ? { cfRay } : {}),
            ...(environment ? { environment } : {}),
            ...(release ? { release } : {}),
            props,
          };

          await deliver(item);
        } catch (error) {
          warn("[visibling] agent telemetry failed", error);
        }
      }

      return {
        active: true,
        finish(response) {
          // Never rejects: callers hand this straight to waitUntil.
          return run(response).catch(() => undefined);
        },
      };
    } catch (error) {
      warn("[visibling] agent telemetry setup failed", error);
      return noop;
    }
  }

  return { begin };
}

function parseClientHeader(value: string | undefined): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  const kind = raw.split("/", 1)[0]?.trim();
  return kind ? clip(kind, MAX_CLIENT_NAME_CHARS) : undefined;
}

/** Structural slice of Next.js's `NextFetchEvent`. */
export interface VisiblingNextFetchEvent {
  waitUntil?(promise: Promise<unknown>): void;
}

/**
 * A Next.js middleware. Generic over the request, event, and response types so
 * a real `NextMiddleware` (`NextRequest`/`NextFetchEvent`/`NextResponse`) is
 * accepted without this published package depending on `next`.
 */
export type VisiblingNextMiddleware<
  Req extends Request = Request,
  Evt extends VisiblingNextFetchEvent = VisiblingNextFetchEvent,
  Res extends Response = Response,
> = (
  request: Req,
  event: Evt,
) => Res | undefined | void | Promise<Res | undefined | void>;

/** The standalone form: Next still supplies the event, but callers need not. */
export type VisiblingNextStandaloneMiddleware<
  Req extends Request = Request,
  Evt extends VisiblingNextFetchEvent = VisiblingNextFetchEvent,
  Res extends Response = Response,
> = (
  request: Req,
  event?: Evt,
) => Res | undefined | void | Promise<Res | undefined | void>;

/** Any runtime middleware; used only as an assignability constraint. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyNextMiddleware = (request: any, event: any) => any;

/**
 * Structural slice of a Cloudflare Worker fetch handler. `Ctx` is inferred from
 * the wrapped handler so an `ExecutionContext` (or any richer runtime context)
 * is accepted without the published package depending on Workers types.
 */
export type VisiblingWorkerFetch<
  Env = unknown,
  Ctx extends VisiblingAgentExecutionContext = VisiblingAgentExecutionContext,
> = (request: Request, env: Env, ctx: Ctx) => Response | Promise<Response>;

export interface VisiblingWorkerHandler<
  Env = unknown,
  Ctx extends VisiblingAgentExecutionContext = VisiblingAgentExecutionContext,
> {
  fetch?: VisiblingWorkerFetch<Env, Ctx>;
}

/** Any runtime fetch function; used only as an assignability constraint. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyWorkerFetch = (...args: any[]) => Response | Promise<Response>;

/**
 * Schedule a capture without holding the response. `waitUntil` keeps the
 * runtime alive for the delivery where it exists; elsewhere the promise floats
 * (it never rejects) rather than adding latency to the customer's app.
 */
function scheduleCapture(
  capture: VisiblingAgentCapture,
  response: VisiblingAgentResponse | undefined,
  ctx: { waitUntil?(promise: Promise<unknown>): void } | undefined,
): void {
  if (!capture.active) return;

  const task = capture.finish(response);
  try {
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(task);
      return;
    }
  } catch (error) {
    warn("[visibling] could not schedule agent telemetry", error);
  }
  // Deliberately not awaited: telemetry must never extend the response path.
  void task;
}

/**
 * Wraps a Cloudflare Worker `ExportedHandler` (objects with a `fetch` method)
 * or a bare `fetch(request, env, ctx)` handler. Telemetry is scheduled in
 * `ctx.waitUntil` after the upstream response is ready, so the caller gets the
 * response immediately.
 */
export function withVisiblingAgent<
  Env = unknown,
  Ctx extends VisiblingAgentExecutionContext = VisiblingAgentExecutionContext,
>(
  handler: VisiblingWorkerFetch<Env, Ctx>,
  options: VisiblingAgentTrackerOptions,
): VisiblingWorkerFetch<Env, Ctx>;
export function withVisiblingAgent<H extends { fetch?: AnyWorkerFetch }>(
  handler: H,
  options: VisiblingAgentTrackerOptions,
): H;
export function withVisiblingAgent(
  handler: AnyWorkerFetch | { fetch?: AnyWorkerFetch },
  options: VisiblingAgentTrackerOptions,
): AnyWorkerFetch | { fetch?: AnyWorkerFetch } {
  const tracker = createVisiblingAgentTracker(options);

  function wrap<Env, Ctx extends VisiblingAgentExecutionContext>(
    inner: VisiblingWorkerFetch<Env, Ctx>,
  ): VisiblingWorkerFetch<Env, Ctx> {
    return async function visiblingAgentFetch(request, env, ctx) {
      const capture = tracker.begin(request);
      let response: Response;
      try {
        response = await inner(request, env, ctx);
      } catch (error) {
        scheduleCapture(capture, { status: 500 }, ctx);
        throw error;
      }
      scheduleCapture(capture, response, ctx);
      return response;
    };
  }

  if (typeof handler === "function") return wrap(handler);

  if (typeof handler.fetch !== "function") {
    throw new Error("withVisiblingAgent requires a Worker handler with a fetch function");
  }
  return { ...handler, fetch: wrap(handler.fetch as VisiblingWorkerFetch) };
}

/**
 * Wraps a Next.js middleware. Pass an inner middleware to observe its response,
 * or omit it for standalone use (the wrapper returns undefined so Next
 * continues the request). Delivery uses `event.waitUntil` when available.
 */
export function createNextAgentMiddleware<
  Req extends Request,
  Evt extends VisiblingNextFetchEvent,
  Res extends Response,
>(
  options: VisiblingAgentTrackerOptions,
  inner: VisiblingNextMiddleware<Req, Evt, Res>,
): VisiblingNextMiddleware<Req, Evt, Res>;
export function createNextAgentMiddleware<
  Req extends Request = Request,
  Evt extends VisiblingNextFetchEvent = VisiblingNextFetchEvent,
  Res extends Response = Response,
>(
  options: VisiblingAgentTrackerOptions,
): VisiblingNextStandaloneMiddleware<Req, Evt, Res>;
export function createNextAgentMiddleware(
  options: VisiblingAgentTrackerOptions,
  inner?: AnyNextMiddleware,
): AnyNextMiddleware {
  const tracker = createVisiblingAgentTracker(options);

  return async function visiblingAgentMiddleware(
    request: Request,
    event?: VisiblingNextFetchEvent,
  ): Promise<Response | undefined> {
    const capture = tracker.begin(request);
    let response: Response | undefined;
    try {
      const raw = inner ? await inner(request, event) : undefined;
      response = raw instanceof Response ? raw : undefined;
    } catch (error) {
      scheduleCapture(capture, { status: 500 }, event);
      throw error;
    }
    scheduleCapture(capture, response, event);
    return response;
  };
}

/** Structural slice of an Express/Connect request. */
export interface VisiblingExpressRequest {
  method?: string;
  url?: string;
  originalUrl?: string;
  headers?: Record<string, string | string[] | undefined> | Headers;
  ip?: string;
  protocol?: string;
  /**
   * The host's already-parsed body (`express.json()`). When it is an object,
   * MCP JSON-RPC metadata is read from it directly; the raw body is never
   * re-read, copied, or stored.
   */
  body?: unknown;
}

/** Structural slice of an Express/Connect response. */
export interface VisiblingExpressResponse {
  statusCode?: number;
  once?(event: string, listener: () => void): unknown;
}

export type VisiblingExpressNext = (error?: unknown) => void;

function toHeaders(source: VisiblingExpressRequest["headers"]): Headers {
  const headers = new Headers();
  if (!source) return headers;

  if (source instanceof Headers) {
    source.forEach((value, name) => headers.set(name, value));
    return headers;
  }

  for (const [name, value] of Object.entries(source)) {
    if (value === undefined || value === null) continue;
    try {
      if (Array.isArray(value)) {
        for (const item of value) headers.append(name, String(item));
      } else {
        headers.set(name, String(value));
      }
    } catch {
      // An invalid header name/value from the host runtime is skipped.
    }
  }
  return headers;
}

function expressRequest(req: VisiblingExpressRequest): Request | null {
  const original = req.originalUrl ?? req.url ?? "/";
  const headers = toHeaders(req.headers);
  const host = headers.get("host") ?? "localhost";
  const protocol =
    text(req.protocol) ??
    text(headers.get("x-forwarded-proto")?.split(",")[0]) ??
    "http";
  const pathname = original.startsWith("/") ? original : `/${original}`;
  const url = /^https?:\/\//i.test(original)
    ? original
    : `${protocol}://${host}${pathname}`;

  try {
    // The request carries headers and the URL only: Express has already parsed
    // the body, and that object is handed to the tracker as request metadata.
    return new Request(url, {
      method: (req.method ?? "GET").toUpperCase(),
      headers,
    });
  } catch {
    return null;
  }
}

/**
 * Returns an Express/Connect middleware. The host app continues via `next()`
 * immediately; the event is delivered when the response emits `finish` (or
 * `close` for a client disconnect), never on the request path.
 */
export function createExpressAgentMiddleware(
  options: VisiblingAgentTrackerOptions,
): (
  req: VisiblingExpressRequest,
  res: VisiblingExpressResponse,
  next: VisiblingExpressNext,
) => void {
  const tracker = createVisiblingAgentTracker(options);

  return function visiblingAgentMiddleware(req, res, next) {
    try {
      const request = expressRequest(req);
      if (!request) return next();

      const capture = tracker.begin(request, { ip: req.ip, body: req.body });
      if (!capture.active) return next();

      let finished = false;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        const status =
          typeof res.statusCode === "number" && Number.isFinite(res.statusCode)
            ? Math.trunc(res.statusCode)
            : undefined;
        void capture.finish(status === undefined ? undefined : { status });
      };

      try {
        res.once?.("finish", finish);
        // `finish` does not fire when the client disconnects mid-response.
        res.once?.("close", finish);
      } catch (error) {
        warn("[visibling] could not observe the Express response", error);
      }
    } catch (error) {
      warn("[visibling] agent middleware failed", error);
    }
    return next();
  };
}
