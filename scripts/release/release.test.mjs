import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { makeTestTempDir, removeTestTempDirSync } from "../test-temp.mjs";
import {
  bumpManifest, changelogBody, checkDesktopStamp, collectNotes, compareVersions, desktopArtifacts, desktopMustBeSigned, desktopUploadPlan,
  hasChangelogSection, imageTags, insertChangelog, ipadBuildFiles, ipadBuildTrailer, parseCommitLog, parseTag, parseUpdateManifest, parseVersion,
  pickDeveloperId, previousTag, releaseFlags, releaseTitle, renderNotes, requireDesktopRelease, requireIpadBuild, signingIdentityNames,
  stableRef, updateDesktopStamp, workspaceManifests,
} from "./lib.mjs";

test("parses release versions and orders beta numbers numerically", () => {
  assert.deepEqual(parseVersion("0.2.0-beta.10"), {
    version: "0.2.0-beta.10", core: "0.2.0", numbers: [0, 2, 0], beta: 10,
  });
  const ordered = ["0.1.9", "0.2.0-beta.2", "0.2.0-beta.10", "0.2.0", "0.2.1-beta.1", "1.0.0"];
  assert.deepEqual(ordered.slice().reverse().map(parseVersion).sort(compareVersions).map(({ version }) => version), ordered);
  for (const invalid of ["v0.2.0", "0.2", "0.2.0-dev", "0.2.0+build", "00.2.0", "0.2.0-beta.0", "0.2.0-beta.01", "0.2.0\n"]) {
    assert.equal(parseVersion(invalid), null, invalid);
  }
});

test("recognises release tags and selects the highest version in the supplied reachable set", () => {
  for (const invalid of ["0.2.0", "v0.2", "v0.2.0-rc.2", "ipad-v0.1.0-8", "ipad-v0.2.0-beta.1", "nootion-base-1b2888a"]) {
    assert.equal(parseTag(invalid), null, invalid);
  }
  assert.equal(parseTag("v0.2.1").name, "v0.2.1");
  const tags = ["v0.1.0", "v0.2.0-beta.2", "v0.2.0-beta.10", "ipad-v0.2.0-11", "v0.2.0", "v0.3.0-beta.1"];
  assert.equal(previousTag(tags).name, "v0.3.0-beta.1");
  assert.equal(previousTag(tags, { channel: "stable" }).name, "v0.2.0");
  assert.equal(previousTag(tags, { channel: "beta", core: "0.2.0" }).name, "v0.2.0-beta.10");
  assert.equal(previousTag(["ipad-v0.1.0-8"]), null);
});

test("stable reuses the latest beta commit by default", () => {
  const beta = { name: "v0.2.0-beta.3", commit: "a" };
  assert.equal(stableRef(beta), "a");
  assert.equal(stableRef(beta, "a"), "a");
  assert.throws(() => stableRef(beta, "b"), /Stable must reuse v0.2.0-beta.3/);
  assert.equal(stableRef(beta, "b", true), "b");
  assert.throws(() => stableRef(null), /No beta exists/);
  assert.equal(stableRef(null, "b", true), "b");
});

test("GitHub release flags, titles and image tags follow the channel", () => {
  const beta = parseVersion("0.2.0-beta.10");
  const stable = parseVersion("0.2.0");
  assert.deepEqual(releaseFlags(beta), ["--prerelease", "--latest=false"]);
  assert.deepEqual(releaseFlags(stable), ["--latest"]);
  assert.equal(releaseTitle(beta), "Nibloft 0.2.0 beta 10");
  assert.equal(releaseTitle(stable), "Nibloft 0.2.0");
  assert.deepEqual(imageTags(beta), ["0.2.0-beta.10", "beta"]);
  assert.deepEqual(imageTags(stable), ["0.2.0", "0.2", "latest"]);
});

