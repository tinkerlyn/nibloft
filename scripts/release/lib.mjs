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

export function ipadBuildDue(changedPaths) {
  return changedPaths.some((path) => path.startsWith("apps/mobile/") || path.startsWith("packages/"));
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
