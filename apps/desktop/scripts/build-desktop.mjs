// Builds the desktop app's installers: `pnpm --filter @nibloft/desktop desktop:dist -- [options]`.
//
//   --platform mac|win|linux|all   default: this computer's system
//   --arch arm64|x64|all           default: all
//   --version x.y.z[-beta.N]       default: the package's version. A beta is the same code with a beta version: the
//                                  files say "0.2.0" while the tag says v0.2.0-beta.3.
//   --signed                       sign (and notarize) what can be signed; fails early when the environment lacks it
//   --out <dir>                    default: apps/desktop/release/<version>
//   --from-archive <commit>        the tree is a git archive of this commit (`pnpm release desktop` passes it): recorded
//                                  in the output folder's build-stamp.json, where a build in a checkout records its
//                                  HEAD and whether it had uncommitted changes (see scripts/release/lib.mjs)
//
// Like T3 Code's desktop build (https://github.com/pingdotgg/t3code, MIT), written anew: bundle the app (build.mjs),
// stage a clean app folder in a temporary directory (the bundles, the picker, a package.json carrying the
// electron-builder configuration), then run electron-builder on it, once per system, with every architecture in one
// run so that each system gets one update manifest covering all of them. electron-builder never publishes: uploading
// to the GitHub release is `pnpm release desktop <version> --upload`.
//
// Signing comes from the environment only:
// - macOS: a "Developer ID Application" certificate in CSC_LINK (a .p12 file or its base64) with CSC_KEY_PASSWORD, or
//   the name of a keychain identity in CSC_NAME; notarization with an App Store Connect API key: APPLE_API_KEY (path
//   to the .p8 file), APPLE_API_KEY_ID and APPLE_API_ISSUER. The build checks before it starts that the certificate is
//   a Developer ID Application one and names it to electron-builder, which would otherwise sign with another identity
//   it finds (an "Apple Development" one) or none.
// - Windows: Azure Trusted Signing, on a Windows computer only: AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET
//   and AZURE_TRUSTED_SIGNING_{ENDPOINT,ACCOUNT_NAME,CERTIFICATE_PROFILE_NAME,PUBLISHER_NAME}. Unsigned otherwise.
// - Linux: never signed.
// Without --signed nothing is signed, even when a certificate happens to be in the keychain.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { desktopStampFile, pickDeveloperId, requireVersion, signingIdentityNames, updateDesktopStamp } from "../../../scripts/release/lib.mjs";
import { packageEntries, separator } from "../../../scripts/third-party-notices.mjs";
import { bundle } from "../build.mjs";

const require = createRequire(import.meta.url);
const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = path.resolve(desktopDir, "../..");

export const APP_ID = "app.nibloft.desktop"; // Must equal APP_USER_MODEL_ID in src/app/identity.ts.
export const PRODUCT_NAME = "Nibloft";
export const PLATFORMS = ["mac", "win", "linux"];
export const ARCHS = ["arm64", "x64"];
const COPYRIGHT = "© 2026 the Nibloft authors. Nootion © 2026 Boris Tronquoy.";
const DESCRIPTION = "Nibloft is an open-source workspace for notes, docs and databases. This app opens a Nibloft server in its own window.";
// The web app's languages. Electron's own texts (context menus, form messages, the macOS menus) in other languages
// would be the only ones not in English; spelling dictionaries are downloaded separately and are not affected.
const LANGUAGES = ["en", "fr", "de", "es", "it"];
const MAC_SIGNING = ["APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"];
const AZURE_SIGNING = [
  "AZURE_TENANT_ID",
  "AZURE_CLIENT_ID",
  "AZURE_CLIENT_SECRET",
  "AZURE_TRUSTED_SIGNING_ENDPOINT",
  "AZURE_TRUSTED_SIGNING_ACCOUNT_NAME",
  "AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME",
  "AZURE_TRUSTED_SIGNING_PUBLISHER_NAME",
];

/**
 * electron-builder's configuration for one system. `signed`: whether this build signs that system's app;
 * `macIdentity`: the Developer ID Application identity it signs a macOS app with (`macSigningIdentity`).
 */
