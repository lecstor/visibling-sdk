# @visibling/sdk

Zero-runtime-dependency helpers for sending product events, errors and source
maps to [Visibling](https://visibling.com).

```sh
npm install @visibling/sdk
```

Every subpath ships its own ESM entry and TypeScript declarations:

| Import | What it is |
| --- | --- |
| `@visibling/sdk/browser` | Tiny browser client (`< 4 KB` gzipped) |
| `@visibling/sdk/cloudflare` | First-party ingest proxy for a Cloudflare Worker |
| `@visibling/sdk/server` | Server-side tracking, daily anonymous ids, opt-out |
| `@visibling/sdk/agent` | One-file AI-agent/MCP telemetry for Workers, Next.js and Express |
| `@visibling/sdk/tail` | Tail Worker that forwards Worker failures |
| `@visibling/sdk/sourcemaps` | Node helper that uploads `.map` files |
| `@visibling/sdk` | Shared config and ingest types |

The source-map uploader and its CLI need Node 18+ for the global `fetch`; the
browser, proxy, Tail Worker and agent entries are runtime-neutral.

## Source, releases and security

- No runtime dependencies. MIT licensed.
- Source: [github.com/lecstor/visibling-sdk](https://github.com/lecstor/visibling-sdk).
  From 0.3.1 every release is built and published there by GitHub Actions with
  npm provenance, so the npm page links each tarball to the commit and workflow
  that built it. `npm audit signatures` checks it.
- Changes per release: [CHANGELOG.md](https://github.com/lecstor/visibling-sdk/blob/main/CHANGELOG.md).
- Pin an exact version (`pnpm add -E @visibling/sdk`) and upgrade with
  Renovate or Dependabot.
- Report vulnerabilities to support@visibling.com or through GitHub's private
  reporting on the repository.

## Browser client

Mount the first-party proxy first (below), then create one client in the page:

```ts
import { createVisiblingClient } from "@visibling/sdk/browser";

export const visibling = createVisiblingClient({
  endpoint: "/_v",
  release: "2026.12.1",
  environment: "production",
});
```

It captures pageviews and History navigations plus `window.onerror` and
unhandled rejections by default. Use `track`, `identify`, `captureException`
and `addBreadcrumb` for explicit events. Unless `publicKey` is set, batches go
to `<endpoint>/e`, so no Visibling host or key reaches the browser.

Set `respectDnt: true` to send nothing when `navigator.doNotTrack` is `"1"` or
`"yes"`; the client then captures nothing and stores no identifiers.

Query strings and fragments never leave the page, but the path does. If a path
segment is a credential (share links, invites, magic links), set
`scrubPath: maskTokenSegments` (exported from `@visibling/sdk/browser`), which
masks segments of 32 or more URL-safe characters as `:token` and keeps UUIDs. Set
the same option on the proxy.

To post straight to Visibling with a public key (`vis_pub_...`) instead, set
`publicKey`; the client then posts to `endpoint` unchanged, so give it the
ingest URL.

## Cloudflare proxy

The proxy mounts at one route in your app and forwards with a server key
(`vis_srv_...`). It attaches identity resolved from your own session, so a
browser cannot assert its own user id, plan, org or email.

```ts
import { createVisiblingProxy } from "@visibling/sdk/cloudflare";

const proxy = createVisiblingProxy({
  serverKey: env.VISIBLING_SERVER_KEY, // vis_srv_...
  release: env.VISIBLING_RELEASE,
  environment: "production",
  getIdentity: async (request) => {
    const user = await getUser(request);
    return user ? { distinctId: user.id, email: user.email, plan: user.plan } : null;
  },
});

// Mount at `/_v/e`; in a plain Worker the third argument is the execution
// context, so forwarding runs in `waitUntil`.
export default {
  fetch(request, _env, ctx) {
    return new URL(request.url).pathname === "/_v/e"
      ? proxy(request, ctx)
      : new Response("Not found", { status: 404 });
  },
};
```

The handler answers `202` immediately and forwards in the background. It never
fails the host app on an upstream error.

`scrubPath` rewrites each forwarded item's `path` before it leaves the Worker.
The route is a public `POST` that spends your project's event quota, so put a
per-IP rate limit in front of it.

## Server-side tracking

Send the events a browser never sees (`signup_completed` with the auth method,
`render_succeeded`, `device_authorised`) from routes and jobs with a server key:

```ts
import { createVisiblingServer } from "@visibling/sdk/server";

const visibling = createVisiblingServer({
  ingestKey: env.VISIBLING_SERVER_KEY, // vis_srv_...
  environment: "production",
  serviceBinding: env.VISIBLING, // optional Cloudflare Service Binding
});

// In a Worker route, pass the execution context so delivery runs after the
// response instead of delaying it.
export async function handle(request: Request, ctx: ExecutionContext) {
  const anonId = await visibling.deriveDailyAnonId(request, { scope: "api" });
  await visibling.track(
    { name: "md_render_succeeded", anonId, request, props: { format: "pdf" } },
    ctx,
  );
}
```

`deriveDailyAnonId` HMACs the caller's IP with a secret derived from the ingest
key and returns `anon:<YYYY-MM-DD>:<16-hex>`; the raw IP is never stored or
sent. The id rotates at UTC midnight. It needs a runtime with global Web Crypto
(Cloudflare Workers, Node 20+, Bun, Deno); a runtime without it returns the
shared `anon:<YYYY-MM-DD>:unknown` instead of failing the request. `track`,
`identify` and `captureException` never throw: a Visibling outage cannot fail
the host request. Passing an execution context schedules delivery in
`ctx.waitUntil`, so the method resolves without waiting for the network.

Explicit server events are sent by default. Set `respectNoTelemetry: true` (or
pass it per call) to skip an event whose inbound request carries
`X-No-Telemetry: true`.

## Agent and MCP telemetry

One file in front of the site or MCP server is enough to capture AI-agent and
MCP-client requests from the first hit. Wrap the Cloudflare Worker entry:

```ts
import { withVisiblingAgent } from "@visibling/sdk/agent";

export default withVisiblingAgent(
  {
    async fetch(request, env, ctx) {
      // your app
    },
  },
  {
    ingestKey: env.VISIBLING_SERVER_KEY, // vis_srv_...
    // serviceBinding: env.VISIBLING,   // optional same-account transport
    // resolveClient: async (request) => oauthClientName(request), // optional
  },
);
```

If your paths carry secrets (share or invite tokens), pass
`scrubPath: maskTokenSegments` (exported from `@visibling/sdk/agent`) so the
stored path is masked; query strings are never stored.

`createNextAgentMiddleware(options[, inner])` does the same for a Next.js
middleware and `createExpressAgentMiddleware(options)` for Express/Connect.
Telemetry is always delivered off the response path (`ctx.waitUntil`,
`event.waitUntil`, or `res.once("finish")`) and a Visibling outage can never
fail or delay the host app.

Client names are matched against a fixed low-cardinality allowlist (`claude`,
`claude-code`, `chatgpt`, `cursor`, `vscode`, `zed`, `cline`, `windsurf`,
`continue`, `roo`, `gemini`, `antigravity`, `codex`, `perplexity`); anything
else becomes `mcp-other`, so an arbitrary caller string is never stored. For
stateless MCP endpoints, `resolveClient(request)` can resolve an OAuth client id
or a custom header; `clientHeader` reads a `kind/version` header when no resolver
is set. On `POST /mcp`, JSON-RPC `initialize` and `tools/call` envelopes add the
method and tool name — never `params.arguments` or any tool input.

The stored identity is a daily rotating nickname: the IP and User-Agent are
HMAC'd in memory and discarded, so neither is ever stored or sent. Inbound
`X-No-Telemetry: true|1|yes` opts a request out with zero network I/O and is
honoured by default; pass `respectNoTelemetry: false` to ignore it.

## Tail Worker

```ts
import { createVisiblingTailHandler } from "@visibling/sdk/tail";

export default createVisiblingTailHandler({
  ingestUrl: "https://visibling.com/api/v1/ingest",
  serverKey: env.VISIBLING_SERVER_KEY, // vis_srv_...
});
```

Only real failures are forwarded (uncaught exceptions, non-`ok` outcomes and
HTTP 5xx), as `cf_issues` error items.

## Source maps

Upload one `.map` per request with a source map key (`vis_map_...`). The key
resolves the project and organization, so nothing in the upload chooses a
tenant.

The upload `version` must equal the `release` the browser client or proxy
reports for those bundles. The symbolizer keys maps by the error's `release`,
so a mismatch leaves stacks unsymbolicated. Both examples below use
`2026.12.1`; in CI a commit SHA is the usual choice, and the client must then
be built with that same SHA as its `release`.

The origin is required and has no default: source-map bytes are never sent to
an endpoint the caller did not choose. Pass `--endpoint` / `VISIBLING_ENDPOINT`
(or `endpoint` programmatically).

### CLI (CI)

```sh
npx visibling-sourcemaps \
  --dir dist/client \
  --version "2026.12.1" \
  --endpoint https://visibling.example
```

The key and origin also come from environment variables:

```yaml
- run: npx visibling-sourcemaps --dir dist/client --version "2026.12.1"
  env:
    VISIBLING_ENDPOINT: https://visibling.example
    VISIBLING_SOURCEMAP_KEY: ${{ secrets.VISIBLING_SOURCEMAP_KEY }}
```

A 429 from the per-project upload budget is retried after its `Retry-After`,
so a build with more maps than one minute's budget still completes. Add
`--dry-run` to list what would be uploaded (it needs no key or origin),
`--concurrency <n>` to change how many files upload at once (default 4), and
`--allow-empty` to accept a build that emitted no `.map` files — without it,
finding zero maps exits non-zero so a broken build cannot pass CI. The command
exits non-zero when any upload fails.

### Programmatic

```ts
import { uploadSourcemaps } from "@visibling/sdk/sourcemaps";

const result = await uploadSourcemaps({
  dir: "dist/client",
  version: "2026.12.1",
  endpoint: "https://visibling.example",
  apiKey: process.env.VISIBLING_SOURCEMAP_KEY!,
});

if (!result.ok) {
  for (const failure of result.failed) {
    console.error(failure.file, failure.status, failure.error);
  }
  process.exitCode = 1;
}
```

`uploaded` and `failed` entries use paths relative to `dir` with `/`
separators. One failed file does not abandon the rest; configuration errors
(a non-`vis_map_` key, an empty version, or a missing endpoint) reject.

## Development

Published tarballs are prebuilt: they contain only `dist/` and this README.
The `scripts/`, tests and devDependencies in the repository are
development-only and are not shipped, so consume the package rather than
running its `build` or `test` scripts from `node_modules`.

## License

MIT
