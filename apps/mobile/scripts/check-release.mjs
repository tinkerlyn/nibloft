import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { lockedPods } from "../../../scripts/mobile-lockfiles.mjs";
import { checkBundleGraph } from "./check-bundle-graph.mjs";

const mobile = fileURLToPath(new URL("../", import.meta.url));
const root = resolve(mobile, "../..");
const release = join(mobile, "release");
const readText = (file) => readFileSync(file, "utf8");
const readJson = (file) => JSON.parse(readText(file));
const require = createRequire(import.meta.url);
const expoRequire = createRequire(require.resolve("expo/package.json"));
const pluginsRequire = createRequire(expoRequire.resolve("@expo/config-plugins"));
const plist = pluginsRequire("@expo/plist").default;

const apiPrefix = "NSPrivacyAccessedAPICategory";
const dataPrefix = "NSPrivacyCollectedDataType";
const purpose = "NSPrivacyCollectedDataTypePurposeAppFunctionality";
const encryptionKey = "ITSAppUsesNonExemptEncryption";
const localNetwork = "NSLocalNetworkUsageDescription";
const trackedResources = ["LICENSE.txt", "NOTICE.txt", "THIRD-PARTY-NOTICES.txt", "notices.json"];
const appStoreDataTypes = [
  "Name",
  "Email Address",
  "Phone Number",
  "Physical Address",
  "Other User Contact Info",
  "Health",
  "Fitness",
  "Payment Info",
  "Credit Info",
  "Other Financial Info",
  "Precise Location",
  "Coarse Location",
  "Sensitive Info",
  "Contacts",
  "Emails or Text Messages",
  "Photos or Videos",
  "Audio Data",
  "Gameplay Content",
  "Customer Support",
  "Other User Content",
  "Browsing History",
  "Search History",
  "User ID",
  "Device ID",
  "Purchase History",
  "Product Interaction",
  "Advertising Data",
  "Other Usage Data",
  "Crash Data",
  "Performance Data",
  "Other Diagnostic Data",
  "Environment Scanning",
  "Hands",
  "Head",
  "Other Data Types",
];

const reasons = {
  FileTimestamp: "C617.1",
  UserDefaults: "CA92.1",
  SystemBootTime: "35F9.1",
  DiskSpace: "E174.1",
  ActiveKeyboards: "54BD.1",
};

