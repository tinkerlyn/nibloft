import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const numeric = /^(0|[1-9][0-9]*)$/;
const semver = /^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function readVersion(version: string | undefined | null) {
  const match = semver.exec(version?.trim() ?? "");
  if (!match) return null;
  const prerelease = match[4]?.split(".") ?? [];
  if (prerelease.some((part) => /^\d+$/.test(part) && !numeric.test(part))) return null;
  return { core: [match[1]!, match[2]!, match[3]!] as const, prerelease };
}

/** The major, minor and patch parts of a version, or null for an invalid version. */
export function parseVersion(
  v: string | undefined | null,
): [number, number, number] | null {
  const version = readVersion(v);
  return version ? [Number(version.core[0]), Number(version.core[1]), Number(version.core[2])] : null;
}

export function isNewer(candidate: string, than: string): boolean {
  const a = readVersion(candidate);
  const b = readVersion(than);
  if (!a || !b) return false;
  for (const [index, part] of a.core.entries()) {
    const other = b.core[index]!;
    if (part !== other) return BigInt(part) > BigInt(other);
  }
  if (!a.prerelease.length || !b.prerelease.length) return a.prerelease.length < b.prerelease.length;
  for (const [index, part] of a.prerelease.entries()) {
    const other = b.prerelease[index];
    if (other === undefined) return true;
    if (part === other) continue;
    const partIsNumeric = numeric.test(part);
    const otherIsNumeric = numeric.test(other);
    if (partIsNumeric && otherIsNumeric) return BigInt(part) > BigInt(other);
    if (partIsNumeric !== otherIsNumeric) return otherIsNumeric;
    return part > other;
  }
  return false;
}

/**
 * The running version: the image's (NIBLOFT_VERSION, set from the release tag), or else the one in package.json
 * followed by "-dev" (development, or an image built from a branch).
 */
export function currentVersion(): string {
  const env = process.env.NIBLOFT_VERSION;
  if (parseVersion(env)) return env!.replace(/^v/, "");
  try {
    const pkg = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "package.json",
    );
    const version = (
      JSON.parse(fs.readFileSync(pkg, "utf8")) as { version?: string }
    ).version;
    if (parseVersion(version)) return `${version}-dev`;
  } catch {
    // No package.json next to the code.
  }
  return "dev";
}

export interface LatestRelease {
  version: string;
  url: string;
  publishedAt: string | null;
}

const EVERY_MS = 12 * 3600_000;

/** Asks GitHub for the latest release, at start and twice a day, for administrators. */
export function createUpdates(opts: {
  enabled: boolean;
  url: string;
  log: { warn: (o: unknown, msg: string) => void };
  publishRelease?: (release: LatestRelease) => void;
}) {
  let latest: LatestRelease | null = null;
  let checkedAt: Date | null = null;
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<void> | null = null;

  async function check(): Promise<void> {
    if (!opts.enabled) return;
    running ??= (async () => {
      try {
        const res = await fetch(opts.url, {
          headers: {
            accept: "application/vnd.github+json",
            "user-agent": "Nibloft update check",
          },
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as {
          tag_name?: string;
          html_url?: string;
          published_at?: string;
          draft?: boolean;
          prerelease?: boolean;
        };
        if (
          body.tag_name &&
          parseVersion(body.tag_name) &&
          !body.draft &&
          !body.prerelease
        ) {
          const release = {
            version: body.tag_name.replace(/^v/, ""),
            url: body.html_url ?? "",
            publishedAt: body.published_at ?? null,
          };
          opts.publishRelease?.(release);
          latest = release;
        }
        checkedAt = new Date();
      } catch (err) {
        opts.log.warn({ err }, "Couldn't check for a new Nibloft release");
      } finally {
        running = null;
      }
    })();
    return running;
  }

  return {
    start() {
      if (!opts.enabled || timer) return;
      // A little after start, so that it never slows it down.
      setTimeout(() => void check(), 10_000).unref();
      timer = setInterval(() => void check(), EVERY_MS);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    check,
    enabled: () => opts.enabled,
    latest: () => latest,
    checkedAt: () => checkedAt,
  };
}

export type Updates = ReturnType<typeof createUpdates>;
