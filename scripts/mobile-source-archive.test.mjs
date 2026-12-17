import { removeTestTempDirSync } from "./test-temp.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./mobile-source-archive.mjs", import.meta.url));
const version = "2.3.4";
const build = "17";
const archiveName = `nibloft-ipad-v${version}-${build}-source.tar.gz`;
const legal = "apps/mobile/legal";
const licence = "AGPL-3.0-only";
const { NIBLOFT_SOURCE_BASE_URL: _externalBase, EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME: _customScheme, ...testEnv } = process.env;
const publishedUrl = `https://github.com/tinkerlyn/nibloft/releases/download/ipad-v${version}-${build}/${archiveName}`;
const requiredNotices = ["LICENSE.txt", "NOTICE.txt", "THIRD-PARTY-NOTICES.txt", "notices.json"].map((file) => `${legal}/dist/${file}`);
const forbidden = [
  "apps/mobile/.env",
  "apps/mobile/.env.example",
  "apps/mobile/ios/build/Nibloft",
  "apps/mobile/node_modules/other/index.js",
  "apps/mobile/credentials.json",
  "apps/mobile/local/dist.p8",
  "apps/mobile/local/key.p12",
  "apps/mobile/local/dev.mobileprovision",
  "docs/private/example.txt",
];
let temp, repo, commit, out, archive, manifest, entries, extracted;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const command = (program, args, options) => execFileSync(program, args, { encoding: "utf8", ...options }).trim();
const git = (args, options) => command("git", args, { cwd: repo, ...options });
const run = (args, env = testEnv) => spawnSync(process.execPath, [script, ...args], { cwd: repo, env: { ...env, TMPDIR: temp }, encoding: "utf8" });
const verify = (manifestPath, archivePath) => run(["--verify", manifestPath, "--archive", archivePath]);
const generated = (file) => fs.readFileSync(path.join(out, file));
const parseJson = (bytes) => JSON.parse(bytes.toString("utf8"));

function write(root, file, text) {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
  return target;
}

function assertFailed(result, message) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, message);
}

function manifestFile(tempDir, changes) {
  return write(tempDir, "manifest.json", JSON.stringify({ ...manifest, ...changes }));
}