const requiredReasonPatterns = {
  FileTimestamp:
    /\b(?:fstat|fstatat|lstat|stat|getattrlist|getattrlistbulk|fgetattrlist|getattrlistat)\s*\(|\b(?:fileModificationDate|contentModificationDateKey|creationDateKey|NSFileCreationDate|NSFileModificationDate|NSURLCreationDateKey|NSURLContentModificationDateKey)\b/,
  UserDefaults: /\b(?:UserDefaults|NSUserDefaults|CFPreferences\w*)\b/,
  SystemBootTime: /\b(?:systemUptime|mach_absolute_time)\b/,
  DiskSpace: /\b(?:f?statfs|f?statvfs|(?:NSURL)?[vV]olume(?:Available|Total)Capacity\w*|NSFileSystemFreeSize|NSFileSystemSize|systemFreeSize|systemSize)\b/,
  ActiveKeyboards: /\bactiveInputModes\b/,
};

const permissionPatterns = {
  [localNetwork]: /\b(?:connectServer|NWBrowser|NetServiceBrowser|DNSServiceBrowse|MCNearbyServiceBrowser)\s*\(/,
  NSCameraUsageDescription: /AVMediaTypeVideo|AVCaptureDevice\b|sourceType\s*=\s*\.camera/,
  NSMicrophoneUsageDescription: /AVMediaTypeAudio|requestRecordPermission|\bAVAudioRecorder\b/,
  NSPhotoLibraryUsageDescription: /\b(?:PHPhotoLibrary|PHAsset)\b|sourceType\s*=\s*\.photoLibrary/,
  NSPhotoLibraryAddUsageDescription: /UIImageWriteToSavedPhotosAlbum|UISaveVideoAtPathToSavedPhotosAlbum/,
  NSLocationWhenInUseUsageDescription: /requestWhenInUseAuthorization|getCurrentPosition|requestLocation\s*\(/,
  NSLocationAlwaysAndWhenInUseUsageDescription: /requestAlwaysAuthorization/,
  NSContactsUsageDescription: /\bCNContactStore\b/,
  NSBluetoothAlwaysUsageDescription: /\b(?:CBCentralManager|CBPeripheralManager)\b/,
  NSFaceIDUsageDescription: /\bLAContext\b/,
  NSMotionUsageDescription: /\b(?:CMMotionManager|CMPedometer|CMMotionActivityManager)\b/,
  NSCalendarsFullAccessUsageDescription: /requestFullAccessToEvents/,
  NSCalendarsWriteOnlyAccessUsageDescription: /requestWriteOnlyAccessToEvents/,
  NSRemindersFullAccessUsageDescription: /requestFullAccessToReminders/,
  NSHealthShareUsageDescription: /\bHKHealthStore\b/,
  NSUserTrackingUsageDescription: /requestTrackingAuthorization|\bASIdentifierManager\b/,
};

function findUses(patterns, files) {
  const found = new Map();
  for (const [file, input] of files) {
    // Preserve strings so // inside a URL does not consume the rest of the line.
    const source = input.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (part) => (part.startsWith("/") ? " " : part));
    for (const [name, pattern] of Object.entries(patterns)) {
      if (pattern.test(source) && !found.has(name)) found.set(name, file);
    }
  }
  return found;
}

export const requiredReasonUses = (files) => findUses(requiredReasonPatterns, files);
export const permissionUses = (files) => findUses(permissionPatterns, files);

export function checkManifest(manifest, uses) {
  if (manifest?.NSPrivacyTracking !== false || !Array.isArray(manifest.NSPrivacyTrackingDomains) || manifest.NSPrivacyTrackingDomains.length) {
    throw new Error("The app privacy manifest must declare no tracking and no tracking domains.");
  }
  if (!Array.isArray(manifest.NSPrivacyAccessedAPITypes)) throw new Error("The app privacy manifest has no required-reason API array.");
  const declarations = new Map(manifest.NSPrivacyAccessedAPITypes.map((entry) => [entry.NSPrivacyAccessedAPIType, entry.NSPrivacyAccessedAPITypeReasons]));
  for (const [category, file] of uses) {
    if (!declarations.get(apiPrefix + category)?.includes(reasons[category])) {
      throw new Error(
        `The app privacy manifest needs ${category} with ${reasons[category]} for ${file}. Review how the API is used before declaring a reason.`,
      );
    }
  }
}

export function parsePrivacyWorksheet(text) {
  const rows = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("|"))
    .slice(2);
  if (!rows.length) throw new Error("The privacy worksheet has no data rows.");
  return rows.map((row) => {
    const cells = row
      .trim()
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells.length !== 8 || cells.some((cell) => !cell)) throw new Error(`Incomplete privacy worksheet row: ${row}`);
    const [, type, , , evidence, linked, tracking, manifestType] = cells;
    return { type, linked, tracking, manifestType, pending: /\bto confirm\b/i.test(evidence) };
  });
}

export function checkWorksheetCoverage(rows, expected = appStoreDataTypes) {
  const reported = new Set(rows.map(({ type }) => type));
  const missing = expected.filter((type) => !reported.has(type));
  if (missing.length || reported.size !== expected.length || rows.length !== reported.size) {
    throw new Error(`The privacy worksheet must cover each App Store data type once. Missing rows: ${missing.join(", ") || "none"}.`);
  }
}

