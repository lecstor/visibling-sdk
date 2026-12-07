// @visibling/sdk/sourcemaps — upload built source maps to Visibling.
//
// CI holds a `vis_map_...` key and uploads one `.map` per request to
// `POST <endpoint>/api/v1/releases/<version>/sourcemaps?filename=<relative path>`.
// The key resolves the project and organization server-side, so nothing in the
// upload can choose a tenant.
//
// Node-only: this module is bundled into the `visibling-sourcemaps` CLI and is
// also importable from a Node build script.

import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/** Source map keys all start with this prefix (mirrors `@visibling/shared`). */
export const SOURCEMAP_KEY_PREFIX = "vis_map_";

/** Longest server error body kept in a failure message. */
const MAX_ERROR_DETAIL_CHARS = 300;

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const RETRY_BASE_DELAY_MS = 500;

export interface UploadSourcemapsOptions {
  /** Directory recursively scanned for `*.map` files. */
  dir: string;
  /** Release identifier; must equal the `release` the client/proxy reports. */
  version: string;
  /**
   * Source map key (`vis_map_...`). Required unless `dryRun` is set.
   */
  apiKey?: string;
  /**
   * Visibling origin, with or without a trailing slash, e.g.
   * `https://visibling.example`. Required unless `dryRun` is set: there is no
   * default so map bytes never leave for an endpoint the caller did not choose.
   */
  endpoint?: string;
  /** Discover and list files without uploading them. */
  dryRun?: boolean;
  /** Maximum parallel uploads. Defaults to 4. */
  concurrency?: number;
  /** 429 retries per file. Defaults to 5. */
  maxRetries?: number;
  /** Cap on one retry wait, in ms. Defaults to 60000 (the server's Retry-After). */
  maxRetryDelayMs?: number;
  /** Per-request timeout in ms. Defaults to 30000. */
  timeoutMs?: number;
  /** Injectable sleep for tests. Defaults to `setTimeout`. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable fetch for tests. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

export interface SourcemapUploadFailure {
  /** Path relative to `dir`, using `/` separators. */
  file: string;
  /** Human-readable reason, including a clipped server response when there was one. */
  error: string;
  /** HTTP status when the server answered. */
  status?: number;
}

export interface UploadSourcemapsResult {
  version: string;
  /** Paths uploaded, or that would be uploaded on a dry run. */
  uploaded: string[];
  failed: SourcemapUploadFailure[];
  /** False when at least one file failed. */
  ok: boolean;
  dryRun: boolean;
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function normalizeEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error("uploadSourcemaps requires an endpoint; pass the Visibling origin explicitly");
  }
  return trimmed;
}

function errorDetail(detail: string): string {
  const trimmed = detail.trim();
  if (!trimmed) return "";
  return trimmed.length > MAX_ERROR_DETAIL_CHARS
    ? `${trimmed.slice(0, MAX_ERROR_DETAIL_CHARS)}…`
    : trimmed;
}

/**
 * The upload URL for one map. `version` and `filename` are path/query data, so
 * both are encoded; `filename` keeps its `/` separators encoded too, matching
 * the server's `filename` query contract.
 */
export function sourcemapUploadUrl(endpoint: string, version: string, filename: string): string {
  return `${normalizeEndpoint(endpoint)}/api/v1/releases/${encodeURIComponent(
    version,
  )}/sourcemaps?filename=${encodeURIComponent(filename)}`;
}

/**
 * How long to wait before retrying one 429, in ms. `Retry-After` may be either
 * delta-seconds (what Visibling sends) or an HTTP date; without it we fall back
 * to exponential backoff. The result is clamped so a hostile header cannot
 * stall CI forever and a small configured cap is respected.
 */
function retryDelayMs(retryAfter: string | null, attempt: number, capMs: number): number {
  let delay: number | undefined;
  const header = retryAfter?.trim();
  if (header) {
    if (/^\d+$/.test(header)) {
      delay = Number(header) * 1000;
    } else {
      const at = Date.parse(header);
      if (!Number.isNaN(at)) delay = Math.max(0, at - Date.now());
    }
  }
  if (delay === undefined) delay = RETRY_BASE_DELAY_MS * 2 ** attempt;
  return Math.min(Math.max(0, delay), capMs);
}

