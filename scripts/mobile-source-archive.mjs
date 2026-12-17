import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { checkReleaseProjectAuth, customSchemeSetting } from "../apps/mobile/scripts/release-auth.cjs";

const app = "apps/mobile";
const legal = `${app}/legal`;
const noticeFiles = ["LICENSE.txt", "NOTICE.txt", "THIRD-PARTY-NOTICES.txt", "notices.json"].map((file) => `${legal}/dist/${file}`);
const podLocks = [`${legal}/Podfile.lock`, `${legal}/pods.lock.yml`];
const nativePodLock = `${app}/ios/Podfile.lock`;
const sourceInfo = "app-source.json";
const licence = "AGPL-3.0-only";
const repository = "https://github.com/tinkerlyn/nibloft";
const archiveLimit = 256 * 1024 * 1024;
const blockSize = 512;
const commitPattern = /^[a-f0-9]{40}$/;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const buildPattern = /^[1-9]\d*(?:\.\d+){0,2}$/;
const requiredInputs = [
  "LICENSE",
  "NOTICE.md",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.base.json",
  `${app}/app.config.ts`,
  `${app}/package.json`,
  `${legal}/inventory.json`,
  `${legal}/policy.json`,
  "scripts/mobile-notices.mjs",
];
const requiredFiles = [...requiredInputs, "SOURCE.md", sourceInfo, ...noticeFiles];
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const git = (args, options) => execFileSync("git", ["--no-replace-objects", ...args], { maxBuffer: archiveLimit, ...options });
const fromRoot = (file) =>
  file.startsWith(`${app}/`) ||
  /^(scripts|patches)\//.test(file) ||
  /^(?:LICENSE|NOTICE\.md|package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|\.pnpmfile\.cjs|\.node-version|\.nvmrc|Gemfile(?:\.lock)?|tsconfig(?:\.[\w-]+)?\.json)$/.test(
    file,
  );

function checkRelease(version, build) {
  if (!versionPattern.test(version ?? "")) throw new Error("App version must have the form major.minor.patch");
  if (!buildPattern.test(build ?? "")) throw new Error("Build number must start with a positive integer and have up to three numeric parts");
}

function forbidden(file) {
  return (
    /^docs(?:\/|$)/i.test(file) ||
    /^(?:apps\/mobile\/)?(?:ios|android)(?:\/|$)/i.test(file) ||
    /(?:^|\/)(?:\.env[^/]*|node_modules|\.git|\.expo|\.ios-build|\.xcode\.env\.local|\.eas|\.netrc|\.ssh|\.aws|\.gnupg|Pods|DerivedData|Provisioning Profiles|credentials|secrets|id_(?:rsa|ed25519|ecdsa|dsa))(?:\/|$)/i.test(
      file,
    ) ||
    /(?:^|\/)(?:credentials|secrets?|service[-_]?account|google-services|GoogleService-Info)\.(?:json|plist|ya?ml|toml|txt)$|\.(?:p8|p12|pfx|mobileprovision|provisionprofile|keychain(?:-db)?|pem|key)$/i.test(
      file,
    )
  );
}

function checkPath(file) {
  const parts = file.split("/");
  if (/[\\:\u0000-\u001f\u007f]/u.test(file) || parts.some((part) => !part || part === "." || part === ".." || /[ .]$/.test(part))) {
    throw new Error(`Unsafe source archive path: ${JSON.stringify(file)}`);
  }
  if (forbidden(file)) throw new Error(`Forbidden source archive path: ${file}`);
}

function checkContents(file, bytes) {
  if (
    /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/.test(bytes.toString("latin1")) ||
    (path.posix.basename(file) === ".npmrc" &&
      /^\s*[^;#\n]*(?:_auth(?:Token)?|_password|token|password)\s*=\s*(?!\$\{[\w]+\}\s*$)\S/im.test(bytes.toString("utf8")))
  ) {
    throw new Error(`Credential material in source archive: ${file}`);
  }
}

function checkNoticeInputs(files) {
  const { components } = readJson(files, `${legal}/inventory.json`);
  for (const { noticeFiles } of components ?? []) {
    for (const notice of noticeFiles ?? []) {
      if (typeof notice !== "string" || path.posix.isAbsolute(notice)) throw new Error("Notice files must use relative source paths");
      const file = path.posix.join(legal, notice.trim());
      checkPath(file);
      requireFile(files, file);
    }
  }
}

function gitFiles(commit) {
  const tree = new TextDecoder("utf-8", { fatal: true }).decode(git(["ls-tree", "-r", "-z", commit]));
  return new Map(
    tree
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const tab = entry.indexOf("\t");
        const [mode, , blob] = entry.slice(0, tab).split(" ");
        return [entry.slice(tab + 1), { mode, blob }];
      }),
  );
}

