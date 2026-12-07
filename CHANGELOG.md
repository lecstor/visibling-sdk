# Changelog

All notable changes to `@visibling/sdk`. Versions follow semver; while the major
version is 0, a minor bump can add options and a patch bump never changes
behaviour.

## 0.3.1 - 2026-12-08

- First release built and published from the public
  [lecstor/visibling-sdk](https://github.com/lecstor/visibling-sdk) repository by
  GitHub Actions, with an npm provenance attestation linking the tarball to the
  commit and workflow that built it.
- Package metadata: `repository`, `bugs`, `LICENSE` and this changelog.
- No code changes from 0.3.0.

## 0.3.0 - 2026-12-08

- `@visibling/sdk/agent`: `scrubPath` option rewrites the stored path (for
  example to mask share or invite tokens). Ignore and MCP path matching still use
  the real path; a throwing scrubber stores `/`.
- `@visibling/sdk/agent` re-exports `maskTokenSegments`.

## 0.2.0 - 2026-12-07

- `scrubPath` option on the browser client and `createVisiblingProxy`.
- `maskTokenSegments` helper (exported from `/browser` and `/cloudflare`): masks
  URL-safe path segments of 32 or more characters and keeps UUIDs.

## 0.1.1 - 2026-12-07

- npm package metadata (description, keywords, homepage). No code changes.

## 0.1.0 - 2026-12-06

- First public release: browser client, Cloudflare first-party proxy, server
  client, agent and MCP middleware, Tail Worker helper, and source map uploader.

`0.0.0-stage` was a pre-release build published by mistake; it is deprecated and
should not be installed.