test("uses iPad build trailers and requires increasing build numbers", () => {
  assert.equal(ipadBuildTrailer("Nibloft 0.2.0 beta 1\n\niPad-Build: 9\n"), 9);
  assert.equal(ipadBuildTrailer("Title\r\n\r\niPad-Build: 10\r\nOther: text\r\n"), 10);
  assert.equal(ipadBuildTrailer("Title\n\niPad-Build: 9\n-----BEGIN SSH SIGNATURE-----\n…"), 9);
  assert.equal(ipadBuildTrailer("iPad-Build: 8\n\nSome extra annotations.\n"), null);
  assert.equal(ipadBuildTrailer("Title\n\niPad-Build: 0\n"), null);
  assert.equal(requireIpadBuild("9", null), 9);
  assert.equal(requireIpadBuild("10", 9), 10);
  for (const value of ["0", "-1", "01", "NaN", "1e2", "1.2", "9\n", "9007199254740992"]) {
    assert.throws(() => requireIpadBuild(value, null), /positive integer/);
  }
  for (const value of ["8", "9"]) assert.throws(() => requireIpadBuild(value, 9), /higher/);
});

const unread = (path) => assert.fail(`${path} was read`);
const notDue = (...paths) => assert.deepEqual(ipadBuildFiles(paths, unread), [], paths.join(", "));
const due = (...paths) => assert.deepEqual(ipadBuildFiles(paths, unread), paths);

test("an iPad build is due for changes to the app and the shared packages", () => {
  due("apps/mobile/src/App.tsx", "apps/mobile/app.config.ts", "apps/mobile/modules/shell/ios/Shell.swift",
    "apps/mobile/legal/inventory.json", "apps/mobile/assets/instance-logo.png", "packages/shared/src/index.ts",
    // Names that only look like documents or tests.
    "apps/mobile/src/docs/Editor.tsx", "apps/mobile/src/testing/latest.ts", "apps/mobile/src/reuse/database-evaluation-fixtures.ts");
  notDue("apps/server/file.ts", "apps/web/src/App.tsx", "docs/mobile/guide.md", "packages.md", "package.json");
  assert.deepEqual(ipadBuildFiles(["apps/web/file.ts", "packages/shared/src/index.ts"], unread), ["packages/shared/src/index.ts"]);
  notDue();
});

test("documents don't make an iPad build due", () => {
  notDue("apps/mobile/README.md", "apps/mobile/src/sync/README.MD", "apps/mobile/docs/design/shell.png",
    "packages/surface/README.md", "packages/surface/docs/format.json");
});

test("tests and test fixtures don't make an iPad build due, except the ones the app imports", () => {
  notDue("apps/mobile/test/about.test.ts", "apps/mobile/test/fixtures/reply.json", "packages/shared/test/fixtures/a.json",
    "packages/mobile-push-contract/test/protocol.test.ts", "apps/mobile/src/tabs/model.test.ts", "apps/mobile/src/tabs/TabBar.test.tsx",
    "apps/mobile/src/account/deletion/test/server-fixture.mjs", "packages/surface/src/__tests__/a.ts", "apps/mobile/src/a.spec.js");
  due("apps/mobile/test/fixtures/page-types/surfaces.json", "packages/shared/test/formula-date-check.ts");
});

