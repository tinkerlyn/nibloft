export const repository = "tinkerlyn/nibloft";
export const repositoryUrl = `https://github.com/${repository}`;
export const ipadManifest = "apps/mobile/package.json";

const integer = "(0|[1-9][0-9]*)";
const releaseVersion = new RegExp(`^${integer}\\.${integer}\\.${integer}(?:-beta\\.([1-9][0-9]*))?$`);

export function parseVersion(version) {
  const match = releaseVersion.exec(version);
  if (!match || match[0] !== version) return null;
  const [, major, minor, patch, beta] = match;
  const numbers = [major, minor, patch, beta].filter(Boolean).map(Number);
  if (!numbers.every(Number.isSafeInteger)) return null;
  return { version, core: `${major}.${minor}.${patch}`, numbers: numbers.slice(0, 3), beta: beta ? numbers[3] : null };
}

export function requireVersion(version, stableOnly = false) {
  const parsed = parseVersion(version);
  if (!parsed || (stableOnly && parsed.beta !== null)) {
    throw new Error(`Invalid version "${version}". Expected ${stableOnly ? "x.y.z" : "x.y.z or x.y.z-beta.N"}.`);
  }
  return parsed;
}

export function compareVersions(a, b) {
  for (const [index, number] of a.numbers.entries()) {
    if (number !== b.numbers[index]) return number - b.numbers[index];
  }
  if (a.beta === b.beta) return 0;
  if (a.beta === null) return 1;
  if (b.beta === null) return -1;
  return a.beta - b.beta;
}

export function parseTag(name) {
  const version = name.startsWith("v") && parseVersion(name.slice(1));
  return version ? { ...version, name } : null;
}

export function previousTag(tags, { channel, core } = {}) {
  return tags.map(parseTag)
    .filter((tag) => tag && (!core || tag.core === core)
      && (!channel || (tag.beta === null ? "stable" : "beta") === channel))
    .sort((a, b) => compareVersions(b, a))[0] ?? null;
}

export function stableRef(latestBeta, requestedRef, allowNewCommit) {
  if (!latestBeta && !allowNewCommit) {
    throw new Error("No beta exists for this version. Cut a beta first or pass --allow-new-commit.");
  }
  if (latestBeta && requestedRef && requestedRef !== latestBeta.commit && !allowNewCommit) {
    throw new Error(`Stable must reuse ${latestBeta.name} (${latestBeta.commit}). Pass --allow-new-commit to override.`);
  }
  return requestedRef ?? latestBeta?.commit;
}

export function releaseTitle(version) {
  return `Nibloft ${version.core}${version.beta === null ? "" : ` beta ${version.beta}`}`;
}

export function releaseFlags(version) {
  return version.beta === null ? ["--latest"] : ["--prerelease", "--latest=false"];
}

export function imageTags(version) {
  return [version.version, ...(version.beta === null ? [version.numbers.slice(0, 2).join("."), "latest"] : ["beta"])];
}

// Matches the apps/* and packages/* globs in pnpm-workspace.yaml.
export function workspaceManifests(files) {
  return ["package.json", ...files.filter(
    (file) => /^(?:apps|packages)\/[^/]+\/package\.json$/.test(file),
  ).sort()];
}

export function ipadBuildTrailer(message) {
  // A trailer is in the final paragraph of an annotated tag, before any signature.
  const unsigned = message.split(/^-----BEGIN (?:PGP|SSH|SIGNED) SIGNATURE-----$/m)[0].trim();
  const footer = unsigned.split(/\r?\n[ \t]*\r?\n/).at(-1).split(/\r?\n/);
  if (!footer.every((line, index) => /^[\w-]+:[ \t]*/.test(line) || (index > 0 && /^[ \t]/.test(line)))) return null;
  let latest = null;
  for (const line of footer) {
    const value = /^iPad-Build:[ \t]*([1-9][0-9]*)[ \t]*$/i.exec(line)?.[1];
    if (value && Number.isSafeInteger(Number(value))) latest = Math.max(latest ?? 0, Number(value));
  }
  return latest;
}

