// Agent classification and daily nicknames, mirrored from
// `@visibling/shared/src/agent.ts`.
//
// The published `@visibling/sdk/agent` entry must not reference the
// private workspace package at runtime or in its declarations, so the small
// runtime-agnostic subset the tracker needs is restated here (Web Crypto and
// TextEncoder only — no Node built-ins, no network). `parity.test.ts` guards
// drift: it drives the corpus from the shared rule tables (including every
// exported client and UA family), asserts type equality for the mirrored
// types, and exercises this module's own invalid-input guards.
//
// Privacy is the whole point: classification returns a canonical allowlisted
// family, never the raw User-Agent or caller-supplied client name, and the
// nickname is an HMAC of the daily fingerprint, so no stored value can be
// reversed into an IP, a UA, or an arbitrary caller string.

export type AgentKind = "mcp" | "coding_agent" | "ai_assistant" | "ai_crawler";

export interface ClassifyAgentRequestInput {
  /** Raw request User-Agent; inspected only, never returned. */
  userAgent?: string | null;
  /** Raw Accept header, used only to detect a text/markdown preference. */
  accept?: string | null;
  /** Request path (or full URL); query and fragment are ignored. */
  path?: string | null;
  /** MCP client name from the handshake or a host resolver, never returned. */
  mcpClientName?: string | null;
  /** True when the request carried an `mcp-session-id` (or MCP JSON-RPC) signal. */
  hasMcpHeader?: boolean;
}

export interface AgentClassification {
  detected: boolean;
  family: string | null;
  kind: AgentKind | null;
}

interface AgentFamilyRule {
  family: string;
  kind: AgentKind;
  pattern: RegExp;
}

// Same order as the shared module: claude-code before claude, chatgpt-user
// before chatgpt, perplexitybot before perplexity.
const UA_RULES: readonly AgentFamilyRule[] = [
  { family: "claude-code", kind: "coding_agent", pattern: /claude-code/i },
  { family: "claudebot", kind: "ai_crawler", pattern: /claudebot/i },
  { family: "chatgpt-user", kind: "ai_assistant", pattern: /chatgpt-user/i },
  { family: "oai-searchbot", kind: "ai_crawler", pattern: /oai-searchbot/i },
  { family: "gptbot", kind: "ai_crawler", pattern: /gptbot/i },
  { family: "perplexity", kind: "ai_crawler", pattern: /perplexitybot/i },
  { family: "perplexity", kind: "ai_assistant", pattern: /perplexity/i },
  { family: "cursor", kind: "coding_agent", pattern: /cursor/i },
  { family: "windsurf", kind: "coding_agent", pattern: /windsurf/i },
  { family: "codex", kind: "coding_agent", pattern: /codex/i },
  { family: "vscode", kind: "coding_agent", pattern: /vscode|visual studio code|vs ?code/i },
  { family: "zed", kind: "coding_agent", pattern: /\bzed\b/i },
  { family: "cline", kind: "coding_agent", pattern: /\bcline\b/i },
  { family: "continue", kind: "coding_agent", pattern: /\bcontinue\b/i },
  { family: "roo", kind: "coding_agent", pattern: /\broo(?:[-_ ]?code)?\b/i },
  { family: "antigravity", kind: "coding_agent", pattern: /antigravity/i },
  { family: "google-extended", kind: "ai_crawler", pattern: /google-extended/i },
  { family: "applebot-extended", kind: "ai_crawler", pattern: /applebot-extended/i },
  { family: "meta-externalagent", kind: "ai_crawler", pattern: /meta-externalagent/i },
  { family: "bytespider", kind: "ai_crawler", pattern: /bytespider/i },
  { family: "gemini", kind: "ai_assistant", pattern: /gemini/i },
  { family: "claude", kind: "ai_assistant", pattern: /claude/i },
  { family: "chatgpt", kind: "ai_assistant", pattern: /chatgpt/i },
];

const MCP_UA = /mcp-client|modelcontextprotocol/i;