export function builderConfig({ platform, version, signed, macIdentity, electronVersion, outDir }) {
  const beta = requireVersion(version).beta !== null;
  const config = {
    appId: APP_ID,
    productName: PRODUCT_NAME,
    copyright: COPYRIGHT,
    electronVersion,
    artifactName: "Nibloft-${version}-${arch}.${ext}",
    directories: { output: outDir, buildResources: path.join(desktopDir, "resources") },
    files: ["dist-electron/*.cjs", "launcher/**", "build-info.json"],
    // At the top of the app's resources folder (process.resourcesPath), next to app.asar and app-update.yml.
    extraResources: ["LICENSE", "NOTICE.md", "THIRD-PARTY-NOTICES.txt"].map((file) => ({ from: `legal/${file}`, to: file })),
    npmRebuild: false,
    // A signed build that can't sign fails, rather than leaving an unsigned app behind.
    forceCodeSigning: signed,
    electronLanguages: LANGUAGES,
    electronFuses: {
      // The app never runs its binary as Node, nor takes Node options or an inspector from the command line.
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      // Load the app from app.asar only and, on macOS, check it against the hash electron-builder records in Info.plist
      // (Electron has no such check on Linux). Windows has the same check, against the executable's resources, but a
      // wrong resource there stops the app from starting at all, and it protects little while the installers are
      // unsigned: turn it on for Windows once a build has been installed and started on a real Windows computer.
      onlyLoadAppFromAsar: true,
      enableEmbeddedAsarIntegrityValidation: platform === "mac",
      // Nothing is loaded from file://.
      grantFileProtocolExtraPrivileges: false,
      // Flipping fuses voids the binary's ad hoc signature, which Apple silicon needs to start it; signing replaces it.
      resetAdHocDarwinSignature: platform === "mac" && !signed,
      // Cookie encryption (enableCookieEncryption) stays off while the macOS app is unsigned: it keeps its key in the
      // keychain, and every update of an unsigned app is a new app to the keychain, which asks for access after each
      // one. Turn it on together with macOS signing (and desktopMustBeSigned in scripts/release/lib.mjs).
    },
    // Writes app-update.yml into the app, for electron-updater, and names the update manifests. A GitHub feed has one
    // channel, "latest": betas are found as pre-releases (see desktopArtifacts in scripts/release/lib.mjs).
    publish: [{ provider: "github", owner: "tinkerlyn", repo: "nibloft", releaseType: beta ? "prerelease" : "release" }],
  };

  if (platform === "mac") {
    config.mac = {
      // The zip is what the updater downloads; the dmg is for people.
      target: ["dmg", "zip"],
      icon: "icon.icns",
      category: "public.app-category.productivity",
      minimumSystemVersion: "13.0", // Electron 45's own minimum.
      hardenedRuntime: true,
      entitlements: "entitlements.mac.plist",
      entitlementsInherit: "entitlements.mac.plist",
      // Signed: with that Developer ID Application identity only ("distribution" also stops electron-builder's
      // fallback to a "Mac Developer" one). null: no signing at all, rather than whatever identity the keychain holds.
      ...(signed ? { identity: macIdentity, type: "distribution", notarize: true } : { identity: null, notarize: false }),
      extendInfo: {
        NSLocationUsageDescription: "Nibloft shows your location on maps when you ask it to.",
        NSLocationWhenInUseUsageDescription: "Nibloft shows your location on maps when you ask it to.",
      },
    };
    config.dmg = { title: "${productName} ${version}" };
  }

  if (platform === "win") {
    config.win = {
      target: ["nsis"],
      icon: "icon.png",
      ...(signed
        ? {
            azureSignOptions: {
              publisherName: process.env.AZURE_TRUSTED_SIGNING_PUBLISHER_NAME,
              endpoint: process.env.AZURE_TRUSTED_SIGNING_ENDPOINT,
              codeSigningAccountName: process.env.AZURE_TRUSTED_SIGNING_ACCOUNT_NAME,
              certificateProfileName: process.env.AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME,
            },
          }
        : {}),
    };
    config.nsis = {
      // One click, for the current user only: no administrator rights, installed under %LOCALAPPDATA%\Programs.
      oneClick: true,
      perMachine: false,
      // One installer per architecture rather than one carrying both; the updater picks its own by name.
      buildUniversalInstaller: false,
      artifactName: "Nibloft-${version}-${arch}.${ext}",
      installerLanguages: ["en_US", "fr_FR", "de_DE", "es_ES", "it_IT"],
      multiLanguageInstaller: true,
    };
  }

  if (platform === "linux") {
    // The static AppImage runtime: no libfuse2 needed on systems that only have FUSE 3.
    config.toolsets = { appimage: "1.0.3" };
    config.linux = {
      target: ["AppImage", "deb"],
      icon: "icon.png",
      executableName: "nibloft",
      category: "Office",
      synopsis: "Workspace for notes, docs and databases",
      maintainer: "The Nibloft authors",
      vendor: "The Nibloft authors",
      // Names the launcher Nibloft.desktop with StartupWMClass=Nibloft, after package.json's desktopName: what Electron
      // gives its windows as the Wayland app_id, and the app's name it uses as the X11 WM_CLASS. Docks match them.
      syncDesktopName: true,
    };
    // electron-updater replaces an installed AppImage in place only when its file name has no version in it.
    config.appImage = { artifactName: "Nibloft-${arch}.${ext}" };
    config.deb = {
      packageCategory: "office",
      priority: "optional",
      // What Electron needs; Debian 13 and Ubuntu 24.04 renamed some libraries (64-bit time), hence the alternatives.
      depends: [
        "libasound2t64 | libasound2",
        "libatk-bridge2.0-0t64 | libatk-bridge2.0-0",
        "libatspi2.0-0t64 | libatspi2.0-0",
        "libgbm1",
        "libgtk-3-0t64 | libgtk-3-0",
        "libnotify4",
        "libnss3",
        "libsecret-1-0",
        "libuuid1",
        "libxss1",
        "libxtst6",
        "xdg-utils",
      ],
    };
  }

  return config;
}