export function requireIpadBuild(value, previous) {
  const build = Number(value);
  if (!Number.isSafeInteger(build) || build <= 0 || String(build) !== value) {
    throw new Error("--ipad-build must be a positive integer.");
  }
  if (previous !== null && build <= previous) {
    throw new Error(`--ipad-build must be higher than the last recorded build (${previous}).`);
  }
  return build;
}

// Test files that the sources import: the page-type fixtures are in the app's bundle. release.test.mjs checks this list
// against the sources.
const testFilesInApp = /^(?:apps\/mobile\/test\/fixtures\/page-types\/[^/]+\.json|packages\/shared\/test\/formula-date-check\.ts)$/;
// Documents, tests and their fixtures.
const notInApp = /\.md$|^(?:apps\/mobile|packages\/[^/]+)\/docs\/|\/(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

function onlyVersionDiffers(before, after) {
  try {
    const [a, b] = [before, after].map((contents) => {
      const { version: _version, ...rest } = JSON.parse(contents);
      return JSON.stringify(rest);
    });
    return a === b;
  } catch {
    return false; // Added, deleted or unreadable.
  }
}

/**
 * The changed files that can end up in the iPad app, so that a new build is due. When in doubt, a file counts.
 * `read(path)` gives a file's contents before and after the change, null where it did not exist.
 */
export function ipadBuildFiles(changedPaths, read) {
  return changedPaths.filter((path) => {
    if (!path.startsWith("apps/mobile/") && !path.startsWith("packages/")) return false;
    if (testFilesInApp.test(path)) return true;
    if (notInApp.test(path)) return false;
    return !(path.endsWith("/package.json") && onlyVersionDiffers(...read(path)));
  });
}

export function bumpManifest(contents, version, file) {
  const next = requireVersion(version, true);
  const manifest = JSON.parse(contents);
  const current = requireVersion(manifest.version, true);
  if (compareVersions(next, current) < 0) {
    throw new Error(`${file}: cannot go backwards from ${current.core} to ${next.core}.`);
  }
  if (current.core === next.core) return contents;

  // Locate the top-level value using JSON tokens so nested keys and whitespace stay intact.
  const tokens = [...contents.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]:]/g)];
  let depth = 0;
  let value;
  for (const [index, token] of tokens.entries()) {
    const [text] = token;
    if (text === "{" || text === "[") depth++;
    if (text === "}" || text === "]") depth--;
    if (depth === 1 && text.startsWith('"') && JSON.parse(text) === "version" && tokens[index + 1]?.[0] === ":") {
      if (value) throw new Error(`${file}: duplicate top-level version key.`);
      value = tokens[index + 2];
    }
  }
  return contents.slice(0, value.index) + JSON.stringify(version) + contents.slice(value.index + value[0].length);
}

// The log uses a leading NUL per commit and NUL-terminated fields and file names.
export function parseCommitLog(output) {
  const fields = output.split("\0");
  const commits = [];
  let index = 1;
  while (index < fields.length) {
    const hash = fields[index++];
    const subject = fields[index++];
    const files = [];
    while (fields[index]) files.push(fields[index++]);
    index++; // Skip the NUL that precedes the next commit.
    if (files.length) files[0] = files[0].replace(/^\n/, "");
    const ipad = files.some((path) => path.startsWith("apps/mobile/"));
    const web = files.some((path) => !path.startsWith("apps/mobile/")
      && !path.startsWith("docs/") && !/\.md$/i.test(path));
    commits.push({ hash, subject, files, group: ipad && web ? "both" : ipad ? "ipad" : web ? "web" : "other" });
  }
  return commits;
}