/** Recursively lists `*.map` files, sorted for deterministic batches. */
async function findSourcemaps(dir: string): Promise<string[]> {
  const found: string[] = [];

  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".map")) {
        found.push(full);
      }
    }
  }

  await walk(dir);
  return found.sort();
}

/** Runs `worker` over `items` with at most `limit` promises in flight. */
async function runPool<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      await worker(items[index]!);
    }
  });
  await Promise.all(lanes);
}

function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

function nonNegativeInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Validates the settings only an upload needs, so a dry run can discover files
 * before a key or origin has been configured.
 */
function requireUploadSettings(options: UploadSourcemapsOptions): {
  apiKey: string;
  endpoint: string;
} {
  const apiKey = options.apiKey?.trim() ?? "";
  if (!apiKey.startsWith(SOURCEMAP_KEY_PREFIX)) {
    throw new Error(`uploadSourcemaps requires a source map key ("${SOURCEMAP_KEY_PREFIX}...")`);
  }
  return { apiKey, endpoint: normalizeEndpoint(options.endpoint ?? "") };
}

/**
 * Uploads every `*.map` below `dir` to Visibling, one request per file.
 *
 * A 429 is retried after its `Retry-After` (bounded), so a build with more
 * maps than the server's per-minute budget still completes instead of leaving
 * the tail of the build unuploaded forever. Failures are collected rather than
 * thrown, so one bad file does not abandon the rest of the build.
 * Configuration errors (bad key, empty version, missing endpoint) still reject.
 */
export async function uploadSourcemaps(
  options: UploadSourcemapsOptions,
): Promise<UploadSourcemapsResult> {
  const version = options.version.trim();
  if (!version) throw new Error("uploadSourcemaps requires a non-empty version");

  const dryRun = options.dryRun ?? false;
  // Dry runs never fetch, so they need neither a key nor an origin.
  const upload = dryRun ? null : requireUploadSettings(options);
  const concurrency = positiveInteger(options.concurrency, DEFAULT_CONCURRENCY);
  const maxRetries = nonNegativeInteger(options.maxRetries, DEFAULT_MAX_RETRIES);
  const maxRetryDelayMs = nonNegativeInteger(options.maxRetryDelayMs, DEFAULT_MAX_RETRY_DELAY_MS);
  const timeoutMs = positiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  const sleep = options.sleep ?? defaultSleep;
  const fetchImpl = options.fetch ?? fetch;

  const files = (await findSourcemaps(options.dir)).map((file) =>
    toPosix(relative(options.dir, file)),
  );

  if (!upload) {
    return { version, uploaded: [...files], failed: [], ok: true, dryRun };
  }

  const uploaded: string[] = [];
  const failed: SourcemapUploadFailure[] = [];
  const url = (file: string) => sourcemapUploadUrl(upload.endpoint, version, file);

  await runPool(files, concurrency, async (file) => {
    try {
      const body = await readFile(join(options.dir, file));
      let attempt = 0;
      for (;;) {
        const signal = AbortSignal.timeout?.(timeoutMs);
        const response = await fetchImpl(url(file), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-visibling-key": upload.apiKey,
          },
          body,
          signal,
        });
        if (response.ok) {
          uploaded.push(file);
          return;
        }
        const retryAfter = response.headers?.get?.("retry-after") ?? null;
        if (response.status === 429 && attempt < maxRetries) {
          attempt += 1;
          await sleep(retryDelayMs(retryAfter, attempt - 1, maxRetryDelayMs));
          continue;
        }
        const detail = errorDetail(await response.text().catch(() => ""));
        failed.push({
          file,
          status: response.status,
          error: detail || `Upload failed with HTTP ${response.status}`,
        });
        return;
      }
    } catch (error) {
      failed.push({
        file,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // Upload completion order is nondeterministic; the report should not be.
  uploaded.sort();
  failed.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  return { version, uploaded, failed, ok: failed.length === 0, dryRun };
}