/** Fails early when --signed lacks what it needs. Returns which systems this build signs. */
export function signingPlan({ platforms, signed, env = process.env, host = process.platform }) {
  const has = (name) => Boolean(env[name]?.trim());
  const plan = { mac: false, win: false, linux: false };
  if (!signed) return plan;
  if (platforms.includes("mac")) {
    if (host !== "darwin") throw new Error("--signed: macOS apps are signed and notarized on a Mac only.");
    const certificate = (has("CSC_LINK") && has("CSC_KEY_PASSWORD")) || has("CSC_NAME");
    const missing = [...(certificate ? [] : ["a certificate (CSC_LINK with CSC_KEY_PASSWORD, or CSC_NAME)"]), ...MAC_SIGNING.filter((name) => !has(name))];
    if (missing.length) throw new Error(`--signed: macOS signing needs ${missing.join(", ")}.`);
    if (!fs.existsSync(env.APPLE_API_KEY)) throw new Error("--signed: APPLE_API_KEY must be the path to the .p8 key file.");
    plan.mac = true;
  }
  if (platforms.includes("win")) {
    const present = AZURE_SIGNING.filter(has);
    if (present.length && present.length < AZURE_SIGNING.length) {
      throw new Error(`--signed: Azure Trusted Signing needs ${AZURE_SIGNING.filter((name) => !has(name)).join(", ")}.`);
    }
    if (present.length && host !== "win32") throw new Error("--signed: Azure Trusted Signing runs on Windows only.");
    plan.win = present.length > 0;
  }
  return plan;
}

/**
 * The name of the Developer ID Application identity in CSC_LINK's .p12 file (a path or its base64), or in the keychain
 * for CSC_NAME, checked before a build of several minutes. A CSC_LINK address (https://) can't be checked here: download
 * the file first.
 */
