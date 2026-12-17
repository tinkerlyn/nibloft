import assert from "node:assert/strict";
import test from "node:test";
import {
  bumpManifest, changelogBody, collectNotes, compareVersions, hasChangelogSection, imageTags, insertChangelog, ipadBuildDue, ipadBuildTrailer,
  parseCommitLog, parseTag, parseVersion, previousTag, releaseFlags, releaseTitle,
  renderNotes, requireIpadBuild, stableRef, workspaceManifests,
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
  assert.equal(ipadBuildDue(["apps/mobile/src/App.tsx"]), true);
  assert.equal(ipadBuildDue(["apps/web/file.ts", "packages/shared/src/index.ts"]), true);
  assert.equal(ipadBuildDue(["apps/server/file.ts", "docs/mobile/guide.md", "packages.md"]), false);
  assert.equal(ipadBuildDue([]), false);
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