export function collectNotes(gitOutput, readPr) {
  const prs = new Map();
  return parseCommitLog(gitOutput).map(({ subject, ...commit }) => {
    const suffix = / \(#([0-9]+)\)$/.exec(subject);
    if (!suffix) return { ...commit, subject, pr: null };
    const number = Number(suffix[1]);
    if (readPr && !prs.has(number)) {
      const { title, body } = JSON.parse(readPr(number));
      prs.set(number, { title, body: Array.from(body ?? "").slice(0, 1500).join("") });
    }
    const pr = { number, url: `${repositoryUrl}/pull/${number}`, ...prs.get(number) };
    return { ...commit, subject: subject.slice(0, suffix.index), pr };
  });
}

export function renderNotes(commits, highlights = "") {
  const sections = [["web", "Web and server"], ["ipad", "iPad"]].flatMap(([group, title]) => {
    const changes = commits.filter((commit) => commit.group === group || commit.group === "both")
      .map(({ subject, pr }) => `- ${subject}${pr ? ` ([#${pr.number}](${pr.url}))` : ""}`);
    return changes.length ? [[`### ${title}`, "", ...changes].join("\n")] : [];
  });
  return [
    ...(highlights ? ["## Highlights", highlights.trim()] : []),
    ...(sections.length ? ["## Changes", ...sections] : []),
  ].join("\n\n") + "\n";
}

// What the app's What's new window shows: the highlights when the notes have them, otherwise all of the notes,
// one heading level below the version heading, then a link to the full list on the GitHub release.
export function changelogBody(notes, version) {
  const text = notes.replace(/\r\n?/g, "\n").trim();
  const highlights = /^## Highlights[ \t]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(text)?.[1].trim();
  const body = (highlights || text).split("\n").map((line) => (/^#{1,5} /.test(line) ? `#${line}` : line)).join("\n");
  return `${body}\n\n[All changes in ${version}](${repositoryUrl}/releases/tag/v${version})`;
}

const sectionName = String.raw`(?:Unreleased|(?:[0-9]+\.){2}[0-9]+(?:-beta\.[0-9]+)?)`;
const sectionEnd = new RegExp(String.raw`^(?:## \[${sectionName}\]|\[${sectionName}\]:[ \t]+)`, "mi");

// Where a "## [name]" section starts, where its body starts, and where the next section or the link list begins.
function changelogSection(contents, name) {
  const heading = new RegExp(String.raw`^## \[${name.replaceAll(".", "\\.")}\][^\r\n]*`, "m").exec(contents);
  if (!heading) return null;
  const bodyStart = heading.index + heading[0].length;
  const next = sectionEnd.exec(contents.slice(bodyStart));
  return { start: heading.index, bodyStart, end: next ? bodyStart + next.index : contents.length };
}

export function hasChangelogSection(contents, version) {
  return changelogSection(contents, version) !== null;
}

export function insertChangelog(contents, { version, date, notes, clear = false, replace = false }) {
  const newline = contents.includes("\r\n") ? "\r\n" : "\n";
  let unreleased = changelogSection(contents, "Unreleased");
  if (!unreleased) throw new Error("Changelog is missing its ## [Unreleased] heading.");
  let result = contents;
  if (clear) {
    const rest = result.slice(unreleased.end);
    result = result.slice(0, unreleased.bodyStart) + newline + (rest ? newline + rest : "");
  }
  const section = [`## [${version}] - ${date}`, "", changelogBody(notes, version)].join("\n").replace(/\n/g, newline);
  const existing = changelogSection(result, version);
  if (existing) {
    if (!replace) throw new Error(`Changelog already contains ${version}. Pass --replace to rewrite it.`);
    const rest = result.slice(existing.end);
    return result.slice(0, existing.start) + section + newline + (rest ? newline + rest : "");
  }

  unreleased = changelogSection(result, "Unreleased");
  const kept = result.slice(unreleased.bodyStart, unreleased.end).trimEnd();
  const remaining = result.slice(unreleased.end);
  result = result.slice(0, unreleased.bodyStart) + kept + newline.repeat(2) + section + newline;
  if (remaining) result += newline + remaining;

  const linkReferences = /^\[(?:Unreleased|[0-9]+\.[0-9]+\.[0-9]+(?:-beta\.[0-9]+)?)\]:[ \t]+/mi.exec(remaining);
  if (linkReferences) {
    const tag = `v${version}`;
    const previous = /^## \[((?:[0-9]+\.){2}[0-9]+(?:-beta\.[0-9]+)?)\]/m.exec(remaining)?.[1];
    const url = previous ? `${repositoryUrl}/compare/v${previous}...${tag}` : `${repositoryUrl}/releases/tag/${tag}`;
    const newLink = `[${version}]: ${url}`;
    const unreleasedLink = /^\[Unreleased\]:[ \t]+.*\bcompare\/[.\w-]+\.\.\.([^\s\r]+).*$/mi;
    if (unreleasedLink.test(result)) {
      result = result.replace(unreleasedLink, (_, target) =>
        `[Unreleased]: ${repositoryUrl}/compare/${tag}...${target}${newline}${newLink}`);
    } else {
      result = result.replace(/^\[(?=(?:Unreleased|[0-9]+\.[0-9]+\.[0-9]+(?:-beta\.[0-9]+)?)\]:)/mi, `${newLink}${newline}[`);
    }
  }
  return result;
}

// The desktop app's update manifests, written by electron-builder for its GitHub provider. A GitHub feed has a single
// channel, so every release carries the same files, betas included:
//   latest-mac.yml          macOS, arm64 and x64 (zip and dmg of each)
//   latest.yml              Windows, x64 and arm64 installers
//   latest-linux.yml        Linux x64 (AppImage and deb)
//   latest-linux-arm64.yml  Linux arm64 (AppImage and deb)
// electron-updater tells the channels apart by the releases themselves: an app on a stable version asks GitHub for its
// "latest" release, which is never a beta; an app on a beta version takes the newest release in the releases feed, a
// beta or a stable version, and reads its beta*.yml, falling back to latest*.yml, which is what it finds.
export const desktopPlatforms = ["mac", "win", "linux"];

/** The files a desktop release carries for one system: its manifests with the installers they list, and blockmaps. */
export function desktopArtifacts(version, platform) {
  const name = (arch, ext) => `Nibloft-${version}-${arch}.${ext}`;
  switch (platform) {
    case "mac":
      return {
        manifests: { "latest-mac.yml": ["arm64", "x64"].flatMap((arch) => [name(arch, "zip"), name(arch, "dmg")]) },
        blockmaps: ["arm64", "x64"].flatMap((arch) => [`${name(arch, "zip")}.blockmap`, `${name(arch, "dmg")}.blockmap`]),
      };
    case "win":
      return { manifests: { "latest.yml": [name("x64", "exe"), name("arm64", "exe")] }, blockmaps: ["x64", "arm64"].map((arch) => `${name(arch, "exe")}.blockmap`) };
    case "linux":
      // The AppImage's name has no version, so that electron-updater can replace an installed one in place.
      return {
        manifests: {
          "latest-linux.yml": ["Nibloft-x86_64.AppImage", name("amd64", "deb")],
          "latest-linux-arm64.yml": ["Nibloft-arm64.AppImage", name("arm64", "deb")],
        },
        blockmaps: [],
      };
    default:
      throw new Error(`Unknown desktop platform "${platform}". Expected ${desktopPlatforms.join(", ")}.`);
  }
}

/** The parts of an electron-builder update manifest checked here: its version and the files it lists. */
export function parseUpdateManifest(text) {
  const unquote = (value) => value.trim().replace(/^'(.*)'$|^"(.*)"$/, "$1$2");
  const version = /^version:[ \t]*(.+)$/m.exec(text)?.[1];
  const files = [];
  for (const line of text.split(/\r?\n/)) {
    const item = /^ {2}- url:[ \t]*(.+)$/.exec(line);
    if (item) files.push({ url: unquote(item[1]) });
    const field = !item && /^ {4}(\w+):[ \t]*(.+)$/.exec(line);
    if (field && files.length) files.at(-1)[field[1]] = unquote(field[2]);
  }
  if (!version || files.length === 0) throw new Error("Not an update manifest: no version or no files.");
  return { version: unquote(version), files };
}

/**
 * What `pnpm release desktop --upload` attaches for these systems: installers and blockmaps first, manifests last, so
 * that no manifest is ever published before the files it names. Refuses a manifest of another version, a file that
 * differs from what its manifest says (`hash(name)`: base64 SHA-512, as in manifests), a missing file, and any other
 * installer or manifest in the folder (another version's, or a channel file a GitHub feed never uses).
 */
export function desktopUploadPlan({ version, platforms, files, read, hash }) {
  requireVersion(version);
  const present = new Set(files);
  const expected = platforms.map((platform) => desktopArtifacts(version, platform));
  const installers = expected.flatMap(({ manifests }) => Object.values(manifests).flat());
  const blockmaps = expected.flatMap(({ blockmaps }) => blockmaps);
  const manifests = expected.flatMap(({ manifests }) => Object.keys(manifests));
  const problems = [];
  for (const file of [...installers, ...blockmaps, ...manifests]) if (!present.has(file)) problems.push(`${file} is missing.`);
  // Another system's files may be there (they are left out); anything else that looks like a release file may not.
  const belongs = new Set(desktopPlatforms.flatMap((platform) => {
    const { manifests, blockmaps } = desktopArtifacts(version, platform);
    return [...Object.keys(manifests), ...Object.values(manifests).flat(), ...blockmaps];
  }));
  for (const file of files) {
    if (!belongs.has(file) && !file.startsWith("builder-") && /\.(?:dmg|zip|exe|deb|AppImage|blockmap|ya?ml)$/i.test(file)) {
      problems.push(`${file} doesn't belong to ${version}.`);
    }
  }
  for (const [manifest, urls] of expected.flatMap(({ manifests }) => Object.entries(manifests))) {
    if (!present.has(manifest)) continue;
    let parsed;
    try {
      parsed = parseUpdateManifest(read(manifest));
    } catch (error) {
      problems.push(`${manifest}: ${error.message}`);
      continue;
    }
    if (parsed.version !== version) problems.push(`${manifest} is for ${parsed.version}, not ${version}.`);
    const listed = parsed.files.map(({ url }) => url);
    if ([...listed].sort().join("\n") !== [...urls].sort().join("\n")) problems.push(`${manifest} lists ${listed.join(", ")}; expected ${urls.join(", ")}.`);
    for (const { url, sha512 } of parsed.files) {
      if (present.has(url) && urls.includes(url) && hash(url) !== sha512) problems.push(`${url} differs from what ${manifest} says (sha512).`);
    }
  }
  if (problems.length) throw new Error(`Refusing to upload:\n  ${problems.join("\n  ")}`);
  return { files: [...installers, ...blockmaps], manifests };
}

/** A beta's installers go to a pre-release, a stable version's to a normal release; never to a draft. */
export function requireDesktopRelease(version, release) {
  const parsed = requireVersion(version);
  if (release.isDraft) throw new Error(`The GitHub release of v${version} is still a draft.`);
  if (release.isPrerelease !== (parsed.beta !== null)) {
    throw new Error(`The GitHub release of v${version} is ${release.isPrerelease ? "a pre-release" : "not a pre-release"}; `
      + `a ${parsed.beta === null ? "stable version's" : "beta's"} must ${parsed.beta === null ? "not " : ""}be one.`);
  }
}

// Where the installers in a folder come from. apps/desktop/scripts/build-desktop.mjs writes build-stamp.json into its
// output folder: the version, and for each system the commit it was built from, whether the working tree had changes,
// whether it was signed and its architectures. A system's entry is removed when its build starts and written when it
// ends, so files of a build that failed halfway are never vouched for. `pnpm release desktop` builds from a git archive
// of the tag and passes the commit (--from-archive); a hand-run build records the checkout's HEAD.
export const desktopStampFile = "build-stamp.json";

/**
 * Systems whose installers must be signed: `pnpm release desktop --upload` refuses an unsigned build for them. Empty
 * while nothing is signed. Once signed apps of a system are installed, an unsigned update breaks them: Squirrel.Mac
 * refuses it on every Restart, and a signed Windows app (its app-update.yml names the publisher) refuses it as
 * ERR_UPDATER_INVALID_SIGNATURE and downloads it again every hour. So add "mac" here in the change that switches macOS
 * signing on (a Developer ID certificate, notarization), and "win" in the one that switches on Azure Trusted Signing.
 */
export const desktopMustBeSigned = [];

/** The stamp after `platform`'s build started (`entry` null) or ended. Entries of another version are dropped. */
export function updateDesktopStamp(stamp, version, platform, entry) {
  const systems = stamp?.version === version && stamp.systems ? { ...stamp.systems } : {};
  if (entry) systems[platform] = entry;
  else delete systems[platform];
  return { version, systems };
}

/** Refuses installers that weren't built from the tag's commit, from a clean tree, and signed where they must be. */
export function checkDesktopStamp({ stamp, version, commit, platforms, mustBeSigned = desktopMustBeSigned }) {
  const tag = `v${version}`;
  if (!stamp) throw new Error(`Refusing to upload: ${desktopStampFile} is missing, so nothing says these files were built from ${tag}. Build them again.`);
  const problems = [];
  if (stamp.version !== version) problems.push(`They were built as ${stamp.version}, not ${version}.`);
  for (const platform of platforms) {
    const built = stamp.systems?.[platform];
    if (!built) {
      problems.push(`${platform}: no finished build recorded in ${desktopStampFile}.`);
      continue;
    }
    if (built.commit !== commit) problems.push(`${platform}: built from ${built.commit ? built.commit.slice(0, 12) : "an unknown commit"}, not ${tag} (${commit.slice(0, 12)}).`);
    else if (!built.clean) problems.push(`${platform}: built from a working tree with uncommitted changes.`);
    if (mustBeSigned.includes(platform) && !built.signed) {
      problems.push(`${platform}: unsigned, but ${platform} installers must be signed (desktopMustBeSigned in scripts/release/lib.mjs).`);
    }
  }
  if (problems.length) throw new Error(`Refusing to upload:\n  ${problems.join("\n  ")}`);
}

/**
 * The code signing identities named in `security find-identity -v -p codesigning` output, or in the certificates
 * `openssl pkcs12 -nokeys` prints from a .p12 file (their friendlyName, or the subject's common name).
 */
export function signingIdentityNames(output) {
  const names = [
    ...[...output.matchAll(/^\s*\d+\) [0-9A-F]{40} "(.+)"\s*$/gm)].map((m) => m[1]),
    ...[...output.matchAll(/^\s*friendlyName: (.+?)\s*$/gm)].map((m) => m[1]),
    ...[...output.matchAll(/\bCN ?= ?(.+?)(?=\/[A-Za-z]+=|, ?[A-Za-z]+ ?=|\s*$)/gm)].map((m) => m[1]),
  ];
  return [...new Set(names)];
}

const developerId = "Developer ID Application: ";

/**
 * The Developer ID Application identity to sign macOS apps with, as electron-builder's `mac.identity` wants it (the
 * name without its type). Without an explicit one, electron-builder falls back to any other identity it finds, an
 * "Apple Development" one included, which Gatekeeper and notarization reject; with none at all, it builds unsigned.
 */
export function pickDeveloperId(names, qualifier) {
  const wanted = qualifier?.trim().replace(/^Developer ID Application:\s*/, "") || null;
  const match = names.find((name) => name.startsWith(developerId) && (!wanted || name.includes(wanted)));
  if (match) return match.slice(developerId.length);
  throw new Error(`--signed: no "Developer ID Application" identity${wanted ? ` matching "${wanted}"` : ""} found (found: ${names.join("; ") || "none"}). `
    + "A release is signed with a Developer ID Application certificate only, never an Apple Development or other one.");
}
