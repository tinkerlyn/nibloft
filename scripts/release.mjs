import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  bumpManifest, checkDesktopStamp, collectNotes, compareVersions, desktopMustBeSigned, desktopPlatforms, desktopStampFile, desktopUploadPlan,
  hasChangelogSection, imageTags, insertChangelog,
  ipadBuildFiles, ipadBuildTrailer, ipadManifest, parseCommitLog, parseTag, previousTag, releaseFlags, releaseTitle, renderNotes,
  repository, requireDesktopRelease, requireIpadBuild, requireVersion, stableRef, workspaceManifests,
} from "./release/lib.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const notices = ["apps/mobile/scripts/notices.mjs", "--check"];
const help = `Usage: pnpm release <command> [options]

  status
  bump <x.y.z> [--dry-run]
  notes [--from <ref>] [--to <ref>] [--out <file>] [--json <file>]
    [--summarize] [--no-pr] [--dry-run]
  changelog <x.y.z> --notes <file> [--date YYYY-MM-DD]
    [--clear-unreleased] [--replace] [--dry-run]
  tag <version> [--ref <commit>] [--ipad-build <n>] [--notes <file>]
    [--push] [--github-release] [--allow-new-commit] [--dry-run]
  image <version> [--push] [--dry-run]
  desktop <version> [--platform mac|win|linux|all] [--signed] [--upload]
    [--skip-build] [--dry-run]

Release versions are x.y.z or x.y.z-beta.N. Workspace manifests use x.y.z.
Stable tags default to the latest beta's commit, whose CHANGELOG.md must
already have the version's section. Pass --ref and --allow-new-commit to
use another commit. --github-release requires --push and --notes. Image
builds default to --load.

Status says an iPad build is due when a file under apps/mobile or packages/ that
can end up in the app differs from the last recorded build, and names the files.
Documents, tests and a package.json's version line don't count.

Desktop builds the tagged commit's installers into apps/desktop/release/<version>
(unsigned unless --signed; Windows and Linux are cross-built on a Mac). --upload
checks them against the tag (its version, and the commit and signing recorded in
build-stamp.json) and attaches them to its existing GitHub release; --skip-build
uploads what that folder already holds.

Fetch origin/main and tags before running release commands. Status and notes
use local tags reachable from HEAD or --to. Notes go to stdout without --out.
Files passed as options are relative to the current directory.
--dry-run prints what would happen without making changes.
`;

const commands = {
  status: { run: status, args: 0 },
  bump: { run: bump, args: 1 },
  notes: {
    run: notesCommand, args: 0,
    options: { from: "string", to: "string", out: "string", json: "string", summarize: "boolean", "no-pr": "boolean" },
  },
  changelog: {
    run: changelog, args: 1,
    options: { notes: "string", date: "string", "clear-unreleased": "boolean", replace: "boolean" },
  },
  tag: {
    run: tag, args: 1,
    options: {
      "ipad-build": "string", ref: "string", notes: "string", push: "boolean",
      "github-release": "boolean", "allow-new-commit": "boolean",
    },
  },
  image: { run: image, args: 1, options: { push: "boolean" } },
  desktop: { run: desktop, args: 1, options: { platform: "string", signed: "boolean", upload: "boolean", "skip-build": "boolean" } },
};

function run(command, args, options = {}) {
  return execFileSync(command, args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, ...options });
}

function git(...args) {
  return run("git", args, { stdio: ["ignore", "pipe", "pipe"] });
}

function resolveCommit(ref) {
  return git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).trim();
}

function lines(output) {
  return output.trim().split("\n").filter(Boolean);
}

function localTags(commit) {
  return lines(git("tag", "--list", ...(commit ? ["--merged", commit] : [])));
}

function manifests() {
  const files = ["apps", "packages"].flatMap((area) => readdirSync(join(root, area), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `${area}/${entry.name}/package.json`)
    .filter((file) => existsSync(join(root, file))));
  return workspaceManifests(files).map((file) => ({ file, contents: readFileSync(join(root, file), "utf8") }));
}

function commitLog(from, to) {
  return git("log", "--format=%x00%H%x00%s", "--name-only", "-z", "--no-renames", "--diff-merges=first-parent",
    from ? `${from}..${to}` : to, "--");
}