export function macSigningIdentity(env = process.env) {
  const link = env.CSC_LINK?.trim();
  if (!link) {
    const result = spawnSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
    if (result.status !== 0) throw new Error(`--signed: couldn't list the keychain's signing identities: ${result.stderr.trim()}`);
    return pickDeveloperId(signingIdentityNames(result.stdout), env.CSC_NAME);
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(link)) throw new Error("--signed: CSC_LINK must be the path to the .p12 file, or its base64, so that it can be checked.");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-desktop-csc-"));
  try {
    const file = fs.existsSync(link) ? link : path.join(temp, "certificate.p12");
    if (file !== link) fs.writeFileSync(file, Buffer.from(link, "base64"));
    // The password goes through the environment, not the command line. OpenSSL 3 needs -legacy for older .p12 files.
    const read = (extra) =>
      spawnSync("openssl", ["pkcs12", "-in", file, "-nokeys", "-passin", "env:CSC_KEY_PASSWORD", ...extra], {
        encoding: "utf8",
        env: { ...process.env, ...env },
      });
    let result = read([]);
    if (result.status !== 0) result = read(["-legacy"]);
    if (result.status !== 0) throw new Error(`--signed: couldn't read CSC_LINK's certificate with CSC_KEY_PASSWORD: ${result.stderr.trim().split("\n")[0]}`);
    return pickDeveloperId(signingIdentityNames(result.stdout), null);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/** Where this build's code comes from, for build-stamp.json: the archived commit, or the checkout's HEAD. */
function buildSource(fromArchive) {
  if (fromArchive) return { commit: fromArchive, clean: true };
  const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  const head = git("rev-parse", "HEAD");
  if (head.status !== 0) return { commit: null, clean: false };
  const status = git("status", "--porcelain");
  return { commit: head.stdout.trim(), clean: status.status === 0 && status.stdout.trim() === "" };
}

function writeStamp(outDir, version, platform, entry) {
  const file = path.join(outDir, desktopStampFile);
  let stamp = null;
  try {
    stamp = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // None yet, or unreadable: start again.
  }
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(updateDesktopStamp(stamp, version, platform, entry), null, 2) + "\n");
}

/** The environment for electron-builder: empty variables dropped (it reads an empty CSC_LINK as set), signing off unless wanted. */
export function builderEnv({ platform, signed, env = process.env }) {
  const result = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ""));
  // electron-builder would read the macOS certificate as a Windows one.
  if (platform !== "mac") for (const name of ["CSC_LINK", "CSC_KEY_PASSWORD", "CSC_NAME"]) delete result[name];
  if (!signed) {
    result.CSC_IDENTITY_AUTO_DISCOVERY = "false";
    for (const name of ["CSC_LINK", "CSC_KEY_PASSWORD", "CSC_NAME", "WIN_CSC_LINK", "WIN_CSC_KEY_PASSWORD", ...MAC_SIGNING, ...AZURE_SIGNING])
      delete result[name];
  }
  return result;
}

/** The app's third-party notices: the npm packages bundled into main.cjs and the preload. */
function thirdPartyNotices(packages) {
  return [
    [
      "Nibloft desktop app: third-party notices",
      "The npm packages bundled into the app's code. Electron's and Chromium's licences are in LICENSE.electron.txt and",
      "LICENSES.chromium.html, which come with Electron. For Nibloft's own licence and Nootion attribution, see LICENSE and NOTICE.md.",
    ].join("\n"),
    ...packageEntries(new Map(packages.map((dir) => [dir, undefined]))),
  ].join(separator);
}

function stageApp({ stage, version, packages }) {
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(path.join(stage, "dist-electron"), { recursive: true });
  for (const file of ["main.cjs", "preload.cjs"]) fs.copyFileSync(path.join(desktopDir, "dist-electron", file), path.join(stage, "dist-electron", file));
  fs.cpSync(path.join(desktopDir, "launcher"), path.join(stage, "launcher"), { recursive: true });
  fs.mkdirSync(path.join(stage, "legal"));
  for (const file of ["LICENSE", "NOTICE.md"]) fs.copyFileSync(path.join(root, file), path.join(stage, "legal", file));
  fs.writeFileSync(path.join(stage, "legal", "THIRD-PARTY-NOTICES.txt"), thirdPartyNotices(packages) + "\n");
  const manifest = {
    name: "nibloft",
    productName: PRODUCT_NAME,
    version,
    description: DESCRIPTION,
    main: "dist-electron/main.cjs",
    author: { name: "The Nibloft authors", url: "https://github.com/tinkerlyn/nibloft" },
    license: "AGPL-3.0-only",
    homepage: "https://nibloft.com",
    repository: "github:tinkerlyn/nibloft",
    desktopName: `${PRODUCT_NAME}.desktop`,
  };
  return manifest;
}