function replaceArchive(tempDir, names, contents = {}) {
  for (const [file, text] of Object.entries(contents)) write(extracted, file, text);
  const target = path.join(tempDir, archiveName);
  command("tar", ["--format=ustar", "-czf", target, "-T", "-"], {
    cwd: extracted,
    input: `${names.join("\n")}\n`,
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  const bytes = fs.readFileSync(target);
  return verify(manifestFile(tempDir, { size: bytes.length, sha256: digest(bytes) }), target);
}

before(() => {
  temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-source-test-")));
  repo = path.join(temp, "repo");
  fs.mkdirSync(repo);
  git(["init", "-q"]);
  const files = {
    ".gitignore": "ignored.txt\n",
    LICENSE: "Fixture licence\n",
    "NOTICE.md": "Fixture notice\n",
    "package.json": JSON.stringify({ name: "nibloft", private: true, packageManager: "pnpm@10.28.0", engines: { node: ">=22.13" } }),
    "pnpm-workspace.yaml": "packages:\n  - apps/*\n  - packages/*\n  - extensions/*\n",
    "tsconfig.base.json": "{}\n",
    ".npmrc": "registry=https://registry.npmjs.org/\n",
    "pnpm-lock.yaml": `lockfileVersion: '9.0'
settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false
importers:
  .: {}
  apps/mobile:
    dependencies:
      '@nibloft/brush':
        specifier: workspace:*
        version: link:../../packages/brush
  packages/brush:
    dependencies:
      '@nibloft/stroke':
        specifier: workspace:*
        version: link:../../extensions/stroke
  packages/unrelated: {}
  extensions/stroke: {}
`,
    "apps/mobile/app.config.ts": 'import manifest from "./package.json";\nexport default {\n  version: manifest.version,\n};\n',
    "apps/mobile/package.json": JSON.stringify({ name: "@nibloft/mobile", version, license: licence, dependencies: { "@nibloft/brush": "workspace:*" } }),
    "apps/mobile/README.md": "Native builds use Xcode 26.5 and CocoaPods.\n",
    "apps/mobile/index.ts": "export const value = 'committed';\n",
    "apps/mobile/modules/example/ios/Example.swift": "// Tracked native source\n",
    "apps/mobile/ios/Podfile.lock": "COCOAPODS: 1.16.2\n",
    [`${legal}/inventory.json`]: JSON.stringify({ schemaVersion: 1, components: [] }),
    [`${legal}/policy.json`]: JSON.stringify({ appLicence: licence, allowed: [licence], refused: [], reviewedExceptions: [] }),
    [`${legal}/dist/THIRD-PARTY-NOTICES.txt`]: "A stale tracked notice must be replaced.\n",
    "packages/brush/package.json": JSON.stringify({
      name: "@nibloft/brush",
      version: "1.0.0",
      license: licence,
      dependencies: { "@nibloft/stroke": "workspace:*" },
    }),
    "packages/brush/index.ts": "export const brush = 1;\n",
    "extensions/stroke/package.json": JSON.stringify({ name: "@nibloft/stroke", version: "1.1.0", license: licence }),
    "extensions/stroke/index.ts": "export const stroke = 1;\n",
    "packages/unrelated/package.json": JSON.stringify({ name: "@nibloft/unrelated", version: "1.0.0", license: licence }),
    "packages/unrelated/index.ts": "export const unrelated = 1;\n",
    "patches/example.patch": "Fixture patch\n",
  };
  for (const file of forbidden) files[file] = "Fixture local content\n";
  for (const file of ["mobile-notices.mjs", "mobile-licence-policy.mjs", "mobile-lockfiles.mjs", "package-notices.mjs"]) {
    const source = new URL(file, import.meta.url);
    if (fs.existsSync(source)) files[`scripts/${file}`] = fs.readFileSync(source);
  }
  for (const [file, text] of Object.entries(files)) write(repo, file, text);
  const tool = write(repo, "scripts/fixture-tool.sh", "#!/bin/sh\nexit 0\n");
  fs.chmodSync(tool, 0o755);
  git(["add", "--all"]);
  const tree = git(["write-tree"]);
  commit = git(["commit-tree", tree, "-m", "Source fixture"], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_AUTHOR_DATE: "2025-11-02T10:00:00+02:00",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_DATE: "2025-11-02T10:00:00+02:00",
    },
  });
  git(["update-ref", "HEAD", commit]);
  write(repo, "apps/mobile/index.ts", "export const value = 'dirty';\n");
  write(repo, "apps/mobile/staged.ts", "export const staged = true;\n");
  git(["add", "apps/mobile/staged.ts"]);
  write(repo, "apps/mobile/untracked.ts", "export const untracked = true;\n");
  write(repo, "apps/mobile/ignored.txt", "ignored\n");
  out = path.join(temp, "first");
  const result = run(["--version", version, "--build-number", build, "--out-dir", out]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  archive = path.join(out, archiveName);
  manifest = parseJson(generated("source-manifest.json"));
  entries = command("tar", ["-tzf", archive]).split("\n");
  extracted = path.join(temp, "extracted");
  fs.mkdirSync(extracted);
  command("tar", ["-xzf", archive, "-C", extracted]);
});

after(() => removeTestTempDirSync(temp));

test("packages the same commit in deterministic bytes with the About inputs", () => {
  const second = path.join(temp, "second");
  const result = run(["--commit", commit, "--version", version, "--build-number", build, "--out-dir", second]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(fs.readFileSync(path.join(second, archiveName)), fs.readFileSync(archive));
  assert.deepEqual(fs.readFileSync(path.join(second, "source-manifest.json")), generated("source-manifest.json"));
  assert.deepEqual(parseJson(generated("app-source.json")), {
    NIBLOFT_APP_SOURCE_ARCHIVE_URL: publishedUrl,
    NIBLOFT_APP_SOURCE_SHA: commit,
    NIBLOFT_IOS_BUILD_NUMBER: build,
    EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME: "false",
  });
  assert.deepEqual(fs.readFileSync(path.join(extracted, "app-source.json")), generated("app-source.json"));
  assert.equal(manifest.createdAt, "2025-11-02T08:00:00.000Z");
  assert.equal(manifest.licence, licence);
  assert.equal(manifest.fileCount, entries.length);
  assert.deepEqual(manifest.tools, { node: ">=22.13", pnpm: "10.28.0", xcode: "26.5", cocoapods: "1.16.2" });
  assert.deepEqual(manifest.buildSettings, { EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME: "false" });
  assert.ok(generated("source-access.txt").includes(publishedUrl));
  assert.ok(generated("source-access.txt").includes(manifest.sha256));
  assert.equal(fs.statSync(path.join(extracted, "scripts/fixture-tool.sh")).mode & 0o777, 0o755);
});

test("uses the locked workspace graph and reads only committed content", () => {
  for (const file of [
    "packages/brush/index.ts",
    "extensions/stroke/index.ts",
    "patches/example.patch",
    ".npmrc",
    "apps/mobile/modules/example/ios/Example.swift",
    `${legal}/Podfile.lock`,
    ...requiredNotices,
  ])
    assert.ok(entries.includes(file), file);
  for (const file of [
    "packages/unrelated/index.ts",
    "apps/mobile/ignored.txt",
    "apps/mobile/untracked.ts",
    "apps/mobile/staged.ts",
    "apps/mobile/ios/Podfile.lock",
    ...forbidden,
  ])
    assert.ok(!entries.includes(file), file);
  assert.equal(fs.readFileSync(path.join(extracted, "apps/mobile/index.ts"), "utf8"), "export const value = 'committed';\n");
  const notices = parseJson(fs.readFileSync(path.join(extracted, `${legal}/dist/notices.json`)));
  assert.deepEqual(
    notices.components.map(({ name }) => name),
    ["@nibloft/brush", "@nibloft/stroke"],
  );
  assert.equal(notices.app.source, publishedUrl);
});

test("rejects a requested version that differs from the commit", () => {
  assertFailed(run(["--version", "9.1.0", "--build-number", build]), /Requested version 9\.1\.0 does not match app version/);
});

test("refuses to package a distribution build with the custom scheme enabled", () => {
  const args = ["--version", version, "--build-number", build, "--out-dir", path.join(temp, "custom-scheme")];
  const setting = "EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME";
  const env = { ...testEnv, NIBLOFT_IOS_FREE_TEAM_BUILD: "true" };
  assertFailed(run(args, { ...env, [setting]: "true" }), /Set EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME=false/);

  const file = write(repo, "apps/mobile/.env.production.local", `${setting}=true\n`);
  try {
    const rejected = run(args, env);
    assert.match(rejected.stderr, /EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME=true/);
    assertFailed(rejected, /Set EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME=false/);
    const accepted = run(args, { ...env, [setting]: "false" });
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
    assert.match(accepted.stderr, /EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME=false/);
  } finally {
    fs.rmSync(file);
  }
});

test("uses the explicit source base ahead of the environment default", () => {
  const custom = path.join(temp, "custom-url");
  const result = run(["--version", version, "--build-number", build, "--base-url", "https://source.example.org/ipad/", "--out-dir", custom], {
    ...testEnv,
    NIBLOFT_SOURCE_BASE_URL: "https://unused.example.org",
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(
    parseJson(fs.readFileSync(path.join(custom, "app-source.json"))).NIBLOFT_APP_SOURCE_ARCHIVE_URL,
    `https://source.example.org/ipad/${archiveName}`,
  );
});

test("verifies a valid local archive and rejects mismatched manifest fields", () => {
  const result = verify(path.join(out, "source-manifest.json"), archive);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const scratch = path.join(temp, "manifest-checks");
  for (const [changes, error] of [
    [{ sha256: "f".repeat(64) }, /SHA-256 mismatch/],
    [{ size: manifest.size + 1 }, /size mismatch/],
    [{ version: "9.1.0" }, /Manifest version .* does not match archive app version/],
    [{ commit: "f".repeat(40) }, /Manifest commit SHA does not match/],
    [{ buildNumber: "99" }, /Manifest build number does not match/],
    [
      { buildSettings: { EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME: "true" } },
      /Manifest and archive must both set EXPO_PUBLIC_NIBLOFT_ALLOW_CUSTOM_SCHEME=false/,
    ],
  ])
    assertFailed(verify(manifestFile(scratch, changes), archive), error);
});

test("still verifies archives with a literal Expo version", () => {
  const scratch = path.join(temp, "legacy-version");
  fs.mkdirSync(scratch);
  const config = "apps/mobile/app.config.ts";
  const original = fs.readFileSync(path.join(extracted, config));
  try {
    const literalConfig = (value) => ({ [config]: `export default {\n  version: "${value}",\n};\n` });
    const result = replaceArchive(scratch, entries, literalConfig(version));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assertFailed(replaceArchive(scratch, entries, literalConfig("9.1.0")), /App version mismatch/);
  } finally {
    write(extracted, config, original);
  }
});

test("rejects archives with required files missing even if their hash and size match", () => {
  const scratch = path.join(temp, "required-checks");
  fs.mkdirSync(scratch);
  for (const file of [
    "LICENSE",
    "NOTICE.md",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "SOURCE.md",
    "app-source.json",
    "apps/mobile/app.config.ts",
    "apps/mobile/package.json",
    "packages/brush/package.json",
    "extensions/stroke/package.json",
    ...requiredNotices,
  ]) {
    const result = replaceArchive(
      scratch,
      entries.filter((entry) => entry !== file),
    );
    assertFailed(result, /Missing required file:/);
    assert.ok(result.stderr.includes(file), result.stderr);
  }
});

test("rejects forbidden archive entries and credential content even if the hash and size match", () => {
  const scratch = path.join(temp, "forbidden-checks");
  fs.mkdirSync(scratch);
  for (const file of forbidden) {
    const result = replaceArchive(scratch, [...entries, file], { [file]: "Fixture local content\n" });
    assertFailed(result, /Forbidden source archive path:/);
    assert.ok(result.stderr.includes(file), result.stderr);
  }
  const key = ["-----BEGIN", "PRIVATE KEY-----\nfixture\n"].join(" ");
  assertFailed(replaceArchive(scratch, entries, { "apps/mobile/index.ts": key }), /Credential material in source archive:/);
  assertFailed(replaceArchive(scratch, entries, { ".npmrc": "//registry.example.org/:_authToken=fixture\n" }), /Credential material in source archive:/);
});

test("downloads anonymously, follows an asset redirect and rejects login or unsuccessful responses", async (t) => {
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(request);
    if (request.url === "/asset") {
      response.writeHead(302, { Location: "/download", "Set-Cookie": "session=fixture" }).end();
    } else if (request.url === "/download") {
      response.writeHead(200, { "Content-Type": "application/gzip" }).end(fs.readFileSync(archive));
    } else if (request.url === "/redirect-to-login") {
      response.writeHead(302, { Location: "/login" }).end();
    } else if (request.url === "/html") {
      response.writeHead(200, { "Content-Type": "text/html" }).end("Sign in");
    } else {
      response.writeHead(403).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const verifyUrl = (route) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script, "--verify", path.join(out, "source-manifest.json"), "--url", `http://127.0.0.1:${port}${route}`], {
        env: { ...process.env, TMPDIR: temp },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (text) => {
        stdout += text;
      });
      child.stderr.on("data", (text) => {
        stderr += text;
      });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
  const result = await verifyUrl("/asset");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assertFailed(await verifyUrl("/redirect-to-login"), /requires login/);
  assertFailed(await verifyUrl("/html"), /HTTP 200 with an HTML page/);
  assertFailed(await verifyUrl("/forbidden"), /HTTP 403/);
  assert.deepEqual(
    requests.map(({ url }) => url),
    ["/asset", "/download", "/redirect-to-login", "/html", "/forbidden"],
  );
  assert.ok(requests.every(({ headers }) => !headers.authorization && !headers.cookie));
});