export function checkCollectedData(manifest, rows) {
  if (!Array.isArray(manifest.NSPrivacyCollectedDataTypes)) throw new Error("The app privacy manifest has no collected data array.");
  const expected = rows
    .filter(({ manifestType }) => manifestType !== "—")
    .map(({ linked, tracking, manifestType }) => ({
      NSPrivacyCollectedDataType: dataPrefix + manifestType,
      NSPrivacyCollectedDataTypeLinked: linked.startsWith("Yes"),
      NSPrivacyCollectedDataTypeTracking: tracking === "Yes",
      NSPrivacyCollectedDataTypePurposes: [purpose],
    }));
  // Expo's plist parser returns dictionaries with a null prototype.
  const sorted = (entries) => entries.map((entry) => ({ ...entry })).sort((a, b) => a.NSPrivacyCollectedDataType.localeCompare(b.NSPrivacyCollectedDataType));
  if (rows.some(({ tracking }) => tracking !== "No") || !isDeepStrictEqual(sorted(manifest.NSPrivacyCollectedDataTypes), sorted(expected))) {
    throw new Error("The app privacy manifest's collected data, linkage or tracking differs from the privacy worksheet.");
  }
}

export function checkUsageStrings(info, locales, languages, uses) {
  const keys = new Set([...Object.keys(info).filter((key) => key.endsWith("UsageDescription")), ...uses.keys()]);
  for (const key of keys) {
    if (typeof info[key] !== "string" || !info[key].trim()) {
      throw new Error(`Info.plist needs a ${key} usage string for ${uses.get(key) ?? "the configured permission"}.`);
    }
    for (const lang of languages) {
      if (typeof locales[lang]?.[key] !== "string" || !locales[lang][key].trim()) {
        throw new Error(`InfoPlist.strings needs a ${key} usage string in ${lang}.`);
      }
    }
  }
}

/**
 * The Expo configuration a Release app embeds (`EXConstants.bundle/app.config`) must carry neither the Document editor
 * check's switch nor the input's timing samples. Xcode writes that file from the environment of every build, so an app
 * prebuilt for the App Store identifier can still embed them if a check build's variables were set when it was built.
 */
export function checkEmbeddedConfig(embedded) {
  if (!embedded || typeof embedded !== "object") throw new Error("The app has no embedded Expo configuration (EXConstants.bundle/app.config).");
  const found = ["documentEditorCheck", "documentInputPrototype"].filter((key) => embedded.extra?.[key] !== undefined && embedded.extra[key] !== false);
  if (found.length) {
    throw new Error(
      `The app's embedded configuration carries ${found.join(" and ")}: it was built with a check build's variables. Build it again without NIBLOFT_IOS_DOCUMENT_EDITOR_CHECK and NIBLOFT_IOS_DOCUMENT_INPUT_PROTOTYPE.`,
    );
  }
}

export function checkEncryption(info, assessment, { sqlCipher = false } = {}) {
  const value = /^\*\*`ITSAppUsesNonExemptEncryption` = `(true|false)`\.\*\*$/m.exec(assessment)?.[1];
  if (!value || info[encryptionKey] !== (value === "true")) {
    throw new Error(`Info.plist ${encryptionKey} does not match release/encryption.md.`);
  }
  if (sqlCipher && value === "false") throw new Error("SQLCipher is enabled. Review the export assessment and encryption setting.");
}

export function packageIdentity(file, workspaceRoot = root) {
  const marker = "/node_modules/";
  const offset = file.lastIndexOf(marker);
  let directory;
  let kind;
  if (offset >= 0) {
    const segments = file.slice(offset + marker.length).split("/");
    const name = segments.slice(0, segments[0].startsWith("@") ? 2 : 1).join("/");
    directory = file.slice(0, offset + marker.length + name.length);
    kind = "npm";
  } else {
    const match = /^packages\/[^/]+\//.exec(relative(workspaceRoot, file));
    if (!match) return;
    directory = join(workspaceRoot, match[0]);
    kind = "workspace";
  }
  const { name, version } = readJson(join(directory, "package.json"));
  return { kind, name, version };
}

