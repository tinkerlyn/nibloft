/**
 * Links that open the same screen as another path. `/offline` is My account on its Offline downloads section: it is
 * rewritten to `/account/offline` before the router reads it, so it sets the same `section` parameter, and opening it
 * again after choosing another section selects Offline again like any other link.
 */
const aliases: Readonly<Record<string, string>> = { offline: "account/offline" };

export function resolveAlias(path: string): string {
  const match = /^\/?([^/?#]+)\/?((?:[?#].*)?)$/.exec(path);
  const target = match && aliases[match[1]!];
  return target ? `/${target}${match[2]}` : path;
}
