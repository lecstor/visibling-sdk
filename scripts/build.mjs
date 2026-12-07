// Builds the publishable package: esbuild emits ESM for each public entry,
// then tsc emits matching declarations. Two esbuild passes keep the browser/
// Worker entries free of Node-only resolution while the sourcemap CLI gets
// node built-ins marked external.
import { rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Resolve sibling paths from this file, not from the caller's cwd: the build
// must write the same package's dist even when run from the repo root.
const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const entry = (name) => fileURLToPath(new URL(`../src/${name}.ts`, import.meta.url));
const outdir = fileURLToPath(new URL("../dist", import.meta.url));
const tsconfig = fileURLToPath(new URL("../tsconfig.build.json", import.meta.url));
const tsc = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));

const CORE_ENTRIES = ["index", "cloudflare", "tail", "server", "agent"];
const NODE_ENTRIES = ["sourcemaps", "cli-sourcemaps"];

const shared = {
  bundle: true,
  format: "esm",
  target: "es2022",
  outdir,
  logLevel: "info",
  legalComments: "none",
};

await rm(outdir, { recursive: true, force: true });

// The browser entry is the size-sensitive artifact: ship it minified so the
// published file itself stays under the 4 KB gzip budget its test asserts.
await build({
  ...shared,
  entryPoints: [entry("browser")],
  platform: "neutral",
  minify: true,
});

await build({
  ...shared,
  entryPoints: CORE_ENTRIES.map(entry),
  platform: "neutral",
});

await build({
  ...shared,
  entryPoints: NODE_ENTRIES.map(entry),
  platform: "node",
});

// Run the local tsc through node rather than spawning `pnpm`: pnpm is a .cmd
// shim on Windows, and a direct node invocation is portable.
const result = spawnSync(process.execPath, [tsc, "-p", tsconfig], {
  cwd: packageRoot,
  stdio: "inherit",
});
if (result.status !== 0) process.exit(result.status ?? 1);