test("every test file that app code imports makes an iPad build due", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const sources = ["apps/mobile/src", "apps/mobile/modules", ...readdirSync(join(root, "packages")).map((name) => `packages/${name}/src`)]
    .filter((folder) => existsSync(join(root, folder)))
    .flatMap((folder) => readdirSync(join(root, folder), { recursive: true }).map((file) => `${folder}/${file.replaceAll("\\", "/")}`))
    .concat("apps/mobile/index.ts")
    .filter((file) => /\.[cm]?[jt]sx?$/.test(file) && !/\.(?:test|spec)\.|\/(?:test|node_modules)\//.test(file));
  const imported = sources.flatMap((file) =>
    [...readFileSync(join(root, file), "utf8").matchAll(/(?:from|import\(|require\()\s*["'](\.[^"']*\/(?:test|tests|__tests__)\/[^"']*)["']/g)]
      .map(([, specifier]) => posix.join(posix.dirname(file), specifier))
      .map((path) => ["", ".ts", ".tsx", ".js"].map((ending) => path + ending).find((candidate) => existsSync(join(root, candidate))) ?? path));
  assert.ok(imported.length > 0);
  due(...new Set(imported));
});

test("a package.json makes an iPad build due only when more than its version changed", () => {
  const before = '{\n  "name": "a",\n  "version": "0.3.0",\n  "dependencies": { "b": "1.0.0" }\n}\n';
  const after = before.replace("0.3.0", "0.3.1");
  const files = (from, to) => ipadBuildFiles(["apps/mobile/package.json", "packages/shared/package.json"], () => [from, to]).length;
  assert.equal(files(before, after), 0);
  assert.equal(files(before, after.replace("1.0.0", "1.0.1")), 2);
  assert.equal(files(before, before.replace('"b": "1.0.0"', '"b": "1.0.0", "version": "2"')), 2);
  assert.equal(files(null, after), 2);
  assert.equal(files(before, null), 2);
  assert.equal(files(before, "{"), 2);
});

test("status names the files that make an iPad build due", () => {
  const dir = makeTestTempDir("nibloft-release-status-");
  try {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    const git = (...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], { cwd: dir, env });
    const write = (file, contents) => {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), contents);
    };
    const commit = (files) => {
      for (const [file, contents] of Object.entries(files)) write(file, contents);
      git("add", "-A");
      git("commit", "-qm", "Change");
    };
    const manifest = (version, extra = "") => `{ "version": "${version}"${extra} }\n`;
    const status = () => execFileSync(process.execPath, ["scripts/release.mjs", "status"], { cwd: dir, env, encoding: "utf8" });
    for (const file of ["release.mjs", "release/lib.mjs"]) {
      mkdirSync(dirname(join(dir, "scripts", file)), { recursive: true });
      cpSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), join(dir, "scripts", file));
    }
    git("init", "-q", "-b", "main");
    commit({ "package.json": manifest("0.3.0"), "apps/mobile/package.json": manifest("0.3.0"), "apps/mobile/src/a.ts": "a\n",
      "packages/shared/package.json": manifest("0.3.0") });
    assert.match(status(), /^iPad build due: yes, none is recorded yet$/m);
    git("tag", "-a", "-m", "Nibloft 0.3.0\n\niPad-Build: 17", "v0.3.0");

    commit({
      "package.json": manifest("0.3.1"), "apps/mobile/package.json": manifest("0.3.1"), "packages/shared/package.json": manifest("0.3.1"),
      "apps/mobile/docs/testflight.md": "Notes\n", "apps/mobile/test/a.test.ts": "test\n",
    });
    assert.match(status(), /^iPad build due: no\nLast iPad build: 17 \(v0\.3\.0\)$/m);

    const added = Object.fromEntries(Array.from({ length: 11 }, (_, index) => [`apps/mobile/src/new-${index + 10}.ts`, "new\n"]));
    commit({ "apps/mobile/package.json": manifest("0.3.1", ', "main": "index.ts"'), ...added });
    const output = status();
    assert.match(output, /^iPad build due: yes, 12 files that can change the app differ from v0\.3\.0\n {2}apps\/mobile\/package\.json\n {2}apps\/mobile\/src\/new-10\.ts$/m);
    assert.match(output, /^ {2}apps\/mobile\/src\/new-18\.ts\n {2}and 2 more$/m);
  } finally {
    removeTestTempDirSync(dir);
  }
});

test("bump edits the top-level version in workspace manifests and preserves formatting", () => {
  const fixtures = new Map([
    ["package.json", '{\r\n\t"example": "escaped \\"version\\": \\"0.1.0\\"",\r\n\t"version" : "0.1.0"\r\n}\r\n'],
    ["apps/mobile/package.json", '{"nested":{"version":"0.1.0"},"version":"0.1.0"}'],
    ["packages/shared/package.json", '{"version": "0.1.0", "dependencies":{"example":"0.1.0"}}\n'],
    ["apps/web/test/fixtures/mobile-notices/apps/ipad/package.json", '{"version":"0.1.0"}'],
  ]);
  const files = workspaceManifests([...fixtures.keys()]);
  assert.deepEqual(files, ["package.json", "apps/mobile/package.json", "packages/shared/package.json"]);
  for (const file of files) fixtures.set(file, bumpManifest(fixtures.get(file), "0.2.0", file));
  assert.deepEqual([...fixtures.values()], [
    '{\r\n\t"example": "escaped \\"version\\": \\"0.1.0\\"",\r\n\t"version" : "0.2.0"\r\n}\r\n',
    '{"nested":{"version":"0.1.0"},"version":"0.2.0"}',
    '{"version": "0.2.0", "dependencies":{"example":"0.1.0"}}\n',
    '{"version":"0.1.0"}',
  ]);
  assert.throws(() => bumpManifest(fixtures.get("package.json"), "0.1.0", "package.json"), /cannot go backwards/);
  assert.equal(bumpManifest(fixtures.get("package.json"), "0.2.0", "package.json"), fixtures.get("package.json"));
});