const identity = ({ kind, name, version }) => `${kind} ${name}@${version}`;

export function dependencyFingerprint(components) {
  const graph = [...new Set(components.map(identity))].sort().join("\n");
  return createHash("sha256").update(graph).digest("hex");
}

export function checkNotices(notices, bundled, projectNotice) {
  const indexed = new Map(notices.components.map((component) => [identity(component), component]));
  for (const component of bundled) {
    const key = identity(component);
    if (!indexed.has(key)) throw new Error(`Bundled ${key} is missing from the generated notices.`);
  }
  if (!/Based on Nootion by Boris Tronquoy/.test(notices.app.attribution) || !/Nootion: Copyright \(C\) 2026 Boris Tronquoy/.test(projectNotice)) {
    throw new Error("The bundled project attribution for Nootion is missing.");
  }
  const cldr = indexed.get("copied-code Unicode CLDR locale data@49");
  if (!cldr?.notices.some(({ text }) => /Unicode, Inc\./.test(text))) {
    throw new Error("The bundled attribution for the reused Unicode CLDR data is missing. Review the exact version when updating FormatJS.");
  }
}

const normalizeSdk = (name) => name.toLowerCase().replace(/[-_+]/g, "");

export function listedPods(pods, requirements) {
  const names = new Set(requirements.listed.map(normalizeSdk));
  const aliases = new Map(Object.entries(requirements.aliases).map(([name, listed]) => [normalizeSdk(name), normalizeSdk(listed)]));
  return pods.filter(({ name }) => names.has(aliases.get(normalizeSdk(name)) ?? normalizeSdk(name)));
}

export function checkSdkReview(pods, requirements) {
  for (const { name, version } of pods) {
    const item = requirements.artifacts[name];
    if (item?.version !== version || !["missing", "known", "verified"].includes(item.status)) {
      throw new Error(`Apple-listed SDK ${name} ${version} needs its own manifest and a publisher signature review.`);
    }
    if (item.status === "known" && !/^[a-f0-9]{64}$/.test(item.sha256 ?? "")) {
      throw new Error(`The known point for ${name} ${version} needs the SHA-256 of its Release archive.`);
    }
  }
  for (const name of Object.keys(requirements.artifacts)) {
    if (!pods.some((pod) => pod.name === name)) throw new Error(`The SDK evidence for ${name} has no matching resolved pod.`);
  }
}

export function checkSdkArchive(name, item, files) {
  const framework = `${item.xcframework}/${item.deviceFramework}`;
  if (!files.has(`${framework}/Info.plist`)) throw new Error(`${name} Release archive is missing its expected iOS device framework.`);
  const missing = [];
  if (!files.has(`${framework}/PrivacyInfo.xcprivacy`)) missing.push("its own PrivacyInfo.xcprivacy");
  if (!files.has(`${item.xcframework}/_CodeSignature/CodeResources`)) missing.push("the XCFramework publisher signature");
  if (missing.length) throw new Error(`${name} ${item.version} Release artifact is missing ${missing.join(" and ")}.`);
}

export const knownSdkPoint = (name, { version }) =>
  `KNOWN POINT, not a pass: Apple-listed SDK ${name} ${version} ships without its own privacy manifest and publisher signature. Read "Known point" in apps/mobile/release/native-privacy.md.`;

/**
 * Inspects an Apple-listed SDK's Release archive and returns what to print about it. An artifact recorded as "known" may
 * lack its manifest and signature, but only the exact archive that was reviewed, by its checksum.
 */
