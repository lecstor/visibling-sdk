// Argument parsing for the `visibling-sourcemaps` CLI, kept out of the bin
// entrypoint so the flag/env/exit-code contract has unit tests.

export const USAGE = `visibling-sourcemaps - upload source maps to Visibling

Usage:
  visibling-sourcemaps --dir <dir> --version <version> --endpoint <url> [options]

Options:
  --dir <dir>            Directory scanned recursively for *.map files (required)
  --version <version>    Release identifier reported by the client/proxy (required)
  --endpoint <url>       Visibling origin, e.g. https://visibling.example (required);
                         env VISIBLING_ENDPOINT
  --api-key <key>        Source map key (vis_map_...); env VISIBLING_SOURCEMAP_KEY
  --concurrency <n>      Parallel uploads (default 4)
  --dry-run              List files without uploading (needs no key or origin)
  --allow-empty          Do not fail when no *.map files are found
  -h, --help             Show this help
`;

export interface CliOptions {
  dir: string;
  version: string;
  apiKey?: string;
  endpoint?: string;
  concurrency: number;
  dryRun: boolean;
  allowEmpty: boolean;
}

export class UsageError extends Error {}

function splitFlag(arg: string): [string, string | undefined] {
  const equals = arg.indexOf("=");
  if (equals === -1) return [arg, undefined];
  return [arg.slice(0, equals), arg.slice(equals + 1)];
}

function parseConcurrency(raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new UsageError(`--concurrency must be a positive integer, got "${raw}"`);
  }
  return value;
}

/**
 * Parses `process.argv.slice(2)`. Flags win over environment variables; a
 * dry run deliberately needs neither a key nor an origin because it never
 * leaves the machine.
 */
export function parseArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): CliOptions | "help" {
  const values: Partial<CliOptions> = { dryRun: false, allowEmpty: false };

  for (let index = 0; index < argv.length; index += 1) {
    const [flag, inline] = splitFlag(argv[index]!);
    const takeValue = (): string => {
      if (inline !== undefined) return inline;
      index += 1;
      const next = argv[index];
      if (next === undefined) throw new UsageError(`${flag} requires a value`);
      return next;
    };

    switch (flag) {
      case "-h":
      case "--help":
        return "help";
      case "--dir":
        values.dir = takeValue();
        break;
      case "--version":
        values.version = takeValue();
        break;
      case "--api-key":
        values.apiKey = takeValue();
        break;
      case "--endpoint":
        values.endpoint = takeValue();
        break;
      case "--concurrency":
        values.concurrency = parseConcurrency(takeValue());
        break;
      case "--dry-run":
        values.dryRun = true;
        break;
      case "--allow-empty":
        values.allowEmpty = true;
        break;
      default:
        throw new UsageError(`Unknown option: ${flag}`);
    }
  }

  const dir = values.dir;
  const version = values.version;
  if (!dir) throw new UsageError("--dir is required");
  if (!version) throw new UsageError("--version is required");

  const dryRun = values.dryRun ?? false;
  const endpoint = values.endpoint ?? env["VISIBLING_ENDPOINT"];
  const apiKey = values.apiKey ?? env["VISIBLING_SOURCEMAP_KEY"];
  if (!dryRun) {
    if (!endpoint) {
      throw new UsageError("--endpoint (or VISIBLING_ENDPOINT) is required");
    }
    if (!apiKey) {
      throw new UsageError("--api-key (or VISIBLING_SOURCEMAP_KEY) is required");
    }
  }

  return {
    dir,
    version,
    apiKey: apiKey || undefined,
    endpoint: endpoint || undefined,
    concurrency: values.concurrency ?? 4,
    dryRun,
    allowEmpty: values.allowEmpty ?? false,
  };
}