test("changelog keeps the highlights, a level down, and links the full list", () => {
  const link = "[All changes in 0.2.0](https://github.com/tinkerlyn/nibloft/releases/tag/v0.2.0)";
  const notes = "## Highlights\n\n- **Shortcuts** now sync.\n\n## Changes\n\n### iPad\n\n- Add shortcuts (#42)\n";
  assert.equal(changelogBody(notes, "0.2.0"), `- **Shortcuts** now sync.\n\n${link}`);
  assert.equal(changelogBody("## Changes\r\n\r\n### iPad\r\n\r\n- Add shortcuts\r\n", "0.2.0"),
    `### Changes\n\n#### iPad\n\n- Add shortcuts\n\n${link}`);
  assert.equal(changelogBody("## Highlights\n\n- **Only** highlights.", "0.2.0"), `- **Only** highlights.\n\n${link}`);
});

test("changelog insertion preserves Unreleased and release headings, and replaces on request", () => {
  const link = (version) => `[All changes in ${version}](https://github.com/tinkerlyn/nibloft/releases/tag/v${version})`;
  const changelog = "# Changelog\n\n## [Unreleased]\n\n- In progress.\n\n## [0.1.0] - 2026-12-03\n\n- First.\n";
  const options = { version: "0.2.0", date: "2026-12-17", notes: "## Highlights\n\n- **Notes** are here.\n\n## Changes\n" };
  const expected = "# Changelog\n\n## [Unreleased]\n\n- In progress.\n\n"
    + `## [0.2.0] - 2026-12-17\n\n- **Notes** are here.\n\n${link("0.2.0")}\n\n## [0.1.0] - 2026-12-03\n\n- First.\n`;
  assert.equal(insertChangelog(changelog, options), expected);
  assert.equal(insertChangelog(changelog, { ...options, clear: true }), expected.replace("- In progress.\n\n", ""));
  assert.throws(() => insertChangelog(expected, options), /already contains 0.2.0. Pass --replace/);
  assert.throws(() => insertChangelog("# Changelog\n", options), /missing its/);
  assert.equal(hasChangelogSection(expected, "0.2.0"), true);
  assert.equal(hasChangelogSection(expected.replace("[0.2.0] -", "[0.2.0-beta.1] -"), "0.2.0"), false);

  const replaced = insertChangelog(expected, {
    ...options, date: "2026-12-20", notes: "## Highlights\n\n- **Fixed** before release.", replace: true,
  });
  assert.equal(replaced, expected.replace("2026-12-17\n\n- **Notes** are here.", "2026-12-20\n\n- **Fixed** before release."));
  assert.equal(insertChangelog(replaced, { ...options, notes: "- Last.", replace: true, clear: true }),
    `# Changelog\n\n## [Unreleased]\n\n## [0.2.0] - 2026-12-17\n\n- Last.\n\n${link("0.2.0")}\n\n## [0.1.0] - 2026-12-03\n\n- First.\n`);
  const last = "# Changelog\n\n## [Unreleased]\n\n## [0.2.0] - 2026-12-17\n\n- Old.\n";
  assert.equal(insertChangelog(last, { ...options, notes: "- New.", replace: true }),
    `# Changelog\n\n## [Unreleased]\n\n## [0.2.0] - 2026-12-17\n\n- New.\n\n${link("0.2.0")}\n`);

  const links = "\n[Unreleased]: https://github.com/tinkerlyn/nibloft/compare/v0.1.0...main\n"
    + "[0.1.0]: https://github.com/tinkerlyn/nibloft/releases/tag/v0.1.0\n";
  const updatedLinks = links.replace("v0.1.0...main\n", "v0.2.0...main\n"
    + "[0.2.0]: https://github.com/tinkerlyn/nibloft/compare/v0.1.0...v0.2.0\n");
  assert.equal(insertChangelog(changelog + links, options), expected + updatedLinks);
  assert.equal(insertChangelog(changelog.replaceAll("\n", "\r\n"), options), expected.replaceAll("\n", "\r\n"));
});

