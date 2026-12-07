#!/usr/bin/env node
// `visibling-sourcemaps` — upload a build's `.map` files to Visibling from CI.
//
//   npx visibling-sourcemaps --dir dist/client --version "$GITHUB_SHA" \
//     --endpoint https://visibling.example
//
// The key comes from `--api-key` or `VISIBLING_SOURCEMAP_KEY`; the origin from
// `--endpoint` or `VISIBLING_ENDPOINT`. Exit code 1 means at least one upload
// failed (or no maps were found without `--allow-empty`), 2 means the command
// line itself was invalid.

import { runCli } from "./cli-run.js";

void runCli(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`visibling-sourcemaps: ${detail}`);
    process.exitCode = 1;
  },
);