export function inspectSdkArchive(name, item, archive, temp, run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8" })) {
  if (item.status === "known") {
    const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");
    if (sha256 !== item.sha256) {
      throw new Error(
        `${name} ${item.version} Release archive is not the reviewed one (SHA-256 ${sha256}, reviewed ${item.sha256}). The known point in release/native-privacy.md does not cover it.`,
      );
    }
    return knownSdkPoint(name, item);
  }
  const files = new Set(
    run("tar", ["-tf", archive])
      .split("\n")
      .map((file) => file.replace(/^\.\//, "")),
  );
  checkSdkArchive(name, item, files);
  const signaturePath = join(temp, item.xcframework);
  run("tar", ["-xf", archive, "-C", temp]);
  readPlist(join(signaturePath, item.deviceFramework, "PrivacyInfo.xcprivacy"));
  run("codesign", ["--verify", "--strict", signaturePath]);
  return `Apple-listed SDK ${name} ${item.version}: own manifest and XCFramework signature present.`;
}

export function checkFinal(notes, rows, sdk, { bundle, nativeLock, app, sourceArchive } = {}) {
  const blockers = [...new Set(notes.match(/<[A-Z][A-Z0-9_]+>/g) ?? [])];
  blockers.push(...rows.filter(({ pending }) => pending).map(({ type }) => `confirm ${type}`));
  blockers.push(
    ...Object.entries(sdk.artifacts)
      .filter(([, item]) => item.status !== "verified")
      .map(([name]) => `resolve ${name} SDK evidence`),
  );
  if (!bundle || bundle === "dev.nibloft.ipad") blockers.push("set the final bundle identifier");
  if (!nativeLock || !app) blockers.push("provide the resolved iOS directory and matching Release .app");
  if (!sourceArchive) blockers.push("configure the published Corresponding Source archive");
  if (blockers.length) throw new Error(`Final release evidence is incomplete: ${blockers.join(", ")}.`);
}

export async function checkPublicSource(source, fetcher = fetch) {
  let url = new URL(source);
  const signal = AbortSignal.timeout(20000);
  for (let hop = 0; hop <= 5; hop++) {
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || /\/(?:login|signin|sign-in|oauth|sso)(?:\/|$)/i.test(url.pathname)) {
      throw new Error("The About source link redirects to sign-in or an unsupported URL.");
    }
    const result = await fetcher(url, { signal, redirect: "manual", headers: { Range: "bytes=0-2047" } });
    await result.body?.cancel();
    if (result.ok) return;
    const location = result.headers.get("location");
    if (result.status < 300 || result.status >= 400 || !location) throw new Error(`The About source link returned HTTP ${result.status} without signing in.`);
    url = new URL(location, url);
  }
  throw new Error("The About source link exceeded five redirects.");
}

function sourceFiles(directory, predicate) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter(predicate)
    .map((file) => [relative(mobile, file), readText(file)]);
}

function readPlist(file) {
  const data = readFileSync(file);
  if (data.subarray(0, 6).toString() === "bplist") {
    return plist.parse(execFileSync("plutil", ["-convert", "xml1", "-o", "-", file], { encoding: "utf8" }));
  }
  return plist.parse(data.toString("utf8"));
}

function localizedStrings(directory, languages, info) {
  return Object.fromEntries(
    languages.map((lang) => {
      const file = join(directory, `${lang}.lproj/InfoPlist.strings`);
      if (!existsSync(file)) return [lang, {}];
      const strings = execFileSync("plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" });
      const parsed = JSON.parse(strings);
      for (const key of Object.keys(info).filter((key) => key.endsWith("UsageDescription"))) {
        if (typeof parsed[key] !== "string") throw new Error(`${lang}/InfoPlist.strings is missing ${key}.`);
      }
      return [lang, parsed];
    }),
  );
}