test("notes group Git paths and format subjects with fetched PR metadata", () => {
  const records = [
    ["aaa", "Add Pencil shortcuts (#42)", "apps/mobile/src/Shortcuts.tsx", "docs/guide.txt"],
    ["bbb", "Sync sidebar preferences (#43)", "apps/mobile/src/Account.tsx", "apps/server/src/users.ts"],
    ["ccc", "Add shared preferences", "packages/shared/src/preferences.ts"],
    ["ddd", "", "apps/desktop/src/main.ts"],
    ["eee", "Explain shortcuts", "README.md"],
    ["fff", "Empty commit"],
  ];
  const output = records.map(([hash, subject, ...files]) =>
    `\0${hash}\0${subject}\0${files.length ? `\n${files.join("\0")}\0` : ""}`).join("");
  assert.deepEqual(parseCommitLog(output).map(({ group }) => group), ["ipad", "both", "web", "web", "other", "other"]);
  const checked = [];
  const commits = collectNotes(output, (number) => {
    checked.push(number);
    return JSON.stringify({ title: `PR ${number}`, body: "é".repeat(1600) });
  });
  assert.deepEqual(checked, [42, 43]);
  assert.equal(commits[0].pr.title, "PR 42");
  assert.equal(commits[0].pr.body.length, 1500);
  assert.equal(collectNotes(output)[0].pr.title, undefined);
  const pr = (number) => `([#${number}](https://github.com/tinkerlyn/nibloft/pull/${number}))`;
  assert.equal(renderNotes(commits.filter(({ hash }) => hash !== "ddd"), "- **Shortcuts** now sync."), `## Highlights

- **Shortcuts** now sync.

## Changes

### Web and server

- Sync sidebar preferences ${pr(43)}
- Add shared preferences

### iPad

- Add Pencil shortcuts ${pr(42)}
- Sync sidebar preferences ${pr(43)}
`);
  assert.equal(renderNotes(commits.filter(({ hash }) => hash === "ccc")), "## Changes\n\n### Web and server\n\n- Add shared preferences\n");
  assert.equal(renderNotes([]), "\n");
});

// A folder as electron-builder leaves it: every file's content is its name, manifests list sha512 = "sha:" + name.
function desktopFolder(version, platforms, edit = (files) => files) {
  const files = new Map();
  for (const platform of platforms) {
    const { manifests, blockmaps } = desktopArtifacts(version, platform);
    for (const [manifest, urls] of Object.entries(manifests)) {
      for (const url of urls) files.set(url, url);
      files.set(manifest, [`version: ${version}`, "files:", ...urls.flatMap((url) => [`  - url: ${url}`, `    sha512: sha:${url}`, "    size: 1"]),
        `path: ${urls[0]}`, `sha512: sha:${urls[0]}`, "releaseDate: '2026-12-17T20:51:35.605Z'", ""].join("\n"));
    }
    for (const blockmap of blockmaps) files.set(blockmap, blockmap);
    files.set("builder-debug.yml", "x");
  }
  edit(files);
  return { version, platforms, files: [...files.keys()], read: (name) => files.get(name), hash: (name) => `sha:${files.get(name)}` };
}

test("parses electron-builder update manifests", () => {
  assert.deepEqual(parseUpdateManifest(`version: 0.2.1-beta.1
files:
  - url: Nibloft-0.2.1-beta.1-arm64.zip
    sha512: 9p/UHk==
    size: 114078663
  - url: 'Nibloft-x86_64.AppImage'
    sha512: 1/jon6==
    blockMapSize: 120753
path: Nibloft-0.2.1-beta.1-arm64.zip
sha512: 9p/UHk==
releaseDate: '2026-12-17T20:51:35.605Z'
`), {
    version: "0.2.1-beta.1",
    files: [
      { url: "Nibloft-0.2.1-beta.1-arm64.zip", sha512: "9p/UHk==", size: "114078663" },
      { url: "Nibloft-x86_64.AppImage", sha512: "1/jon6==", blockMapSize: "120753" },
    ],
  });
  assert.throws(() => parseUpdateManifest("owner: tinkerlyn\nrepo: nibloft\n"), /Not an update manifest/);
});