function readBlobs(entries) {
  const response = git(["cat-file", "--batch"], {
    input: entries.map(([, { blob }]) => `${blob}\n`).join(""),
  });
  let offset = 0;
  return new Map(
    entries.map(([file, { mode, blob }]) => {
      const end = response.indexOf(10, offset);
      const [object, kind, size] = response.toString("ascii", offset, end).split(" ");
      const start = end + 1;
      offset = start + Number(size) + 1;
      if (object !== blob || kind !== "blob" || !["100644", "100755"].includes(mode) || response[offset - 1] !== 10) {
        throw new Error(`Expected a regular tracked file: ${file}`);
      }
      return [file, { bytes: response.subarray(start, offset - 1), mode: Number.parseInt(mode, 8) & 0o777 }];
    }),
  );
}

function requireFile(files, name) {
  const file = files.get(name);
  if (!file) throw new Error(`Missing required file: ${name}`);
  return file.bytes;
}

function readJson(files, name) {
  const bytes = requireFile(files, name);
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(`${name}: ${error.message}`);
  }
}

function readLock(files) {
  return JSON.parse(
    execFileSync("ruby", ["-rjson", "-ryaml", "-e", "print JSON.generate(YAML.safe_load(STDIN.read))"], {
      input: requireFile(files, "pnpm-lock.yaml"),
      encoding: "utf8",
      maxBuffer: archiveLimit,
    }),
  );
}

function workspacePaths(lock) {
  const visited = new Set([".", app]);
  for (const workspace of visited) {
    const importer = lock.importers?.[workspace];
    if (!importer) throw new Error(`Missing lockfile workspace importer: ${workspace}`);
    for (const group of [importer.dependencies, importer.optionalDependencies, importer.devDependencies]) {
      for (const [name, { specifier, version }] of Object.entries(group ?? {})) {
        const linked = version?.startsWith("link:");
        if (!linked && !specifier?.startsWith("workspace:")) continue;
        if (!linked && !version?.startsWith("file:")) throw new Error(`Missing local lockfile resolution for ${workspace}: ${name}`);
        const target = linked ? path.posix.join(workspace, version.slice(5)) : version.slice(5).split("(")[0];
        if (target !== ".") checkPath(target);
        if (!Object.hasOwn(lock.importers, target)) throw new Error(`Missing lockfile workspace importer for ${name}: ${target}`);
        visited.add(target);
      }
    }
  }
  return [...visited].filter((dir) => dir !== "." && dir !== app).sort();
}

function appVersion(files) {
  const { version, license } = readJson(files, `${app}/package.json`);
  const config = requireFile(files, `${app}/app.config.ts`).toString("utf8");
  // Inspect the archived source without executing it. Older archives declared a literal.
  const readsManifest = /^import manifest from ["']\.\/package\.json["'];?\s*$/m.test(config)
    && /^\s*version:\s*manifest\.version\s*,/m.test(config);
  const configVersion = readsManifest ? version : /^\s*version:\s*["']([^"']+)["']/m.exec(config)?.[1];
  if (version !== configVersion) throw new Error(`App version mismatch between package.json (${version}) and app.config.ts (${configVersion})`);
  if (license !== licence) throw new Error(`App package must declare ${licence}`);
  return version;
}

function selectSources(commit) {
  const tree = gitFiles(commit);
  const lockEntry = tree.get("pnpm-lock.yaml");
  if (!lockEntry) throw new Error("Missing required file: pnpm-lock.yaml");
  const lock = readLock(readBlobs([["pnpm-lock.yaml", lockEntry]]));
  const workspaces = workspacePaths(lock);
  const patches = Object.values(lock.patchedDependencies ?? {}).map(({ path: file }) => file);
  const selected = [];
  for (const [file, entry] of tree) {
    const archived = file === nativePodLock && !tree.has(podLocks[0]) ? podLocks[0] : file;
    if (!fromRoot(archived) && !workspaces.some((dir) => archived.startsWith(`${dir}/`)) && !patches.includes(archived)) continue;
    // Omit tracked build output and local configuration just as we omit ignored files.
    if (forbidden(archived) || noticeFiles.includes(archived)) continue;
    checkPath(archived);
    selected.push([archived, entry]);
  }
  const files = readBlobs(selected);
  for (const name of [...requiredInputs, ...workspaces.map((dir) => `${dir}/package.json`), ...patches]) requireFile(files, name);
  for (const [file, { bytes }] of files) checkContents(file, bytes);
  return files;
}

function publicUrl(input) {
  const url = URL.parse(input);
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Source URL must be a public HTTP(S) URL without credentials");
  }
  return url;
}

