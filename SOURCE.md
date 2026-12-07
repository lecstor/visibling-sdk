# Where this code comes from

This repository is the public source of the `@visibling/sdk` npm package. It is
a mirror: the SDK is developed inside the private Visibling monorepo, where its
unit tests run against the server's ingest schema, and each release is synced
here as one commit named after the monorepo commit it came from.

Every npm release from 0.3.1 on is built and published by
`.github/workflows/release.yml` in this repository, from the tagged commit, with
npm trusted publishing. npm shows the provenance attestation on the package
page, and `npm audit signatures` verifies it locally.

What the package contains is exactly `src/` built by `scripts/build.mjs`; it has
no runtime dependencies.

Issues and security reports are welcome here or at support@visibling.com; see
SECURITY.md. Pull requests are read, and accepted changes are made in the
monorepo and synced back.