function checkConfiguredManifest(actual, config) {
  for (const { NSPrivacyAccessedAPIType: category, NSPrivacyAccessedAPITypeReasons: codes } of config.NSPrivacyAccessedAPITypes) {
    const entry = actual.NSPrivacyAccessedAPITypes?.find((item) => item.NSPrivacyAccessedAPIType === category);
    if (!codes.every((code) => entry?.NSPrivacyAccessedAPITypeReasons.includes(code))) {
      throw new Error(`The generated PrivacyInfo.xcprivacy is missing the configured reasons for ${category}. Re-run Expo prebuild.`);
    }
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      final: { type: "boolean" },
      network: { type: "boolean" },
      "ios-dir": { type: "string" },
      app: { type: "string" },
    },
  });
  const temp = mkdtempSync(join(tmpdir(), "nibloft-release-"));
  const env = {
    ...process.env,
    PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
    EXPO_OFFLINE: "1",
    CI: "1",
    NODE_ENV: "production",
  };
  const run = (cmd, args, extraEnv) =>
    execFileSync(cmd, args, {
      cwd: mobile,
      env: { ...env, ...extraEnv },
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      timeout: 300000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  const ios = values["ios-dir"] ? resolve(values["ios-dir"]) : join(mobile, "ios");
  const podfile = join(ios, "Podfile.lock");
  const hasPods = existsSync(podfile);
  const app = values.app && resolve(values.app);
  const errors = [];
  try {
    const config = JSON.parse(run("pnpm", ["exec", "expo", "config", "--type", "prebuild", "--json"]));
    const { infoPlist: info = {}, privacyManifests: manifest, bundleIdentifier } = config.ios;
    const worksheet = readText(join(release, "privacy-labels.md"));
    const rows = parsePrivacyWorksheet(worksheet);
    checkWorksheetCoverage(rows);
    const pushContract = join(root, "packages/mobile-push-contract/src");
    const contractDigest = createHash("sha256")
      .update(readText(join(pushContract, "wire.ts")))
      .update(readText(join(pushContract, "apns.ts")))
      .digest("hex");
    if (!worksheet.includes(`<!-- Reviewed push wire fingerprint: ${contractDigest} -->`)) {
      errors.push(`The push wire or APNs schema changed. Review release/privacy-labels.md. Current fingerprint: ${contractDigest}`);
    }
    const assessment = readText(join(release, "encryption.md"));
    const notes = readText(join(release, "review-notes.md"));
    const requirements = readJson(join(release, "apple-sdk-requirements.json"));
    const languages = [
      ...readText(join(root, "packages/shared/src/i18n/index.ts"))
        .match(/export const LOCALES = \[([^\]]+)\]/)[1]
        .matchAll(/"([^"]+)"/g),
    ].map((match) => match[1]);
    const native = sourceFiles(join(mobile, "modules"), (file) => /\.(?:swift|m|mm|h|c|cc|cpp)$/.test(file));
    const appSources = sourceFiles(join(mobile, "src"), (file) => /\.[jt]sx?$/.test(file) && !/\/test\/|\.test\./.test(file));
    const uses = requiredReasonUses(native);
    const permissions = permissionUses([...native, ...appSources]);
    const rnTiming = join(mobile, "node_modules/react-native/ReactCommon/react/timing/primitives.h");
    for (const [category, file] of requiredReasonUses([[relative(mobile, rnTiming), readText(rnTiming)]])) uses.set(category, file);
    checkManifest(manifest, uses);
    checkCollectedData(manifest, rows);
    checkUsageStrings(info, config.locales, languages, permissions);
    if (!Array.isArray(info.CFBundleLocalizations) || !isDeepStrictEqual([...info.CFBundleLocalizations].sort(), [...languages].sort())) {
      throw new Error("Info.plist localizations differ from the app languages.");
    }
    const sqlCipher = config.plugins.some((plugin) => Array.isArray(plugin) && plugin[0] === "expo-sqlite" && plugin[1]?.useSQLCipher === true);
    checkEncryption(info, assessment, { sqlCipher });
    if (
      /\b(?:CryptoJS|SecKeyCreateEncryptedData|CCCrypt|AES\.GCM|ChaChaPoly|subtle\.encrypt|subtle\.decrypt)\b/.test(
        [...native, ...appSources].map(([, input]) => input).join("\n"),
      ) &&
      info[encryptionKey] === false
    )
      throw new Error("Possible app-provided encryption found in source. Review release/encryption.md.");

    const fsRoot = dirname(expoRequire.resolve("expo-file-system/package.json"));
    const legacy = join(fsRoot, "ios/Legacy/FileSystemLegacyModule.swift");
    const fsUses = requiredReasonUses([[relative(mobile, legacy), readText(legacy)]]);
    if (fsUses.has("DiskSpace")) {
      const sdkManifest = readPlist(join(fsRoot, "ios/PrivacyInfo.xcprivacy"));
      const disk = sdkManifest.NSPrivacyAccessedAPITypes.find((entry) => entry.NSPrivacyAccessedAPIType === apiPrefix + "DiskSpace");
      if (!disk?.NSPrivacyAccessedAPITypeReasons.includes("E174.1") || !disk.NSPrivacyAccessedAPITypeReasons.includes("85F4.1")) {
        throw new Error("ExpoFileSystem exposes disk capacity without its reviewed SDK manifest reasons.");
      }
    }
    if (appSources.some(([, input]) => /\b(?:getFreeDiskStorageAsync|getTotalDiskCapacityAsync|availableDiskSpace|totalDiskSpace)\b/.test(input))) {
      checkManifest(manifest, new Map([["DiskSpace", "the app's ExpoFileSystem calls"]]));
    }

    const podSnapshot = join(mobile, "legal/pods.lock.yml");
    const pods = lockedPods(hasPods ? podfile : podSnapshot);
    if (hasPods && dependencyFingerprint(pods) !== dependencyFingerprint(lockedPods(podSnapshot))) {
      throw new Error("The resolved Podfile.lock differs from legal/pods.lock.yml. Review the resolved pods and update the notices inventory.");
    }
    const listed = listedPods(pods, requirements);
    checkSdkReview(listed, requirements);
    for (const { name, version } of listed) {
      const item = requirements.artifacts[name];
      if (!hasPods) {
        if (item.status === "known") console.log(`${knownSdkPoint(name, item)} Its archive was not checked: no pods are installed.`);
        else
          console.log(
            `Apple-listed SDK ${name} ${version}: ${item.status === "missing" ? "the reviewed artifact lacks an SDK manifest and signature" : "reviewed"}.`,
          );
        continue;
      }
      try {
        console.log(inspectSdkArchive(name, item, join(ios, "Pods", item.releaseArchive), temp, run));
      } catch (error) {
        errors.push(error.stderr?.trim() || error.message);
      }
    }
    if (hasPods && readJson(join(ios, "Podfile.properties.json"))["expo.sqlite.useSQLCipher"] === "true") {
      checkEncryption(info, assessment, { sqlCipher: true });
    }

    if (values["ios-dir"] || existsSync(join(ios, "Nibloft/Info.plist"))) {
      const directory = join(ios, "Nibloft");
      const generatedInfo = readPlist(join(directory, "Info.plist"));
      const generatedManifest = readPlist(join(directory, "PrivacyInfo.xcprivacy"));
      const strings = localizedStrings(join(directory, "Supporting"), languages, generatedInfo);
      checkUsageStrings(generatedInfo, strings, languages, permissions);
      checkEncryption(generatedInfo, assessment);
      checkManifest(generatedManifest, uses);
      checkConfiguredManifest(generatedManifest, manifest);
      checkCollectedData(generatedManifest, rows);
      console.log("Generated iOS plists and five localizations match the release evidence.");
    }

    const graph = join(temp, "metro.json");
    run("pnpm", ["exec", "expo", "export", "--platform", "ios", "--no-bytecode", "--max-workers", "2", "--output-dir", join(temp, "export")], {
      NIBLOFT_METRO_GRAPH: graph,
    });
    checkBundleGraph(graph);
    const bundled = readJson(graph)
      .map((file) => packageIdentity(file))
      .filter(Boolean);
    const fingerprint = dependencyFingerprint([...bundled, ...pods]);
    if (!assessment.includes(`<!-- Reviewed dependency fingerprint: ${fingerprint} -->`)) {
      errors.push(
        `The reviewed Metro and CocoaPods dependencies changed. Reassess release/encryption.md and the privacy evidence. Current fingerprint: ${fingerprint}`,
      );
    }
    const noticeDir = join(temp, "notices");
    const source = config.extra?.appSource?.url;
    const sourceUrl = URL.parse(source ?? "");
    if (
      !sourceUrl ||
      !["https:", "http:"].includes(sourceUrl.protocol) ||
      sourceUrl.username ||
      sourceUrl.password ||
      /\/(?:login|signin|sign-in|oauth|sso)(?:\/|$)/i.test(sourceUrl.pathname)
    )
      throw new Error("The About app source must be a public HTTP(S) URL.");
    run(process.execPath, [
      join(root, "scripts/mobile-notices.mjs"),
      "--lockfile",
      join(root, "pnpm-lock.yaml"),
      "--workspace",
      mobile,
      "--inventory",
      join(mobile, "legal/inventory.json"),
      "--podfile-lock",
      hasPods ? podfile : podSnapshot,
      "--source-url",
      source,
      "--out-dir",
      noticeDir,
    ]);
    const generated = readJson(join(noticeDir, "notices.json"));
    checkNotices(generated, [...bundled, ...pods], readText(join(noticeDir, "NOTICE.txt")));
    if (generated.app.source !== source) throw new Error("The generated notices and About app source links differ.");
    if (app) {
      checkEmbeddedConfig(readJson(join(app, "EXConstants.bundle", "app.config")));
      const builtInfo = readPlist(join(app, "Info.plist"));
      const builtManifest = readPlist(join(app, "PrivacyInfo.xcprivacy"));
      checkUsageStrings(builtInfo, localizedStrings(app, languages, builtInfo), languages, permissions);
      checkEncryption(builtInfo, assessment);
      checkManifest(builtManifest, uses);
      checkConfiguredManifest(builtManifest, manifest);
      checkCollectedData(builtManifest, rows);
      if (builtInfo.CFBundleIdentifier !== bundleIdentifier || builtInfo.CFBundleVersion !== config.ios.buildNumber) {
        throw new Error("The .app identifier or build number differs from the Expo release configuration.");
      }
      for (const file of trackedResources) {
        if (!readFileSync(join(app, "NibloftLegal", file)).equals(readFileSync(join(noticeDir, file)))) {
          throw new Error(`Bundled ${file} differs from the current generated notices.`);
        }
      }
    }
    if (values.network) {
      try {
        await checkPublicSource(source);
        console.log("The About app source answered without signing in.");
      } catch (error) {
        errors.push(error.message);
      }
    }
    if (values.final) {
      try {
        checkFinal(notes, rows, requirements, {
          bundle: bundleIdentifier,
          nativeLock: hasPods,
          app,
          sourceArchive: env.NIBLOFT_APP_SOURCE_ARCHIVE_URL && source === new URL(env.NIBLOFT_APP_SOURCE_ARCHIVE_URL).href && config.extra?.appSource?.commit,
        });
      } catch (error) {
        errors.push(error.message);
      }
    }
    if (errors.length) throw new Error(errors.join("\n"));
    const known = listed.filter(({ name }) => requirements.artifacts[name].status === "known").map(({ name }) => name);
    console.log(
      `Release evidence passed for ${new Set(bundled.map(identity)).size} Metro packages and ${pods.length} resolved pod roots${known.length ? `, except for the known point above: ${known.join(", ")}` : ""}.`,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Release check: ${error.stderr?.trim() || error.message}`);
    process.exitCode = 1;
  });
}