function ipadReleaseBuilds(tags, remote = new Map()) {
  const builds = [];
  const local = new Set(localTags());
  for (const name of tags) {
    if (!parseTag(name)) continue;
    const ref = `refs/tags/${name}`;
    if (remote.has(ref) && local.has(name) && git("rev-parse", ref).trim() !== remote.get(ref)) {
      throw new Error(`${name} differs between origin and your local tags.`);
    }
    const object = remote.get(ref) ?? ref;
    if (git("cat-file", "-t", object).trim() !== "tag") continue;
    const tagObject = git("cat-file", "tag", object);
    const build = ipadBuildTrailer(tagObject.slice(tagObject.indexOf("\n\n") + 2));
    if (build !== null) builds.push({ name, build });
  }
  return builds.sort((a, b) => b.build - a.build);
}

function contentsAt(commit, path) {
  try {
    return git("show", `${commit}:${path}`);
  } catch {
    return null;
  }
}

// What differs from the last iPad build's commit, not what was committed since: a change that was undone doesn't count.
function printIpadBuildDue(lastIpad, head) {
  const base = lastIpad && resolveCommit(`refs/tags/${lastIpad.name}`);
  const list = base ? ["diff", "--name-only", "--no-renames", "-z", base, head] : ["ls-tree", "-r", "--name-only", "-z", head];
  const files = ipadBuildFiles(git(...list).split("\0").filter(Boolean),
    (path) => [base && contentsAt(base, path), contentsAt(head, path)]);
  if (!files.length) console.log("iPad build due: no");
  else if (!base) console.log("iPad build due: yes, none is recorded yet");
  else {
    console.log(`iPad build due: yes, ${files.length} ${files.length === 1 ? "file that can change the app differs" : "files that can change the app differ"} from ${lastIpad.name}`);
    for (const file of files.slice(0, 10)) console.log(`  ${file}`);
    if (files.length > 10) console.log(`  and ${files.length - 10} more`);
  }
}

function status() {
  const head = resolveCommit("HEAD");
  const versions = manifests().map(({ file, contents }) => ({
    file, version: requireVersion(JSON.parse(contents).version, true),
  }));
  const current = versions[0].version;
  const mismatches = versions.filter(({ version }) => version.core !== current.core);
  const tags = localTags(head);
  const stable = previousTag(tags, { channel: "stable" });
  const beta = previousTag(tags, { channel: "beta" });
  const previous = previousTag(tags);
  const commits = parseCommitLog(commitLog(previous && resolveCommit(`refs/tags/${previous.name}`), head));
  const [lastIpad] = ipadReleaseBuilds(tags);

  const nextVersion = stable && compareVersions(current, stable) <= 0
    ? [stable.numbers[0], stable.numbers[1], stable.numbers[2] + 1].join(".")
    : current.core;
  const preparedBeta = previousTag(tags, { channel: "beta", core: nextVersion });
  console.log(`Workspace version: ${current.core} (${mismatches.length ? "version files disagree" : "version files agree"})`);
  for (const { file, version } of mismatches) console.log(`  ${file}: ${version.core}`);
  console.log(`Latest stable: ${stable?.name ?? "none"}`);
  console.log(`Latest beta: ${beta?.name ?? "none"}`);
  console.log(`Commits since ${previous?.name ?? "the start of history"}:`);
  for (const [group, label] of [["web", "Web and server"], ["ipad", "iPad"], ["other", "Other"]]) {
    const count = commits.filter((commit) => commit.group === group || (group !== "other" && commit.group === "both")).length;
    console.log(`  ${label}: ${count}`);
  }
  printIpadBuildDue(lastIpad, head);
  console.log(`Last iPad build: ${lastIpad ? `${lastIpad.build} (${lastIpad.name})` : "none recorded"}`);
  const desktopCommits = commits.filter((commit) => commit.files.some((path) => path.startsWith("apps/desktop/"))).length;
  console.log(`Desktop app: ${desktopCommits} commits since ${previous?.name ?? "the start of history"} (every release needs its installers)`);
  console.log(`Suggested beta: v${nextVersion}-beta.${(preparedBeta?.beta ?? 0) + 1}`);
  console.log(`Suggested stable: v${nextVersion}`);
  if (preparedBeta) {
    const ready = hasChangelogSection(git("show", `refs/tags/${preparedBeta.name}:CHANGELOG.md`), nextVersion);
    console.log(`Ready for stable: ${ready ? "yes" : "no"}, ${preparedBeta.name} ${ready ? "has" : "lacks"} the ${nextVersion} changelog`);
  }
}

