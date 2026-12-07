// @visibling/sdk/cloudflare — the first-party ingest proxy.
//
// Each host app mounts one route (`/_v/e`) and forwards browser batches to
// Visibling with its server key. Routing through the app's own origin means
// ad-blockers never see a third-party analytics host, and this helper is where
// the app attaches identity it resolved server-side (`getIdentity`) so a
// browser caller can never assert its own id, name, plan, org, or email.
//
// Forwarding is backgrounded through `ctx.waitUntil`, so the browser receives
// `202 Accepted` without waiting on Visibling. Any upstream failure is swallowed:
// analytics is best-effort and must never degrade the host app.

import type { VisiblingProxyConfig as VisiblingProxyBaseConfig } from "./index.js";

export { maskTokenSegments } from "./scrub.js";

/**
 * Mirrors `INGEST_CAPS` in `@visibling/shared`. Kept local so the published
 * package has no runtime dependency; `parity.test.ts` guards drift.
 */
export const INGEST_CAPS = {
  maxBatchItems: 100,
  maxBatchBytes: 64 * 1024,
  maxEventNameChars: 128,
  maxDistinctIdChars: 256,
  maxPropsJsonBytes: 4 * 1024,
  maxTraitsJsonBytes: 8 * 1024,
  maxStackChars: 16 * 1024,
  maxBreadcrumbs: 20,
} as const;

/** Mirrors `INGEST_KEY_PREFIXES` in `@visibling/shared`; `parity.test.ts` guards drift. */
export const INGEST_KEY_PREFIXES = {
  server: "vis_srv_",
  public: "vis_pub_",
  sourcemap: "vis_map_",
} as const;

const DEFAULT_INGEST_URL = "https://visibling.com/api/v1/ingest";

/** Schema caps from `@visibling/shared`; mirrored so enrichment cannot drop an item. */
const EMAIL_MAX_CHARS = 320;
const USER_NAME_MAX_CHARS = 256;
const EXTERNAL_ORG_ID_MAX_CHARS = 256;
const PLAN_MAX_CHARS = 64;
const CF_RAY_MAX_CHARS = 128;
const COUNTRY_MAX_CHARS = 8;
const RELEASE_MAX_CHARS = 128;
const ENVIRONMENT_MAX_CHARS = 64;

/**
 * Mirrors Zod's `email()` check used by the ingest item schema. Kept local so
 * importing the schema does not pull Zod into a host Worker's bundle; an
 * identity email that would fail ingest validation is omitted instead.
 */
