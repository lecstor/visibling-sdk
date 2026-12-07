// The `visibling-sourcemaps` command: parse a build's flags, upload its `.map`
// files and turn the report into an exit code CI can trust.

import { parseArgs, USAGE, UsageError } from "./cli-args.js";
import { uploadSourcemaps } from "./sourcemaps.js";

/** Injectable seams so the exit-code contract is testable without a process. */
export interface CliIo {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs the CLI and returns its exit code: 0 all uploaded (or an allowed empty
 * build), 1 at least one upload failed or no maps were found, 2 bad usage.
 */
export async function runCli(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const stdout = io.stdout ?? ((line: string) => console.log(line));
  const stderr = io.stderr ?? ((line: string) => console.error(line));

  let parsed;
  try {
    parsed = parseArgs(argv, io.env ?? process.env);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    stderr(`visibling-sourcemaps: ${message(error)}`);
    stderr(USAGE);
    return 2;
  }

  if (parsed === "help") {
    stdout(USAGE);
    return 0;
  }

  try {
    const result = await uploadSourcemaps({
      dir: parsed.dir,
      version: parsed.version,
      apiKey: parsed.apiKey,
      endpoint: parsed.endpoint,
      concurrency: parsed.concurrency,
      dryRun: parsed.dryRun,
      ...(io.fetch ? { fetch: io.fetch } : {}),
    });

    for (const file of result.uploaded) {
      stdout(`${result.dryRun ? "would upload" : "uploaded"} ${file}`);
    }
    for (const failure of result.failed) {
      const status = failure.status === undefined ? "" : ` (HTTP ${failure.status})`;
      stderr(`failed ${failure.file}${status}: ${failure.error}`);
    }

    const verb = result.dryRun ? "Would upload" : "Uploaded";
    const total = `${result.uploaded.length} file${result.uploaded.length === 1 ? "" : "s"}`;
    if (result.failed.length) {
      stderr(`${verb} ${total} for ${result.version}; ${result.failed.length} failed.`);
      return 1;
    }
    if (result.uploaded.length === 0 && !parsed.allowEmpty) {
      stderr(
        `visibling-sourcemaps: no *.map files found under "${parsed.dir}"; pass --allow-empty to accept an empty upload.`,
      );
      return 1;
    }
    stdout(`${verb} ${total} for ${result.version}.`);
    return 0;
  } catch (error) {
    stderr(`visibling-sourcemaps: ${message(error)}`);
    return 1;
  }
}