test("plans a desktop upload: installers and blockmaps first, manifests last", () => {
  const plan = desktopUploadPlan(desktopFolder("0.2.1-beta.1", ["mac", "win", "linux"]));
  assert.deepEqual(plan.manifests, ["latest-mac.yml", "latest.yml", "latest-linux.yml", "latest-linux-arm64.yml"]);
  assert.equal(plan.files.length, 16);
  assert.ok(plan.files.includes("Nibloft-0.2.1-beta.1-arm64.exe.blockmap") && plan.files.includes("Nibloft-arm64.AppImage"));
  // A runner that built one system uploads that system's files only, even with another's in the folder.
  assert.deepEqual(desktopUploadPlan({ ...desktopFolder("0.2.1", ["mac", "win"]), platforms: ["win"] }).manifests, ["latest.yml"]);
});

test("refuses desktop files that don't match the tag", () => {
  const refuses = (edit, pattern, platforms = ["mac", "win", "linux"]) =>
    assert.throws(() => desktopUploadPlan(desktopFolder("0.2.1", platforms, edit)), pattern);
  refuses((files) => files.delete("Nibloft-0.2.1-x64.zip"), /Nibloft-0\.2\.1-x64\.zip is missing/);
  refuses((files) => files.set("latest.yml", files.get("latest.yml").replace("version: 0.2.1", "version: 0.2.0")), /latest\.yml is for 0\.2\.0, not 0\.2\.1/);
  refuses((files) => files.set("Nibloft-arm64.AppImage", "rebuilt"), /Nibloft-arm64\.AppImage differs from what latest-linux-arm64\.yml says/);
  refuses((files) => files.set("Nibloft-0.2.0-arm64.dmg", "old"), /Nibloft-0\.2\.0-arm64\.dmg doesn't belong to 0\.2\.1/);
  refuses((files) => files.set("beta-mac.yml", "version: 0.2.1"), /beta-mac\.yml doesn't belong/);
  refuses((files) => files.set("latest-mac.yml", files.get("latest-mac.yml").replace(/ {2}- url: Nibloft-0\.2\.1-x64[^]*?size: 1\n/g, "")),
    /latest-mac\.yml lists Nibloft-0\.2\.1-arm64\.zip, Nibloft-0\.2\.1-arm64\.dmg; expected/, ["mac"]);
  // The beta's files are not the stable version's.
  assert.throws(() => desktopUploadPlan({ ...desktopFolder("0.2.1-beta.1", ["win"]), version: "0.2.1" }), /Nibloft-0\.2\.1-x64\.exe is missing/);
});

test("desktop installers go to a release of the tag's channel", () => {
  requireDesktopRelease("0.2.1", { isDraft: false, isPrerelease: false });
  requireDesktopRelease("0.2.1-beta.1", { isDraft: false, isPrerelease: true });
  assert.throws(() => requireDesktopRelease("0.2.1-beta.1", { isDraft: false, isPrerelease: false }), /beta's must be one/);
  assert.throws(() => requireDesktopRelease("0.2.1", { isDraft: false, isPrerelease: true }), /stable version's must not be one/);
  assert.throws(() => requireDesktopRelease("0.2.1", { isDraft: true, isPrerelease: false }), /still a draft/);
});

const tagCommit = "a".repeat(40);
const built = (fields = {}) => ({ commit: tagCommit, clean: true, signed: false, archs: ["arm64", "x64"], ...fields });

test("records each system's build in the stamp, forgetting one while it rebuilds", () => {
  let stamp = updateDesktopStamp(null, "0.2.1", "mac", built());
  stamp = updateDesktopStamp(stamp, "0.2.1", "win", built({ signed: true }));
  assert.deepEqual(Object.keys(stamp.systems), ["mac", "win"]);
  // A new build of mac starts: until it ends, nothing vouches for mac's files.
  stamp = updateDesktopStamp(stamp, "0.2.1", "mac", null);
  assert.deepEqual(stamp, { version: "0.2.1", systems: { win: built({ signed: true }) } });
  // Another version's entries never carry over.
  assert.deepEqual(updateDesktopStamp(stamp, "0.2.2", "linux", built()).systems, { linux: built() });
});

test("uploads only installers built from the tag's commit, clean, and signed where they must be", () => {
  const stamp = { version: "0.2.1", systems: { mac: built(), win: built(), linux: built() } };
  const check = (fields) => checkDesktopStamp({ stamp, version: "0.2.1", commit: tagCommit, platforms: ["mac", "win", "linux"], ...fields });
  check({});
  assert.deepEqual(desktopMustBeSigned, []);
  assert.throws(() => check({ stamp: null }), /build-stamp\.json is missing/);
  assert.throws(() => check({ version: "0.2.2" }), /built as 0\.2\.1, not 0\.2\.2/);
  assert.throws(() => check({ commit: "b".repeat(40) }), /mac: built from aaaaaaaaaaaa, not v0\.2\.1 \(bbbbbbbbbbbb\)/);
  assert.throws(() => check({ stamp: { ...stamp, systems: { ...stamp.systems, win: built({ clean: false }) } } }), /win: built from a working tree with uncommitted changes/);
  assert.throws(() => check({ stamp: { ...stamp, systems: { ...stamp.systems, linux: built({ commit: null }) } } }), /linux: built from an unknown commit/);
  assert.throws(() => check({ stamp: { version: "0.2.1", systems: { mac: built() } } }), /win: no finished build recorded/);
  // Only the systems uploaded count.
  checkDesktopStamp({ stamp: { version: "0.2.1", systems: { win: built() } }, version: "0.2.1", commit: tagCommit, platforms: ["win"] });
  // Once macOS signing is on, an unsigned macOS build is refused.
  assert.throws(() => check({ mustBeSigned: ["mac"] }), /mac: unsigned, but mac installers must be signed/);
  check({ mustBeSigned: ["mac"], stamp: { ...stamp, systems: { ...stamp.systems, mac: built({ signed: true }) } } });
});

test("signs macOS releases with a Developer ID Application identity only", () => {
  const keychain = `  1) 1111111111111111111111111111111111111111 "Apple Development: dev@example.org (AAAAAAAAAA)"
  2) 2222222222222222222222222222222222222222 "Developer ID Application: Example, Inc. (BBBBBBBBBB)"
     2 valid identities found
`;
  const names = signingIdentityNames(keychain);
  assert.deepEqual(names, ["Apple Development: dev@example.org (AAAAAAAAAA)", "Developer ID Application: Example, Inc. (BBBBBBBBBB)"]);
  assert.equal(pickDeveloperId(names), "Example, Inc. (BBBBBBBBBB)");
  assert.equal(pickDeveloperId(names, "BBBBBBBBBB"), "Example, Inc. (BBBBBBBBBB)");
  assert.equal(pickDeveloperId(names, "Developer ID Application: Example, Inc. (BBBBBBBBBB)"), "Example, Inc. (BBBBBBBBBB)");
  assert.throws(() => pickDeveloperId(names, "AAAAAAAAAA"), /no "Developer ID Application" identity matching "AAAAAAAAAA"/);
  assert.throws(() => pickDeveloperId([names[0]]), /never an Apple Development or other one/);
  assert.throws(() => pickDeveloperId([]), /found: none/);

  // A .p12 file, as LibreSSL and OpenSSL 3 print it.
  const libre = `Bag Attributes
    friendlyName: Developer ID Application: Example, Inc. (BBBBBBBBBB)
    localKeyID: 01 02
subject=/UID=BBBBBBBBBB/CN=Developer ID Application: Example, Inc. (BBBBBBBBBB)/OU=BBBBBBBBBB/O=Example, Inc./C=US
issuer=/CN=Developer ID Certification Authority/OU=Apple Certification Authority/O=Apple Inc./C=US
-----BEGIN CERTIFICATE-----
`;
  assert.equal(pickDeveloperId(signingIdentityNames(libre)), "Example, Inc. (BBBBBBBBBB)");
  const openssl3 = "subject=UID=AAAAAAAAAA, CN=Apple Development: dev@example.org (AAAAAAAAAA), OU=AAAAAAAAAA, O=Someone, C=US\n";
  assert.deepEqual(signingIdentityNames(openssl3), ["Apple Development: dev@example.org (AAAAAAAAAA)"]);
  assert.throws(() => pickDeveloperId(signingIdentityNames(openssl3)), /no "Developer ID Application" identity/);
});