// Whole-word patterns where a short token collides with ordinary English.
const CLIENT_RULES: readonly AgentFamilyRule[] = [
  { family: "claude-code", kind: "coding_agent", pattern: /\bclaude[-_ ]?code\b/i },
  { family: "claude", kind: "ai_assistant", pattern: /\bclaude\b/i },
  { family: "chatgpt", kind: "ai_assistant", pattern: /\bchatgpt\b/i },
  { family: "cursor", kind: "coding_agent", pattern: /\bcursor\b/i },
  {
    family: "vscode",
    kind: "coding_agent",
    pattern: /\b(?:vscode|vs ?code|visual studio code)\b/i,
  },
  { family: "zed", kind: "coding_agent", pattern: /\bzed\b/i },
  { family: "cline", kind: "coding_agent", pattern: /\bcline\b/i },
  { family: "windsurf", kind: "coding_agent", pattern: /\bwindsurf\b/i },
  { family: "continue", kind: "coding_agent", pattern: /\bcontinue\b/i },
  { family: "roo", kind: "coding_agent", pattern: /\broo(?:[-_ ]?code)?\b/i },
  { family: "gemini", kind: "ai_assistant", pattern: /\bgemini\b/i },
  { family: "antigravity", kind: "coding_agent", pattern: /\bantigravity\b/i },
  { family: "codex", kind: "coding_agent", pattern: /\bcodex\b/i },
  { family: "perplexity", kind: "ai_assistant", pattern: /\bperplexity\b/i },
];

const MARKDOWN_PATHS: ReadonlySet<string> = new Set([
  "/llms.txt",
  "/llms-full.txt",
]);

const MARKDOWN_PATH_PREFIXES: readonly string[] = [
  "/.well-known/mcp",
  "/.well-known/oauth-protected-resource",
];