function releaseLocation(version, build, base) {
  const tag = `ipad-v${version}-${build}`;
  const archive = `nibloft-${tag}-source.tar.gz`;
  const directory = publicUrl(base ?? `${repository}/releases/download/${tag}`);
  if (directory.search || directory.hash) throw new Error("Source base URL must be a directory without a query or fragment");
  directory.pathname = `${directory.pathname.replace(/\/+$/, "")}/${archive}`;
  return { archive, url: directory.href };
}

function declaredTools(files) {
  const root = readJson(files, "package.json");
  const read = (file) => files.get(file)?.bytes.toString("utf8");
  const readme = read(`${app}/README.md`);
  const podLock = podLocks.map(read).find((text) => text?.includes("COCOAPODS:"));
  return {
    node:
      root.engines?.node ??
      read(".node-version")?.trim() ??
      read(".nvmrc")?.trim() ??
      /Use Node (.+?),? and the workspace version of pnpm/.exec(readme ?? "")?.[1] ??
      null,
    pnpm: /^pnpm@([^+]+)/.exec(root.packageManager)?.[1] ?? null,
    xcode: /Xcode ([\d.]+)\b/.exec(readme ?? "")?.[1] ?? null,
    cocoapods: /^COCOAPODS:\s*(\S+)/m.exec(podLock ?? "")?.[1] ?? /^ {4}cocoapods \(([^)]+)\)/m.exec(read("Gemfile.lock") ?? "")?.[1] ?? null,
  };
}

function sourceInstructions(version, build, commit, location, tools, hasPodLock) {
  return `# Build Nibloft for iPad from source

This archive contains version ${version} at Git commit ${commit}.
The app is licensed under ${licence}. See LICENSE and NOTICE.md.
Third-party notices are in ${legal}/dist/THIRD-PARTY-NOTICES.txt.

Use Node ${tools.node ?? "as described in apps/mobile/README.md"}, pnpm ${tools.pnpm ?? "as declared in package.json"}, Xcode ${tools.xcode ?? "as described in apps/mobile/README.md"} and CocoaPods${tools.cocoapods ? ` ${tools.cocoapods}` : " (the source does not pin a version)"}.

From the extracted archive root:

\`\`\`sh
pnpm install --frozen-lockfile
cd apps/mobile
export NIBLOFT_APP_SOURCE_ARCHIVE_URL='${location.url.replaceAll("'", "'\\''")}'
export NIBLOFT_APP_SOURCE_SHA=${commit}
export NIBLOFT_IOS_BUILD_NUMBER=${build}
export ${customSchemeSetting}=false
export NIBLOFT_IOS_BUNDLE_ID=com.example.nibloft
export NIBLOFT_APPLE_TEAM_ID=YOUR_TEAM_ID
pnpm exec expo prebuild --clean --platform ios --no-install
${hasPodLock ? "cp legal/Podfile.lock ios/Podfile.lock\npod install --project-directory=ios --deployment" : "pod install --project-directory=ios"}
open ios/Nibloft.xcworkspace
\`\`\`

Replace the bundle identifier and team ID with your own. Select your signing identity
in Xcode and build the Release configuration for your iPad. See apps/mobile/README.md
for simulator builds and native setup.
`;
}