function run(command, args, options) {
  console.log(`$ ${[command, ...args].join(" ")}`);
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.status !== 0) throw new Error(`${path.basename(command)} failed (exit ${result.status ?? result.signal}).`);
}

function parse(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      platform: { type: "string", default: { darwin: "mac", win32: "win" }[process.platform] ?? "linux" },
      arch: { type: "string", default: "all" },
      version: { type: "string" },
      signed: { type: "boolean", default: false },
      out: { type: "string" },
      "from-archive": { type: "string" },
    },
  });
  const platforms = values.platform === "all" ? PLATFORMS : [values.platform];
  const archs = values.arch === "all" ? ARCHS : [values.arch];
  if (!platforms.every((p) => PLATFORMS.includes(p))) throw new Error(`--platform must be ${PLATFORMS.join(", ")} or all.`);
  if (!archs.every((a) => ARCHS.includes(a))) throw new Error(`--arch must be ${ARCHS.join(", ")} or all.`);
  const version = values.version ?? JSON.parse(fs.readFileSync(path.join(desktopDir, "package.json"), "utf8")).version;
  requireVersion(version);
  const outDir = path.resolve(values.out ?? path.join(desktopDir, "release", version));
  const fromArchive = values["from-archive"];
  if (fromArchive !== undefined && !/^[0-9a-f]{40}$/.test(fromArchive)) throw new Error("--from-archive must be a full commit hash.");
  return { platforms, archs, version, signed: values.signed, outDir, fromArchive };
}

async function main() {
  const options = parse(process.argv.slice(2).filter((arg) => arg !== "--"));
  const plan = signingPlan({ platforms: options.platforms, signed: options.signed });
  const macIdentity = plan.mac ? macSigningIdentity() : undefined;
  if (macIdentity) console.log(`macOS: signing as Developer ID Application: ${macIdentity}`);
  const source = buildSource(options.fromArchive);
  const electronVersion = require("electron/package.json").version;
  const builderCli = require.resolve("electron-builder/cli.js");

  console.log(`Bundling the app (version ${options.version})…`);
  const { packages } = await bundle();
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-desktop-stage-"));
  try {
    const manifest = stageApp({ stage, version: options.version, packages });
    for (const platform of options.platforms) {
      const signed = plan[platform];
      console.log(`\n${platform}: ${options.archs.join(" + ")}, ${signed ? "signed" : "unsigned"}`);
      // At the root of app.asar, read by the updater on macOS only: an app that isn't signed with a Developer ID and
      // notarized can't replace itself (Squirrel.Mac checks the update's signature against the app's). Windows writes
      // whether Azure signed it, Linux always false; the updater ignores both (src/updates/policy.ts).
      fs.writeFileSync(path.join(stage, "build-info.json"), JSON.stringify({ signed }) + "\n");
      const build = builderConfig({ platform, version: options.version, signed, macIdentity, electronVersion, outDir: options.outDir });
      fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify({ ...manifest, build }, null, 2) + "\n");
      writeStamp(options.outDir, options.version, platform, null);
      run(process.execPath, [builderCli, "--projectDir", stage, `--${platform}`, ...options.archs.map((arch) => `--${arch}`), "--publish", "never"], {
        cwd: stage,
        env: builderEnv({ platform, signed }),
      });
      writeStamp(options.outDir, options.version, platform, { ...source, signed, archs: options.archs });
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }

  const shown = path.relative(process.cwd(), options.outDir);
  console.log(`\nIn ${shown.startsWith("..") ? options.outDir : shown || "."}:`);
  for (const entry of fs.readdirSync(options.outDir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name.startsWith("builder-")) continue;
    const size = fs.statSync(path.join(options.outDir, entry.name)).size;
    console.log(`  ${entry.name.padEnd(44)} ${(size / 1024 / 1024).toFixed(1).padStart(7)} MB`);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(`desktop:dist: ${error.message}`);
    process.exitCode = 1;
  });
}