/** Query-free, lowercased pathname from a path or full URL. */
function barePath(path?: string | null): string {
  if (!path) return "";
  const raw = path.trim();
  if (!raw) return "";

  let pathname = raw.split(/[?#]/, 1)[0] ?? "";
  if (!pathname) return "";

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(pathname) || pathname.startsWith("//")) {
    try {
      pathname = new URL(pathname, "https://visibling.invalid").pathname;
    } catch {
      // Keep the already query-free string; a malformed URL is still a path.
    }
  }

  if (!pathname.startsWith("/")) pathname = `/${pathname}`;
  return pathname.toLowerCase();
}

function prefersMarkdown(accept?: string | null): boolean {
  if (!accept) return false;

  let markdownQ = 0;
  let htmlQ = 0;

  for (const entry of accept.split(",")) {
    const [rawType, ...params] = entry.split(";");
    const type = rawType?.trim().toLowerCase();
    if (!type) continue;

    let q = 1;
    for (const param of params) {
      const [rawName, rawValue] = param.split("=");
      if (rawName?.trim().toLowerCase() !== "q") continue;
      const parsed = Number.parseFloat((rawValue ?? "").trim());
      q = Number.isFinite(parsed) ? parsed : 0;
    }

    if (type === "text/markdown") markdownQ = Math.max(markdownQ, q);
    else if (type === "text/html" || type === "application/xhtml+xml") {
      htmlQ = Math.max(htmlQ, q);
    }
  }

  return markdownQ > 0 && markdownQ >= htmlQ;
}

function isMarkdownAgentPath(path?: string | null): boolean {
  const pathname = barePath(path);
  if (!pathname) return false;
  if (MARKDOWN_PATHS.has(pathname)) return true;
  return MARKDOWN_PATH_PREFIXES.some(
    (prefix) =>
      pathname === prefix ||
      pathname.startsWith(`${prefix}/`) ||
      pathname.startsWith(`${prefix}.`),
  );
}

/**
 * Normalizes a caller-supplied MCP/IDE client name onto the low-cardinality
 * allowlist. Returns null for an unrecognised name; the raw string never
 * leaves this function.
 */
export function classifyAgentClientName(
  clientName?: string | null,
): { family: string; kind: AgentKind } | null {
  const raw = clientName?.trim();
  // Mirrors the shared cap: an oversized "name" cannot be a real client id.
  if (!raw || raw.length > 256) return null;

  for (const rule of CLIENT_RULES) {
    if (rule.pattern.test(raw)) return { family: rule.family, kind: rule.kind };
  }
  return null;
}

/**
 * Classifies one request. Precedence: a named family in the User-Agent, then a
 * supplied client name, then MCP transport signals, then markdown-agent
 * signals. The result carries canonical values only.
 */
export function classifyAgentRequest(
  input: ClassifyAgentRequestInput,
): AgentClassification {
  const userAgent = input.userAgent?.trim();
  if (userAgent) {
    for (const rule of UA_RULES) {
      if (rule.pattern.test(userAgent)) {
        return { detected: true, family: rule.family, kind: rule.kind };
      }
    }
  }

  const hasMcpClientName = Boolean(input.mcpClientName?.trim());
  const client = classifyAgentClientName(input.mcpClientName);
  if (client) {
    return { detected: true, family: client.family, kind: client.kind };
  }
  if (hasMcpClientName || input.hasMcpHeader || (userAgent && MCP_UA.test(userAgent))) {
    return {
      detected: true,
      family: hasMcpClientName ? "mcp-other" : "mcp-client",
      kind: "mcp",
    };
  }

  if (prefersMarkdown(input.accept) || isMarkdownAgentPath(input.path)) {
    return { detected: true, family: "markdown-agent", kind: "ai_assistant" };
  }

  return { detected: false, family: null, kind: null };
}

// ---------------------------------------------------------------------------
// Daily nicknames
// ---------------------------------------------------------------------------

// Mirrors the shared fixed 64-entry wordlists (64 x 64 x 256 daily nicknames).
const AGENT_NICKNAME_ADJECTIVES: readonly string[] = [
  "amber", "ancient", "arctic", "autumn", "azure", "bold", "brave", "bright",
  "bronze", "calm", "cedar", "cheerful", "clever", "cobalt", "copper", "cosmic",
  "crimson", "crystal", "curious", "dapper", "dawn", "dusty", "eager", "ember",
  "emerald", "fabled", "fair", "fancy", "fleet", "floral", "foggy", "frosty",
  "gentle", "giant", "gilded", "glacial", "golden", "grand", "happy", "hardy",
  "hidden", "humble", "indigo", "ivory", "jade", "jolly", "keen", "kind",
  "lunar", "lucky", "marble", "mellow", "merry", "misty", "noble", "olive",
  "opal", "pearl", "quiet", "rapid", "royal", "ruby", "rustic", "silver",
];

const AGENT_NICKNAME_NOUNS: readonly string[] = [
  "badger", "bear", "beaver", "bison", "bobcat", "buffalo", "camel", "caribou",
  "cheetah", "condor", "cougar", "coyote", "crane", "crow", "deer", "dolphin",
  "dove", "eagle", "egret", "elk", "falcon", "ferret", "finch", "fox",
  "gazelle", "gecko", "goose", "grouse", "hawk", "hedgehog", "heron", "hippo",
  "ibex", "jaguar", "jay", "kestrel", "koala", "lemur", "leopard", "lion",
  "lizard", "llama", "loon", "lynx", "marten", "mink", "mole", "moose",
  "moth", "narwhal", "newt", "ocelot", "orca", "osprey", "otter", "owl",
  "panda", "panther", "parrot", "pelican", "penguin", "puffin", "quail", "rabbit",
];

export interface DeriveDailyAgentIdentityInput {
  secret: string;
  /** UTC day in `YYYY-MM-DD` form; rotation boundary. */
  utcDate: string;
  family: string;
  /** HMAC-only input (IP + coarse UA signature); never stored. */
  fingerprintInput: string;
}

export interface DailyAgentIdentity {
  nickname: string;
  distinctId: string;
  sessionId: string;
}

const utf8 = new TextEncoder();

function isUtcDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/** Deterministic daily nickname, identical to the shared implementation. */
export async function deriveDailyAgentIdentity(
  input: DeriveDailyAgentIdentityInput,
): Promise<DailyAgentIdentity> {
  if (!input.secret) {
    throw new Error("deriveDailyAgentIdentity requires a non-empty secret");
  }
  if (!isUtcDate(input.utcDate)) {
    throw new Error("deriveDailyAgentIdentity requires a YYYY-MM-DD utcDate");
  }

  const family = input.family.trim().toLowerCase();
  if (!family || family.includes(":")) {
    throw new Error("deriveDailyAgentIdentity requires a colon-free family");
  }

  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    utf8.encode(input.secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await globalThis.crypto.subtle.sign(
    "HMAC",
    key,
    utf8.encode(`${input.utcDate}:${family}:${input.fingerprintInput}`),
  );
  const bytes = new Uint8Array(signature);

  const adjective = AGENT_NICKNAME_ADJECTIVES[bytes[0]! & 63]!;
  const noun = AGENT_NICKNAME_NOUNS[bytes[1]! & 63]!;
  const suffix = bytes[2]!.toString(16).padStart(2, "0");
  const nickname = `${adjective}-${noun}-${suffix}`;

  const distinctId = `agent:${input.utcDate}:${family}:${nickname}`;
  return { nickname, distinctId, sessionId: distinctId };
}