const EMAIL_PATTERN =
  /^(?!\.)(?!.*\.\.)([A-Z0-9_'+\-.]*)[A-Z0-9_+-]@([A-Z0-9][A-Z0-9-]*\.)+[A-Z]{2,}$/i;

/** `{"items":[]}` serialises to 12 bytes; item bytes and commas build on it. */
const BATCH_ENVELOPE_BYTES = 12;

/**
 * Identity fields only the server may assert. The proxy forwards with a server
 * key, which Visibling trusts, so a browser-supplied copy is always discarded:
 * otherwise a signed-out caller could rename or re-tag another end user.
 * `anonId` is deliberately absent — the browser owns that id.
 */
const SERVER_ONLY_ITEM_FIELDS = ["distinctId", "email", "userName", "plan", "externalOrgId"] as const;

/** The same identity fields when they appear inside an identify item's `traits`. */
const SERVER_ONLY_TRAIT_FIELDS = ["email", "userName", "plan", "externalOrgId"] as const;

/**
 * Edge metadata only the proxy may assert. A browser-supplied copy is removed
 * even when this request has no edge values (local dev, non-Cloudflare hosts),
 * so a client cannot backfill its own country/cf-ray into the trusted slots.
 */
const SERVER_ONLY_METADATA_FIELDS = ["cfRay", "country"] as const;

/** Proxy-marked headers carrying the original edge metadata across the HTTPS hop. */
const PROXY_CF_RAY_HEADER = "x-visibling-proxy-cf-ray";
const PROXY_COUNTRY_HEADER = "x-visibling-proxy-country";

/**
 * The slice of Cloudflare's global `ExecutionContext` this helper needs.
 *
 * Declared locally so `@visibling/sdk` keeps zero Workers type dependencies; a
 * real Workers `ExecutionContext` is structurally compatible.
 */
export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

/** Identity the host app resolved from its own session, never from the browser. */
export interface VisiblingIdentity {
  distinctId: string;
  email?: string;
  userName?: string;
  externalOrgId?: string;
  plan?: string;
}

/**
 * Same-account transport. The host app binds Visibling's
 * `VisiblingIngestEntrypoint` and passes it here to skip a network hop.
 */
export interface VisiblingServiceBinding {
  ingestBatch(key: string, payload: unknown, meta?: Record<string, unknown>): Promise<unknown>;
}

/**
 * Options for {@link createVisiblingProxy}. `serverKey`, `ingestUrl`, `release`
 * and `environment` are shared with the root `VisiblingProxyConfig`; the
 * Cloudflare-only seams are added here.
 */
export interface VisiblingProxyConfig extends VisiblingProxyBaseConfig {
  /** Preferred transport when the app runs in the same Cloudflare account. */
  serviceBinding?: VisiblingServiceBinding;
  /**
   * Resolves the signed-in app user from the incoming request. A thrown
   * lookup is treated as signed out; it never fails the browser's batch.
   */
  getIdentity?: (request: Request) => Promise<VisiblingIdentity | null>;
}

export type VisiblingProxy = (request: Request, ctx?: ExecutionContext) => Promise<Response>;

type JsonObject = Record<string, unknown>;

interface RequestMeta {
  cfRay?: string;
  country?: string;
  userAgent?: string;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Agent events are synthesised server-side from the request itself, never
 * accepted from the browser. This proxy forwards with a server key, so a
 * browser-built `type: "agent"` item would otherwise pass the ingest
 * service's server-key-only agent guard and let any visitor fabricate agent
 * analytics.
 */
function isAgentItem(value: unknown): boolean {
  return isJsonObject(value) && value.type === "agent";
}

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function tooLarge(): Response {
  return jsonResponse(
    { ok: false, error: `Batch exceeds ${INGEST_CAPS.maxBatchBytes} bytes` },
    413,
  );
}

/** `request.cf.country` is authoritative; absent outside Cloudflare. */
function requestCountry(request: Request): string | undefined {
  const cf = (request as Request & { cf?: { country?: unknown } }).cf;
  return typeof cf?.country === "string" && cf.country ? cf.country : undefined;
}

async function resolveIdentity(
  request: Request,
  getIdentity: VisiblingProxyConfig["getIdentity"],
): Promise<VisiblingIdentity | null> {
  if (!getIdentity) return null;
  try {
    return await getIdentity(request);
  } catch {
    // A broken session lookup is the host app's problem: treat it as signed
    // out and still forward the anonymous batch.
    return null;
  }
}

/** The app's `scrubPath` result, or `/` when it throws: never the raw path. */
function scrubbedPath(path: string, scrub: (path: string) => string): string {
  try {
    const next = String(scrub(path));
    return next.startsWith("/") ? next.slice(0, 1024) : `/${next}`.slice(0, 1024);
  } catch {
    return "/";
  }
}

/**
 * Strip client-asserted identity, then stamp trusted server values.
 *
 * The proxy forwards with a server key, which the ingest service trusts; the
 * hardening the service applies to public keys is therefore this helper's job.
 * `distinctId` and the identity fields are dropped even when `getIdentity`
 * returns nothing, so a signed-out browser cannot impersonate another user.
 * `plan` and `externalOrgId` are also removed from `props` because they are
 * end-user dimensions, not custom properties.
 */
function enrichItem(
  rawItem: unknown,
  identity: VisiblingIdentity | null,
  config: VisiblingProxyConfig,
  meta: RequestMeta,
): unknown {
  if (!isJsonObject(rawItem)) return rawItem;
  const item: JsonObject = { ...rawItem };

  for (const field of SERVER_ONLY_ITEM_FIELDS) delete item[field];
  for (const field of SERVER_ONLY_METADATA_FIELDS) delete item[field];

  if (isJsonObject(item.traits)) {
    const traits: JsonObject = { ...item.traits };
    for (const field of SERVER_ONLY_TRAIT_FIELDS) delete traits[field];
    item.traits = traits;
  }

  if (isJsonObject(item.props)) {
    const props: JsonObject = { ...item.props };
    delete props.plan;
    delete props.externalOrgId;
    item.props = props;
  }

  if (config.scrubPath && typeof item.path === "string") {
    item.path = scrubbedPath(item.path, config.scrubPath);
  }

  // A blank configured value must not wipe the browser's own release/environment.
  const release = config.release?.trim();
  if (release) item.release = clip(release, RELEASE_MAX_CHARS);
  const environment = config.environment?.trim();
  if (environment) item.environment = clip(environment, ENVIRONMENT_MAX_CHARS);

  if (identity) {
    if (identity.distinctId) {
      item.distinctId = clip(identity.distinctId, INGEST_CAPS.maxDistinctIdChars);
    }
    // The ingest item schema requires a valid email; stamping an unusable one
    // would fail validation for every item and drop the whole batch, so an
    // invalid session email degrades the event to anonymous instead.
    const email = identity.email;
    if (email && email.length <= EMAIL_MAX_CHARS && EMAIL_PATTERN.test(email)) {
      item.email = email;
    }
    if (identity.userName) item.userName = clip(identity.userName, USER_NAME_MAX_CHARS);
    if (identity.externalOrgId) {
      item.externalOrgId = clip(identity.externalOrgId, EXTERNAL_ORG_ID_MAX_CHARS);
    }
    if (identity.plan) item.plan = clip(identity.plan, PLAN_MAX_CHARS);
  }

  if (meta.cfRay) item.cfRay = clip(meta.cfRay, CF_RAY_MAX_CHARS);
  if (meta.country) item.country = clip(meta.country, COUNTRY_MAX_CHARS);

  return item;
}

function compactMeta(meta: RequestMeta): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  if (meta.cfRay) out.cfRay = meta.cfRay;
  if (meta.country) out.country = meta.country;
  if (meta.userAgent) out.userAgent = meta.userAgent;
  return Object.keys(out).length > 0 ? out : undefined;
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/** Serialised item size, or null when the value cannot be represented as JSON. */
function itemBytes(item: unknown): number | null {
  try {
    const json = JSON.stringify(item);
    return json === undefined ? null : byteLength(json);
  } catch {
    return null;
  }
}

/**
 * Split enriched items into payloads the ingest endpoint accepts.
 *
 * Enrichment adds identity and edge metadata to every item, so a batch the
 * browser built just under the byte cap can exceed it once forwarded. The
 * receiving route rejects an over-cap payload with a 413 (and the browser
 * already has its 202), so partition here instead: greedy packing keeps each
 * `{ items }` payload within both `maxBatchBytes` and `maxBatchItems`.
 *
 * An item that cannot fit even alone is dropped with a server-side warning;
 * it could never be forwarded without the destination rejecting the batch.
 */
function partitionItems(items: unknown[]): unknown[][] {
  const partitions: unknown[][] = [];
  let current: unknown[] = [];
  let currentBytes = BATCH_ENVELOPE_BYTES;

  for (const item of items) {
    const bytes = itemBytes(item);
    if (bytes === null || bytes + BATCH_ENVELOPE_BYTES > INGEST_CAPS.maxBatchBytes) {
      console.warn("[visibling] Dropping an ingest item that exceeds the batch size cap");
      continue;
    }
    const separator = current.length > 0 ? 1 : 0;
    if (
      current.length > 0 &&
      (current.length >= INGEST_CAPS.maxBatchItems ||
        currentBytes + separator + bytes > INGEST_CAPS.maxBatchBytes)
    ) {
      partitions.push(current);
      current = [];
      currentBytes = BATCH_ENVELOPE_BYTES;
    }
    currentBytes += (current.length > 0 ? 1 : 0) + bytes;
    current.push(item);
  }

  if (current.length > 0) partitions.push(current);
  return partitions;
}

async function forwardPayload(
  config: VisiblingProxyConfig,
  items: unknown[],
  meta: RequestMeta,
): Promise<void> {
  const payload = { items };

  if (config.serviceBinding) {
    await config.serviceBinding.ingestBatch(config.serverKey, payload, compactMeta(meta));
    return;
  }

  // The destination is a fresh edge request, so its own cf-ray/country would
  // replace the values this proxy collected. Relay the originals: the ingest
  // route prefers the proxy-marked headers for a server key.
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-visibling-key": config.serverKey,
  };
  if (meta.userAgent) headers["user-agent"] = meta.userAgent;
  if (meta.cfRay) {
    headers["cf-ray"] = meta.cfRay;
    headers[PROXY_CF_RAY_HEADER] = meta.cfRay;
  }
  if (meta.country) headers[PROXY_COUNTRY_HEADER] = meta.country;

  const response = await fetch(config.ingestUrl ?? DEFAULT_INGEST_URL, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  // fetch resolves for 4xx/5xx. There is nothing to retry and the browser
  // already has its 202, so record the rejection server-side and move on.
  if (!response.ok) {
    console.warn(
      `[visibling] Ingest forward was rejected with ${response.status} ${response.statusText}`.trim(),
    );
  }
}

/**
 * Forward every partition, logging and skipping a failed one. Analytics is
 * best-effort: one rejected partition never costs the rest of the batch.
 */
async function forward(
  config: VisiblingProxyConfig,
  items: unknown[],
  meta: RequestMeta,
): Promise<void> {
  for (const partition of partitionItems(items)) {
    try {
      await forwardPayload(config, partition, meta);
    } catch (error) {
      console.warn("[visibling] Ingest forward failed; dropping a batch partition", error);
    }
  }
}

/**
 * Builds the `POST` handler a host app mounts at its first-party proxy route.
 *
 * The returned function answers `202` as soon as the batch is enriched, then
 * forwards in `ctx.waitUntil`. Pass the Worker's `ExecutionContext`; without
 * one the forward is awaited so no work is silently dropped.
 *
 * Throws when `serverKey` is not a server key (`vis_srv_...`): a public key
 * cannot carry the trusted identity this helper attaches, and the proxy would
 * otherwise keep answering `202` for a batch Visibling rejects or strips.
 */
export function createVisiblingProxy(config: VisiblingProxyConfig): VisiblingProxy {
  if (!config.serverKey.startsWith(INGEST_KEY_PREFIXES.server)) {
    throw new Error(
      `createVisiblingProxy requires a server ingest key ("${INGEST_KEY_PREFIXES.server}..."); ` +
        "a public key cannot assert identity, plan or external org id.",
    );
  }

  return async function handle(request, ctx) {
    if (request.method !== "POST") {
      const response = jsonResponse({ ok: false, error: "Method not allowed" }, 405);
      response.headers.set("allow", "POST");
      return response;
    }

    // Reject a declared over-cap body before reading it; a chunked body has no
    // length, so the actual byte count is checked after reading.
    const declaredBytes = Number(request.headers.get("content-length") ?? "");
    if (Number.isFinite(declaredBytes) && declaredBytes > INGEST_CAPS.maxBatchBytes) {
      return tooLarge();
    }

    let body: Uint8Array;
    try {
      body = new Uint8Array(await request.arrayBuffer());
    } catch {
      return jsonResponse({ ok: false, error: "Could not read request body" }, 400);
    }
    if (body.byteLength > INGEST_CAPS.maxBatchBytes) return tooLarge();

    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(body)) as unknown;
    } catch {
      return jsonResponse({ ok: false, error: "Body must be valid JSON" }, 400);
    }

    if (!isJsonObject(payload) || !Array.isArray(payload.items)) {
      return jsonResponse({ ok: false, error: "Expected a JSON body like { items: [...] }" }, 400);
    }

    // Drop agent items before enrichment: this proxy forwards a server key,
    // which would otherwise satisfy the ingest service's server-key-only agent
    // guard on behalf of an anonymous browser caller.
    const browserItems = payload.items.filter((item) => !isAgentItem(item));
    if (browserItems.length !== payload.items.length) {
      console.warn("[visibling] Dropping browser-supplied agent events at the proxy");
    }

    // An empty batch has nothing to enrich or forward, so skip the identity
    // lookup (a session round trip) entirely.
    if (browserItems.length === 0) return jsonResponse({ ok: true }, 202);

    const identity = await resolveIdentity(request, config.getIdentity);
    const meta: RequestMeta = {
      cfRay: request.headers.get("cf-ray") ?? undefined,
      country: requestCountry(request),
      userAgent: request.headers.get("user-agent") ?? undefined,
    };
    const items = browserItems.map((item) => enrichItem(item, identity, config, meta));

    const task = forward(config, items, meta).catch((error: unknown) => {
      // Forwarding already logs per-partition failures; this is the last-resort
      // guard so a Visibling outage never becomes the host app's outage.
      console.warn("[visibling] Ingest forward failed; dropping the batch", error);
    });
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(task);
    else await task;

    return jsonResponse({ ok: true }, 202);
  };
}