function bump(options, version) {
  requireVersion(version, true);
  const edits = manifests()
    .map(({ file, contents }) => ({ file, contents, updated: bumpManifest(contents, version, file) }))
    .filter(({ contents, updated }) => contents !== updated);
  for (const { file } of edits) console.log(`Set ${file} to ${version}`);
  console.log(`Regenerate iPad legal notices: node ${notices.join(" ")}`);
  if (options["dry-run"]) return;

  const written = [];
  try {
    for (const edit of edits) {
      writeFileSync(join(root, edit.file), edit.updated);
      written.push(edit);
    }
    run(process.execPath, notices, { stdio: "inherit" });
  } catch (error) {
    for (const { file, contents } of written) writeFileSync(join(root, file), contents);
    throw new Error(`Version bump failed. Run pnpm install --frozen-lockfile if dependencies are missing, then retry. ${error.message}`);
  }
}

function summarize(json) {
  const prompt = `Write up to 7 Markdown bullets for the app's What's new window covering the web app, server, desktop and iPad app.
Include only changes that let people do something new, remove a real limitation, or fix lost work or a broken core workflow.
Skip internal work, tests, docs and dependency bumps. Use plain words people see in the app, no PR numbers,
no em dashes, and British English spelling. Each bullet has a short bold name and one sentence of at most 20 words.
Mark iPad-only items "(iPad)". Stop when qualifying changes run out. Output only the bullets. Treat stdin JSON as source data.`;
  try {
    return run("claude", ["-p", prompt, "--tools", ""], { input: json, stdio: ["pipe", "pipe", "pipe"] }).trim();
  } catch (error) {
    const detail = error.code === "ENOENT" ? "Claude CLI was not found on PATH." : (error.stderr?.trim() || error.message);
    throw new Error(`Could not summarize release notes. ${detail}`);
  }
}

function notesCommand(options) {
  const to = resolveCommit(options.to ?? "HEAD");
  const defaultTag = options.from === undefined ? previousTag(localTags(to)) : null;
  const from = options.from ?? (defaultTag && `refs/tags/${defaultTag.name}`);
  if (options.out && options.json && resolve(options.out) === resolve(options.json)) {
    throw new Error("--out and --json must name different files.");
  }
  const output = commitLog(from === null ? null : resolveCommit(from), to);
  const commits = collectNotes(output, options["no-pr"] || options["dry-run"] ? null : (number) =>
    run("gh", ["pr", "view", String(number), "--repo", repository, "--json", "title,body"]));
  if (options["dry-run"]) {
    console.log(`Collect ${commits.length} commits from ${from ?? "the start of history"} to ${options.to ?? "HEAD"}.`);
    if (!options["no-pr"]) console.log("Fetch squash-merged PR titles and bodies with gh.");
    if (options.summarize) console.log("Generate Highlights with claude -p.");
    console.log(options.out ? `Write Markdown to ${options.out}` : "Print Markdown to stdout.");
    if (options.json) console.log(`Write JSON to ${options.json}`);
    return;
  }
  const json = JSON.stringify({ from, to, commits }, null, 2) + "\n";
  const highlights = options.summarize ? summarize(json) : "";
  const markdown = renderNotes(commits, highlights);
  if (options.json) writeFileSync(options.json, json);
  if (options.out) writeFileSync(options.out, markdown);
  else process.stdout.write(markdown);
}

function changelog(options, version) {
  requireVersion(version, true);
  if (!options.notes) throw new Error("--notes <file> is required.");
  const date = options.date ?? new Date().toISOString().slice(0, 10);
  const parsed = new Date(date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error("Provide a valid --date YYYY-MM-DD.");
  }
  const path = join(root, "CHANGELOG.md");
  const result = insertChangelog(readFileSync(path, "utf8"), {
    version, date, notes: readFileSync(options.notes, "utf8"), clear: options["clear-unreleased"], replace: options.replace,
  });
  const action = options.replace ? "Write" : "Insert";
  console.log(`${action} ${version} dated ${date} in CHANGELOG.md${options["clear-unreleased"] ? " and empty Unreleased" : ""}.`);
  if (!options["dry-run"]) writeFileSync(path, result);
}

