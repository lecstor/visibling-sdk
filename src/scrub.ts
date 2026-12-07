// Many apps put a secret in the URL path: a share link, an invite, a magic-link
// landing page. The client records the current path on every event, so an app with
// such URLs needs those segments masked before they leave the page or the proxy.
// This is the stock masker for `scrubPath`; apps with other shapes write their own.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Replace every path segment of `minLength` or more URL-safe characters
 * (`A-Z a-z 0-9 _ -`) with `:token`. UUIDs are kept: they are record ids, which
 * normally need a session to open, and they are what makes a path useful in a report.
 */
export function maskTokenSegments(path: string, minLength = 32): string {
  const segment = new RegExp(`(?<=/)[A-Za-z0-9_-]{${Math.max(1, Math.floor(minLength))},}(?![A-Za-z0-9_-])`, "g");
  return path.replace(segment, (match) => (UUID.test(match) ? match : ":token"));
}