function putNumber(header, offset, length, value) {
  header.write(value.toString(8).padStart(length - 1, "0"), offset, length - 1, "ascii");
}

function headerChecksum(header) {
  return header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
}

function tarHeader(file, size, mode) {
  const parts = file.split("/");
  let name = parts.pop();
  while (parts.length && Buffer.byteLength(name) + Buffer.byteLength(parts.at(-1)) + 1 <= 100) name = `${parts.pop()}/${name}`;
  const prefix = parts.join("/");
  if (Buffer.byteLength(name) > 100 || Buffer.byteLength(prefix) > 155) throw new Error(`Source path exceeds the ustar limit: ${file}`);
  const header = Buffer.alloc(blockSize);
  header.write(name, 0, 100);
  putNumber(header, 100, 8, mode);
  putNumber(header, 108, 8, 0);
  putNumber(header, 116, 8, 0);
  putNumber(header, 124, 12, size);
  putNumber(header, 136, 12, 0);
  header.write("0", 156);
  header.write("ustar\0" + "00", 257);
  header.write(prefix, 345, 155);
  header.write(`${headerChecksum(header).toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

// A ustar stream of regular files has no machine-specific metadata or directory entries.
function encodeArchive(files) {
  const blocks = [];
  for (const file of [...files.keys()].sort()) {
    const { bytes, mode } = files.get(file);
    blocks.push(tarHeader(file, bytes.length, mode), bytes, Buffer.alloc((blockSize - (bytes.length % blockSize)) % blockSize));
  }
  const archive = gzipSync(Buffer.concat([...blocks, Buffer.alloc(2 * blockSize)]), { level: 9 });
  archive[9] = 255; // Gzip OS field. The archive is independent of the packaging host.
  return archive;
}

function decodeArchive(archive) {
  const tar = gunzipSync(archive, { maxOutputLength: archiveLimit });
  const files = new Map();
  const seenPaths = new Map();
  let offset = 0;
  while (offset + blockSize <= tar.length) {
    const header = tar.subarray(offset, offset + blockSize);
    if (!header.some(Boolean)) break;
    const field = (start, length) => {
      const bytes = header.subarray(start, start + length);
      const end = bytes.indexOf(0);
      return new TextDecoder("utf-8", { fatal: true }).decode(end < 0 ? bytes : bytes.subarray(0, end));
    };
    const number = (start, length) => {
      const value = field(start, length).trim();
      if (!/^[0-7]+$/.test(value)) throw new Error("Invalid source archive header number");
      return Number.parseInt(value, 8);
    };
    if (field(257, 6) !== "ustar" || field(156, 1) !== "0" || number(148, 8) !== headerChecksum(header)) {
      throw new Error("Invalid source archive header or unsupported entry type");
    }
    const file = [field(345, 155), field(0, 100)].filter(Boolean).join("/");
    checkPath(file);
    const parts = file.split("/");
    for (let count = 1; count <= parts.length; count++) {
      const name = parts.slice(0, count).join("/");
      const folded = name.normalize("NFC").toLowerCase();
      const prior = seenPaths.get(folded);
      const isFile = count === parts.length;
      if (prior && (prior.name !== name || prior.isFile || isFile)) throw new Error(`Conflicting source archive path: ${file}`);
      seenPaths.set(folded, { name, isFile });
    }
    const size = number(124, 12);
    const start = offset + blockSize;
    offset = start + Math.ceil(size / blockSize) * blockSize;
    if (offset > tar.length) throw new Error(`Truncated source archive entry: ${file}`);
    const bytes = tar.subarray(start, start + size);
    checkContents(file, bytes);
    files.set(file, { bytes, mode: number(100, 8) & 0o755 });
  }
  if (tar.length - offset < 2 * blockSize || tar.subarray(offset).some(Boolean)) throw new Error("Invalid source archive end marker");
  return files;
}

function withExtraction(files, run) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-source-")));
  const checkout = path.join(temp, "source");
  const home = path.join(temp, "home");
  const tmp = path.join(temp, "tmp");
  try {
    for (const directory of [checkout, home, tmp]) fs.mkdirSync(directory);
    for (const [file, { bytes, mode }] of files) {
      const target = path.join(checkout, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, bytes, { mode, flag: "wx" });
    }
    const env = {
      PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}`,
      HOME: home,
      USERPROFILE: home,
      TMPDIR: tmp,
      CI: "1",
      LANG: "en_US.UTF-8",
      EXPO_NO_TELEMETRY: "1",
      ...(process.env.DEVELOPER_DIR ? { DEVELOPER_DIR: process.env.DEVELOPER_DIR } : {}),
    };
    return run(checkout, env);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function runCommand(checkout, env, program, args) {
  execFileSync(program, args, { cwd: checkout, env, stdio: "inherit" });
}

function install(checkout, env) {
  runCommand(checkout, env, "pnpm", ["install", "--frozen-lockfile", "--package-import-method=copy"]);
}

function generateNotices(files, url) {
  checkNoticeInputs(files);
  return withExtraction(files, (checkout, env) => {
    install(checkout, env);
    const snapshot = podLocks.find((file) => files.has(file));
    const output = `${legal}/dist`;
    runCommand(checkout, env, process.execPath, [
      "scripts/mobile-notices.mjs",
      "--lockfile",
      "pnpm-lock.yaml",
      "--workspace",
      app,
      "--inventory",
      `${legal}/inventory.json`,
      "--source-url",
      url,
      "--out-dir",
      output,
      ...(snapshot ? ["--podfile-lock", snapshot] : []),
    ]);
    return noticeFiles.map((file) => [file, { bytes: fs.readFileSync(path.join(checkout, file)), mode: 0o644 }]);
  });
}

function packageSource({ revision = "HEAD", version, build, base, out }) {
  checkRelease(version, build);
  const checkout = git(["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const buildSettings = { [customSchemeSetting]: checkReleaseProjectAuth(path.join(checkout, app)) };
  const commit = git(["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`], { encoding: "utf8" }).trim();
  const date = git(["show", "-s", "--format=%cI", commit], { encoding: "utf8" }).trim();
  const files = selectSources(commit);
  const actual = appVersion(files);
  if (version !== actual) throw new Error(`Requested version ${version} does not match app version ${actual} at ${commit}`);
  const location = releaseLocation(version, build, base);
  const tools = declaredTools(files);
  const buildInfo = {
    NIBLOFT_APP_SOURCE_ARCHIVE_URL: location.url,
    NIBLOFT_APP_SOURCE_SHA: commit,
    NIBLOFT_IOS_BUILD_NUMBER: build,
    ...buildSettings,
  };
  for (const [file, contents] of [
    ["SOURCE.md", sourceInstructions(version, build, commit, location, tools, files.has(podLocks[0]))],
    [sourceInfo, json(buildInfo)],
  ]) {
    files.set(file, { bytes: Buffer.from(contents), mode: 0o644 });
  }
  for (const [file, contents] of generateNotices(files, location.url)) files.set(file, contents);
  const bytes = encodeArchive(files);
  const manifest = {
    version,
    buildNumber: build,
    commit,
    archive: location.archive,
    sha256: sha256(bytes),
    size: bytes.length,
    createdAt: new Date(date).toISOString(),
    paths: topLevelPaths(files),
    fileCount: files.size,
    tools,
    buildSettings,
    licence,
  };
  verifyArchive(manifest, bytes);
  const directions =
    [
      `Corresponding Source for Nibloft for iPad ${version} (${build})`,
      `Download without an account: ${location.url}`,
      `Archive: ${location.archive}`,
      `SHA-256: ${manifest.sha256}`,
      `Verify: shasum -a 256 ${location.archive}`,
      `Compare the output with the SHA-256 above. The archive is licensed under ${licence}.`,
    ].join("\n") + "\n";
  fs.mkdirSync(out, { recursive: true });
  for (const [name, contents] of [
    [location.archive, bytes],
    ["source-manifest.json", json(manifest)],
    ["source-access.txt", directions],
    [sourceInfo, json(buildInfo)],
  ]) {
    fs.writeFileSync(path.join(out, name), contents);
  }
  console.log(`Created ${location.archive}: ${manifest.size} bytes, ${files.size} files, ${manifest.sha256}`);
  return { manifest, bytes };
}

function topLevelPaths(files) {
  return [...new Set([...files.keys()].map((file) => file.split("/")[0]))].sort();
}

function verifyArchive(manifest, bytes) {
  if (bytes.length !== manifest.size) throw new Error(`Archive size mismatch: expected ${manifest.size}, got ${bytes.length} bytes`);
  if (sha256(bytes) !== manifest.sha256) throw new Error("Archive SHA-256 mismatch");
  checkRelease(manifest.version, manifest.buildNumber);
  if (!commitPattern.test(manifest.commit ?? "")) throw new Error("Manifest must contain a full Git commit SHA");
  const files = decodeArchive(bytes);
  for (const file of requiredFiles) requireFile(files, file);
  const lock = readLock(files);
  for (const dir of workspacePaths(lock)) requireFile(files, `${dir}/package.json`);
  for (const { path: file } of Object.values(lock.patchedDependencies ?? {})) requireFile(files, file);
  const version = appVersion(files);
  if (manifest.version !== version) throw new Error(`Manifest version ${manifest.version} does not match archive app version ${version}`);
  const info = readJson(files, sourceInfo);
  if (manifest.commit !== info.NIBLOFT_APP_SOURCE_SHA) throw new Error("Manifest commit SHA does not match the archive commit SHA");
  if (manifest.buildNumber !== info.NIBLOFT_IOS_BUILD_NUMBER) throw new Error("Manifest build number does not match the archive build number");
  if (manifest.buildSettings !== undefined || info[customSchemeSetting] !== undefined) {
    if (manifest.buildSettings?.[customSchemeSetting] !== "false" || info[customSchemeSetting] !== "false") {
      throw new Error(`Manifest and archive must both set ${customSchemeSetting}=false`);
    }
  }
  const { archive } = releaseLocation(version, manifest.buildNumber);
  if (manifest.archive !== archive || !publicUrl(info.NIBLOFT_APP_SOURCE_ARCHIVE_URL).pathname.endsWith(`/${archive}`)) {
    throw new Error("Archive name does not match the app version and build number");
  }
  checkNoticeInputs(files);
  const notices = readJson(files, `${legal}/dist/notices.json`);
  if (notices.app?.source !== info.NIBLOFT_APP_SOURCE_ARCHIVE_URL || notices.app.version !== version || notices.app.licence !== licence) {
    throw new Error("Generated notices do not match the archive source URL, app version and licence");
  }
  if (manifest.licence !== licence || manifest.fileCount !== files.size || json(manifest.paths) !== json(topLevelPaths(files))) {
    throw new Error("Manifest licence, paths or file count do not match the archive");
  }
  return files;
}

async function downloadArchive(input) {
  const signal = AbortSignal.timeout(120_000);
  let url = publicUrl(input);
  for (let redirects = 0; redirects < 10; redirects++) {
    if (/(?:^|\/)(?:login|log-in|signin|sign-in|session|sessions|oauth|sso)(?:[/.]|$)/i.test(url.pathname)) {
      throw new Error(`Source archive URL requires login: ${url.origin}${url.pathname}`);
    }
    const response = await fetch(url, { credentials: "omit", redirect: "manual", signal });
    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.has("location")) {
      await response.body?.cancel();
      url = publicUrl(new URL(response.headers.get("location"), url).href);
      continue;
    }
    if (response.status !== 200 || /\btext\/html\b/i.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel();
      throw new Error(`Anonymous archive download returned HTTP ${response.status}${response.status === 200 ? " with an HTML page" : ""}`);
    }
    const parts = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > archiveLimit) throw new Error("Downloaded archive exceeds the source archive size limit");
      parts.push(chunk);
    }
    return Buffer.concat(parts, size);
  }
  throw new Error("Too many redirects for the anonymous archive download");
}

function rebuild(files, nativeBuild) {
  withExtraction(files, (checkout, env) => {
    const { NIBLOFT_APP_SOURCE_ARCHIVE_URL, NIBLOFT_APP_SOURCE_SHA, NIBLOFT_IOS_BUILD_NUMBER } = readJson(files, sourceInfo);
    Object.assign(env, { NIBLOFT_APP_SOURCE_ARCHIVE_URL, NIBLOFT_APP_SOURCE_SHA, NIBLOFT_IOS_BUILD_NUMBER, [customSchemeSetting]: "false" });
    install(checkout, env);
    const mobile = path.join(checkout, app);
    const graph = path.join(checkout, "metro-graph.json");
    const config = JSON.parse(
      execFileSync("pnpm", ["exec", "expo", "config", "--type", "public", "--json"], {
        cwd: mobile,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
      }),
    );
    if (
      config.version !== appVersion(files) ||
      config.ios?.buildNumber !== NIBLOFT_IOS_BUILD_NUMBER ||
      config.extra?.appSource?.url !== NIBLOFT_APP_SOURCE_ARCHIVE_URL ||
      config.extra.appSource.commit !== NIBLOFT_APP_SOURCE_SHA
    ) {
      throw new Error("Expo config does not match the archive version, build number, source URL and commit");
    }
    runCommand(mobile, env, "pnpm", ["typecheck"]);
    runCommand(mobile, { ...env, NIBLOFT_METRO_GRAPH: graph }, "pnpm", ["exec", "expo", "export", "--platform", "ios", "--output-dir", "source-export"]);
    for (const module of JSON.parse(fs.readFileSync(graph, "utf8"))) {
      // Metro's prelude and Expo's NUL-prefixed virtual modules have no file path.
      if (module === "__prelude__" || module.startsWith("\0")) continue;
      if (!path.isAbsolute(module) || !fs.realpathSync(module).startsWith(`${checkout}${path.sep}`)) {
        throw new Error(`Metro used a module outside the extraction: ${module}`);
      }
    }
    if (nativeBuild) {
      if (files.has(podLocks[0])) {
        runCommand(mobile, env, "pnpm", ["exec", "expo", "prebuild", "--clean", "--platform", "ios", "--no-install"]);
        fs.copyFileSync(path.join(checkout, podLocks[0]), path.join(checkout, nativePodLock));
        runCommand(mobile, env, "pod", ["install", "--project-directory=ios", "--deployment"]);
      } else {
        runCommand(mobile, env, "pnpm", ["ios:prebuild"]);
      }
      runCommand(mobile, env, "pnpm", ["ios:embedded:release"]);
    }
    console.log(`Clean extraction passed frozen install, mobile typecheck and iOS export${nativeBuild ? ", including the native simulator build" : ""}`);
  });
}

async function main() {
  const { values } = parseArgs({
    options: {
      commit: { type: "string" },
      version: { type: "string" },
      "build-number": { type: "string" },
      "base-url": { type: "string" },
      "out-dir": { type: "string", default: `${app}/.ios-build/source` },
      verify: { type: "string" },
      archive: { type: "string" },
      url: { type: "string" },
      "rebuild-check": { type: "boolean" },
      "native-build": { type: "boolean" },
    },
  });
  if (values["native-build"] && !values["rebuild-check"]) throw new Error("--native-build requires --rebuild-check");
  if (values.url && values["rebuild-check"]) throw new Error("Run --rebuild-check with a trusted local archive");
  if (values.verify) {
    if (Boolean(values.archive) === Boolean(values.url)) throw new Error("--verify requires either --archive <path> or --url <public URL>");
    const manifest = JSON.parse(fs.readFileSync(values.verify, "utf8"));
    const bytes = values.archive ? fs.readFileSync(values.archive) : await downloadArchive(values.url);
    const files = verifyArchive(manifest, bytes);
    console.log(`Verified ${manifest.archive}: ${manifest.size} bytes, ${files.size} files, ${manifest.sha256}`);
    if (values["rebuild-check"]) rebuild(files, values["native-build"]);
    return;
  }
  if (values.archive || values.url) throw new Error("--archive and --url require --verify <manifest>");
  const { manifest, bytes } = packageSource({
    revision: values.commit,
    version: values.version,
    build: values["build-number"],
    base: values["base-url"] ?? process.env.NIBLOFT_SOURCE_BASE_URL,
    out: values["out-dir"],
  });
  if (values["rebuild-check"]) rebuild(verifyArchive(manifest, bytes), values["native-build"]);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    await main();
  } catch (error) {
    console.error(`Mobile source archive: ${error.message}`);
    process.exitCode = 1;
  }
}