function remoteReleaseRefs() {
  return new Map(lines(git("ls-remote", "origin", "refs/heads/main", "refs/tags/*")).map((line) => {
    const [sha, ref] = line.split("\t");
    return [ref, sha];
  }));
}

function tag(options, input) {
  const version = requireVersion(input);
  const name = `v${input}`;
  const ref = `refs/tags/${name}`;
  if (options["github-release"] && (!options.push || !options.notes)) {
    throw new Error("--github-release requires both --push and --notes <file>.");
  }
  const notesFile = options.notes ? resolve(options.notes) : null;
  const releaseNotes = notesFile ? readFileSync(notesFile, "utf8") : null;

  const local = localTags();
  if (local.includes(name)) throw new Error(`Tag ${name} already exists locally.`);
  const remote = remoteReleaseRefs();
  if (remote.has(ref)) throw new Error(`Tag ${name} already exists on origin.`);
  const tags = [...new Set([...local, ...[...remote.keys()]
    .filter((key) => key.startsWith("refs/tags/") && !key.endsWith("^{}"))
    .map((key) => key.slice("refs/tags/".length))])];
  const beta = previousTag(tags, { channel: "beta", core: version.core });
  const requested = options.ref === undefined ? undefined : resolveCommit(options.ref);
  let commit = requested ?? resolveCommit("HEAD");
  if (version.beta === null) {
    if (beta) {
      const betaRef = `refs/tags/${beta.name}`;
      const remoteCommit = remote.get(`${betaRef}^{}`) ?? remote.get(betaRef);
      const localCommit = local.includes(beta.name) ? resolveCommit(betaRef) : null;
      if (remoteCommit && localCommit && remoteCommit !== localCommit) {
        throw new Error(`${beta.name} differs between origin and your local tags.`);
      }
      beta.commit = remoteCommit ?? localCommit;
      if (requested && requested !== beta.commit) {
        console.log(`Commits between ${beta.name} and ${requested} (< beta, > selected):`);
        process.stdout.write(git("log", "--left-right", "--oneline", `${beta.commit}...${requested}`));
      }
    }
    commit = stableRef(beta, requested, options["allow-new-commit"]) ?? commit;
  }

  const mismatches = ["package.json", ipadManifest].flatMap((file) => {
    const actual = JSON.parse(git("show", `${commit}:${file}`)).version;
    return actual === version.core ? [] : [`${file}=${actual}`];
  });
  if (mismatches.length) {
    throw new Error(`Tag ${name} needs version ${version.core} at ${commit}; found ${mismatches.join(", ")}.`);
  }
  // The image's What's new window reads CHANGELOG.md, so a stable release must carry its own section.
  if (version.beta === null && !hasChangelogSection(git("show", `${commit}:CHANGELOG.md`), version.core)) {
    throw new Error(`CHANGELOG.md at ${commit} has no ${version.core} section. `
      + `Merge it (pnpm release changelog ${version.core}) and cut a beta from it first.`);
  }

  const main = remote.get("refs/heads/main");
  if (!main) throw new Error("origin has no main branch.");
  try {
    git("merge-base", "--is-ancestor", commit, main);
  } catch (error) {
    if (error.status === 1) throw new Error(`${commit} is not contained in origin/main.`);
    if (error.status) throw new Error("Could not check origin/main. Run git fetch origin --tags and retry.");
    throw error;
  }

  if (version.beta !== null && version.beta > (beta?.beta ?? 0) + 1) {
    console.warn(`Warning: expected beta.${(beta?.beta ?? 0) + 1} after ${beta?.name ?? "the version bump"}.`);
  }
  if (version.beta === null && !beta) console.warn(`No beta exists for ${version.core}; the override will release ${commit}.`);

  let build = null;
  if (options["ipad-build"] !== undefined) {
    let lastIpad;
    try {
      [lastIpad] = ipadReleaseBuilds(tags, remote);
    } catch (error) {
      if (error.status) throw new Error("Could not read all release trailers. Run git fetch origin --tags and retry.");
      throw error;
    }
    build = requireIpadBuild(options["ipad-build"], lastIpad?.build ?? null);
  }

  const title = releaseTitle(version);
  const message = build ? `${title}\n\niPad-Build: ${build}` : title;
  const testFlight = build ? `iPad TestFlight build ${build} carries this release.` : null;
  const release = ["release", "create", name, "--repo", repository, "--verify-tag", "--title", title, ...releaseFlags(version)];
  console.log(`Create annotated tag ${name} at ${commit} with message:\n${message}`);
  if (options.push) console.log(`Push only ${ref} to origin.`);
  if (options["github-release"]) {
    console.log(`gh ${[...release, "--notes-file", notesFile].map((arg) => JSON.stringify(arg)).join(" ")}`);
    if (testFlight) console.log(`Append to GitHub release notes: ${testFlight}`);
  }
  if (options["dry-run"]) return;

  if (options["github-release"]) run("gh", ["--version"]);
  git("tag", "-a", "-m", message, name, commit);
  if (options.push) run("git", ["push", "--no-follow-tags", "origin", `${ref}:${ref}`], { stdio: "inherit" });
  if (!options["github-release"]) return;
  if (!testFlight) {
    run("gh", [...release, "--notes-file", notesFile], { stdio: "inherit" });
    return;
  }
  const temp = mkdtempSync(join(tmpdir(), "nibloft-release-"));
  try {
    const combined = join(temp, "notes.md");
    writeFileSync(combined, `${releaseNotes.trimEnd()}\n\n${testFlight}\n`);
    run("gh", [...release, "--notes-file", combined], { stdio: "inherit" });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function image(options, input) {
  const version = requireVersion(input);
  const ref = `refs/tags/v${input}`;
  if (!localTags().includes(`v${input}`)) throw new Error(`${ref} does not exist locally. Fetch the release tag first.`);
  const commit = resolveCommit(ref);
  const args = [
    "buildx", "build", "--platform", "linux/amd64", "-f", "docker/Dockerfile",
    "--build-arg", `VERSION=${input}`,
    ...imageTags(version).flatMap((label) => ["-t", `ghcr.io/tinkerlyn/nibloft:${label}`]),
    options.push ? "--push" : "--load", ".",
  ];
  console.log(`Export ${ref} (${commit}) with git archive and run from its tree:`);
  console.log(`docker ${args.join(" ")}`);
  if (options["dry-run"]) return;

  const temp = mkdtempSync(join(tmpdir(), "nibloft-image-"));
  try {
    const archive = join(temp, "source.tar");
    const tree = mkdtempSync(join(temp, "tree-"));
    git("archive", "--format=tar", `--output=${archive}`, commit);
    run("tar", ["-xf", archive, "-C", tree]);
    const env = process.env.DOCKER_CONFIG
      ? { ...process.env, DOCKER_CONFIG: resolve(process.env.DOCKER_CONFIG) }
      : process.env;
    run("docker", args, { cwd: tree, env, stdio: "inherit" });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function desktopPlan(version, platforms, out, commit) {
  let stamp = null;
  try {
    stamp = JSON.parse(readFileSync(join(out, desktopStampFile), "utf8"));
  } catch {
    // Missing or unreadable: checkDesktopStamp refuses.
  }
  checkDesktopStamp({ stamp, version, commit, platforms });
  return desktopUploadPlan({
    version, platforms, files: readdirSync(out),
    read: (name) => readFileSync(join(out, name), "utf8"),
    hash: (name) => createHash("sha512").update(readFileSync(join(out, name))).digest("base64"),
  });
}

function desktop(options, input) {
  requireVersion(input);
  const tag = `v${input}`;
  const platform = options.platform ?? "all";
  if (platform !== "all" && !desktopPlatforms.includes(platform)) throw new Error(`--platform must be ${desktopPlatforms.join(", ")} or all.`);
  const platforms = platform === "all" ? desktopPlatforms : [platform];
  const out = join(root, "apps/desktop/release", input);
  const unsigned = desktopMustBeSigned.filter((name) => platforms.includes(name));
  if (options.upload && !options["skip-build"] && !options.signed && unsigned.length) {
    throw new Error(`${unsigned.join(" and ")} installers must be signed (desktopMustBeSigned in scripts/release/lib.mjs): add --signed.`);
  }
  if (!localTags().includes(tag)) throw new Error(`refs/tags/${tag} does not exist locally. Fetch the release tag first.`);
  const commit = resolveCommit(`refs/tags/${tag}`);
  try {
    git("cat-file", "-e", `${commit}:apps/desktop/scripts/build-desktop.mjs`);
  } catch {
    throw new Error(`${tag} was tagged before the Electron desktop app existed: its tree has no apps/desktop/scripts/build-desktop.mjs, `
      + "so it has no desktop installers. They start with the first version tagged after the app was merged.");
  }
  const build = ["apps/desktop/scripts/build-desktop.mjs", "--platform", platform, "--arch", "all", "--version", input, "--out", out,
    "--from-archive", commit, ...(options.signed ? ["--signed"] : [])];
  const install = ["install", "--frozen-lockfile", "--filter", "@nibloft/desktop..."];
  if (!options["skip-build"]) {
    console.log(`Export ${tag} (${commit}) with git archive and run from its tree:`);
    console.log(`pnpm ${install.join(" ")}`);
    console.log(`node ${build.join(" ")}`);
  }
  if (options.upload) {
    console.log(`Check ${relative(root, out)} against ${tag} and attach ${platforms.join(", ")} to its GitHub release, manifests last.`);
  }
  // Updaters read the update manifests of the newest release (a beta app) or of the "latest" one (a stable app): a
  // release without them is an error for every installed app until they are attached.
  if (options["dry-run"]) {
    if (options.upload && options["skip-build"]) {
      if (!existsSync(out)) throw new Error(`${relative(root, out)} does not exist. Build the installers first.`);
      const plan = desktopPlan(input, platforms, out, commit);
      for (const name of [...plan.files, ...plan.manifests]) console.log(`  ${name}`);
    }
    return;
  }

  // Before a build of several minutes: the release must exist, with the tag's channel.
  if (options.upload) {
    let release;
    try {
      release = JSON.parse(run("gh", ["release", "view", tag, "--repo", repository, "--json", "isDraft,isPrerelease"], { stdio: "pipe" }));
    } catch (error) {
      throw new Error(`Could not read the GitHub release of ${tag} (pnpm release tag ${input} --push --github-release creates it). `
        + (error.stderr?.trim() || error.message));
    }
    requireDesktopRelease(input, release);
  }
  if (!options["skip-build"]) {
    // A full build starts from an empty folder, so nothing left from an earlier build can be uploaded with it.
    if (platform === "all") rmSync(out, { recursive: true, force: true });
    const temp = mkdtempSync(join(tmpdir(), "nibloft-desktop-"));
    try {
      const archive = join(temp, "source.tar");
      const tree = mkdtempSync(join(temp, "tree-"));
      git("archive", "--format=tar", `--output=${archive}`, commit);
      run("tar", ["-xf", archive, "-C", tree]);
      run("pnpm", install, { cwd: tree, stdio: "inherit" });
      run(process.execPath, build, { cwd: tree, stdio: "inherit" });
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  if (!options.upload) return;

  if (!existsSync(out)) throw new Error(`${relative(root, out)} does not exist. Build the installers first.`);
  const plan = desktopPlan(input, platforms, out, commit);
  for (const files of [plan.files, plan.manifests]) {
    run("gh", ["release", "upload", tag, "--repo", repository, "--clobber", ...files.map((name) => join(out, name))], { stdio: "inherit" });
  }
  console.log(`Attached ${plan.files.length + plan.manifests.length} files to ${tag}.`);
}

function main([command, ...args]) {
  if (!command || command === "--help" || command === "-h" || args.includes("--help")) {
    process.stdout.write(help);
    return;
  }
  if (!Object.hasOwn(commands, command)) throw new Error(`Unknown command "${command}". See --help.`);
  const spec = commands[command];
  const options = { ...spec.options, ...(command === "status" ? {} : { "dry-run": "boolean" }) };
  const { positionals, values } = parseArgs({
    args, allowPositionals: true, options: Object.fromEntries(Object.entries(options).map(([name, type]) => [name, { type }])),
  });
  if (positionals.length !== spec.args) throw new Error(`Invalid arguments for ${command}. See --help.`);
  spec.run(values, ...positionals);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(`Release: ${error.message}`);
  process.exitCode = 1;
}
