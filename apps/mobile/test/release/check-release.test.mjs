import { removeTestTempDirSync } from "../../../../scripts/test-temp.mjs";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  checkCollectedData,
  checkEmbeddedConfig,
  checkEncryption,
  checkFinal,
  checkManifest,
  checkNotices,
  checkPublicSource,
  checkSdkArchive,
  checkSdkReview,
  checkUsageStrings,
  checkWorksheetCoverage,
  dependencyFingerprint,
  listedPods,
  packageIdentity,
  parsePrivacyWorksheet,
  permissionUses,
  requiredReasonUses,
} from "../../scripts/check-release.mjs";

const worksheet = `
| Group | Type | App | Relay | Evidence | Linked | Tracking | Manifest type |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Contact Info | Email Address | Yes | No | App Functionality. Account access. | Yes, account | No | EmailAddress |
| Diagnostics | Crash Data | No | No | **To confirm.** Are crash logs retained? | To confirm | No | — |
`;

const emptyManifest = () => ({
  NSPrivacyTracking: false,
  NSPrivacyTrackingDomains: [],
  NSPrivacyAccessedAPITypes: [],
  NSPrivacyCollectedDataTypes: [],
});

describe("release privacy manifest and worksheet", () => {
  it("finds required-reason APIs in native code and ignores comments and PencilKit stroke dates", () => {
    const uses = requiredReasonUses([
      ["Storage.swift", "let x = stat(path, &out); let date = drawing.path.creationDate"],
      ["Clock.mm", "/* activeInputModes */ return mach_absolute_time();"],
      ["Disk.swift", "let volume = values.volumeAvailableCapacityForImportantUsage"],
      ["Shell.swift", "UserDefaults.standard.set(value, forKey: key)"],
    ]);
    expect([...uses]).toEqual([
      ["FileTimestamp", "Storage.swift"],
      ["SystemBootTime", "Clock.mm"],
      ["DiskSpace", "Disk.swift"],
      ["UserDefaults", "Shell.swift"],
    ]);
  });

  it("fails when a native API category or its approved reason is missing", () => {
    const uses = requiredReasonUses([["Cache.swift", "stat(path, &out)"]]);
    const manifest = emptyManifest();
    expect(() => checkManifest(manifest, uses)).toThrow("FileTimestamp with C617.1 for Cache.swift");
    manifest.NSPrivacyAccessedAPITypes.push({
      NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryFileTimestamp",
      NSPrivacyAccessedAPITypeReasons: ["DDA9.1"],
    });
    expect(() => checkManifest(manifest, uses)).toThrow("FileTimestamp with C617.1");
    manifest.NSPrivacyAccessedAPITypes[0].NSPrivacyAccessedAPITypeReasons = ["C617.1"];
    expect(() => checkManifest(manifest, uses)).not.toThrow();
  });

  it("fails if tracking is enabled or a domain is declared", () => {
    expect(() => checkManifest({ ...emptyManifest(), NSPrivacyTracking: true }, new Map())).toThrow("declare no tracking");
    expect(() => checkManifest({ ...emptyManifest(), NSPrivacyTrackingDomains: ["app.nibloft.com"] }, new Map())).toThrow("no tracking domains");
  });

  it("parses review status and rejects malformed rows", () => {
    expect(parsePrivacyWorksheet(worksheet)).toMatchObject([
      { type: "Email Address", manifestType: "EmailAddress", linked: "Yes, account", pending: false },
      { type: "Crash Data", manifestType: "—", pending: true },
    ]);
    expect(() => parsePrivacyWorksheet(worksheet.replace(" | EmailAddress", ""))).toThrow("Incomplete privacy worksheet row");
  });

  it("fails when an App Store data type is absent or repeated in the worksheet", () => {
    const rows = parsePrivacyWorksheet(worksheet);
    expect(() => checkWorksheetCoverage(rows, ["Email Address", "Crash Data"])).not.toThrow();
    expect(() => checkWorksheetCoverage(rows, ["Email Address", "Crash Data", "Device ID"])).toThrow("Missing rows: Device ID");
    expect(() => checkWorksheetCoverage([...rows, rows[0]], ["Email Address", "Crash Data"])).toThrow("cover each App Store data type once");
  });

  it("fails when a verified worksheet row is absent from the app manifest", () => {
    const rows = parsePrivacyWorksheet(worksheet);
    const manifest = emptyManifest();
    expect(() => checkCollectedData(manifest, rows)).toThrow("differs from the privacy worksheet");
    manifest.NSPrivacyCollectedDataTypes.push({
      NSPrivacyCollectedDataType: "NSPrivacyCollectedDataTypeEmailAddress",
      NSPrivacyCollectedDataTypeLinked: true,
      NSPrivacyCollectedDataTypeTracking: false,
      NSPrivacyCollectedDataTypePurposes: ["NSPrivacyCollectedDataTypePurposeAppFunctionality"],
    });
    const [entry] = manifest.NSPrivacyCollectedDataTypes;
    manifest.NSPrivacyCollectedDataTypes[0] = Object.assign(Object.create(null), entry);
    expect(() => checkCollectedData(manifest, rows)).not.toThrow();
  });
});

describe("release permissions and encryption", () => {
  const localNetwork = "NSLocalNetworkUsageDescription";
  const uses = permissionUses([["SignIn.tsx", "enter(await connectServer(userAddress))"]]);

  it("reports a missing permission usage string and its call site", () => {
    expect(() => checkUsageStrings({}, {}, ["en"], uses)).toThrow(`${localNetwork} usage string for SignIn.tsx`);
  });

  it("reports a missing translation and accepts complete strings", () => {
    const en = { [localNetwork]: "Connect to the server you enter." };
    expect(() => checkUsageStrings(en, { en }, ["en", "de"], uses)).toThrow(`${localNetwork} usage string in de`);
    expect(() => checkUsageStrings(en, { en, de: { [localNetwork]: "Mit dem angegebenen Server verbinden." } }, ["en", "de"], uses)).not.toThrow();
  });

  it("requires a real boolean matching the documented determination", () => {
    const assessment = "**`ITSAppUsesNonExemptEncryption` = `false`.**";
    for (const value of [true, "false", undefined]) {
      expect(() => checkEncryption({ ITSAppUsesNonExemptEncryption: value }, assessment)).toThrow("does not match");
    }
    expect(() => checkEncryption({ ITSAppUsesNonExemptEncryption: false }, assessment, { sqlCipher: true })).toThrow("SQLCipher is enabled");
    expect(() => checkEncryption({ ITSAppUsesNonExemptEncryption: false }, assessment)).not.toThrow();
  });
});

describe("release notices and dependency identity", () => {
  const pkg = { kind: "npm", name: "@nibloft/fixture", version: "1.0.0" };
  const copied = { kind: "copied-code", name: "Unicode CLDR locale data", version: "49", notices: [{ text: "Unicode, Inc." }] };
  const legal = { app: { attribution: "Based on Nootion by Boris Tronquoy." }, components: [pkg, copied] };
  const projectNotice = "Nootion: Copyright (C) 2026 Boris Tronquoy.";

  it("identifies scoped Metro modules by their package metadata", () => {
    const dir = mkdtempSync(join(tmpdir(), "nibloft-release-test-"));
    try {
      const fixture = join(dir, "node_modules/@nibloft/fixture");
      mkdirSync(fixture, { recursive: true });
      writeFileSync(join(fixture, "package.json"), JSON.stringify(pkg));
      expect(packageIdentity(join(fixture, "lib/index.js"), dir)).toEqual(pkg);
      expect(packageIdentity(join(dir, "apps/mobile/index.js"), dir)).toBeUndefined();
    } finally {
      removeTestTempDirSync(dir);
    }
  });

  it("fingerprints dependency changes, independent of order and duplicate files", () => {
    expect(dependencyFingerprint([pkg, copied])).toBe(dependencyFingerprint([copied, pkg, pkg]));
    expect(dependencyFingerprint([pkg])).not.toBe(dependencyFingerprint([{ ...pkg, version: "2.0.0" }]));
  });

  it("fails for a missing bundled dependency or attribution", () => {
    expect(() => checkNotices(legal, [{ ...pkg, version: "2.0.0" }], projectNotice)).toThrow("missing from the generated notices");
    expect(() => checkNotices(legal, [pkg], "")).toThrow("attribution for Nootion is missing");
    expect(() => checkNotices({ ...legal, components: [pkg] }, [pkg], projectNotice)).toThrow("Unicode CLDR data is missing");
    expect(() => checkNotices(legal, [pkg], projectNotice)).not.toThrow();
  });
});

describe("release SDK requirements, source availability and final mode", () => {
  const hermes = { name: "hermes-engine", version: "1.0.0" };
  const sdk = { listed: ["hermes"], aliases: { "hermes-engine": "hermes" }, artifacts: {} };

  it("maps Apple SDK names to pods and fails when the review is missing or stale", () => {
    expect(listedPods([hermes, { name: "React-Core" }], sdk)).toEqual([hermes]);
    expect(() => checkSdkReview([hermes], sdk)).toThrow("hermes-engine 1.0.0 needs its own manifest");
    expect(() => checkSdkReview([], { ...sdk, artifacts: { "hermes-engine": hermes } })).toThrow("no matching resolved pod");
  });

  it("requires a device slice manifest and upstream XCFramework signature", () => {
    const item = { ...hermes, xcframework: "hermes.xcframework", deviceFramework: "ios-arm64/hermes.framework" };
    const framework = "hermes.xcframework/ios-arm64/hermes.framework";
    const files = new Set([`${framework}/Info.plist`]);
    expect(() => checkSdkArchive(hermes.name, item, files)).toThrow("missing its own PrivacyInfo.xcprivacy and the XCFramework publisher signature");
    files.add(`${framework}/PrivacyInfo.xcprivacy`);
    expect(() => checkSdkArchive(hermes.name, item, files)).toThrow("missing the XCFramework publisher signature");
    files.add("hermes.xcframework/_CodeSignature/CodeResources");
    expect(() => checkSdkArchive(hermes.name, item, files)).not.toThrow();
  });

  it("requires an unauthenticated response and rejects redirects to sign-in", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "/download" } }))
      .mockResolvedValueOnce(new Response("public", { status: 200 }));
    await expect(checkPublicSource("https://app.nibloft.com/source", fetcher)).resolves.toBeUndefined();
    expect(fetcher.mock.calls[1][0].pathname).toBe("/download");
    await expect(checkPublicSource("https://app.nibloft.com/source", async () => new Response(null, { status: 401 }))).rejects.toThrow("HTTP 401");
    await expect(
      checkPublicSource("https://app.nibloft.com/source", async () => new Response(null, { status: 302, headers: { location: "/login?return=source" } })),
    ).rejects.toThrow("redirects to sign-in");
  });

  it("fails final mode for placeholders, unresolved rows and known missing artifacts", () => {
    const rows = parsePrivacyWorksheet(worksheet);
    expect(() => checkFinal("Review with <HOSTED_REVIEW_ACCOUNT>.", rows, { ...sdk, artifacts: { "hermes-engine": { status: "missing" } } })).toThrow(
      /<HOSTED_REVIEW_ACCOUNT>.*confirm Crash Data.*resolve hermes-engine SDK evidence.*Release \.app/,
    );
    expect(() =>
      checkFinal("Credentials supplied in App Store Connect.", [], sdk, {
        bundle: "dev.nibloft.ipad.fixture",
        nativeLock: true,
        app: true,
        sourceArchive: true,
      }),
    ).not.toThrow();
  });
});

describe("the configuration a Release app embeds", () => {
  it("passes an app built without a check build's variables", () => {
    expect(() => checkEmbeddedConfig({ name: "Nibloft", extra: { appSource: { url: "https://example.org/source" } } })).not.toThrow();
    expect(() => checkEmbeddedConfig({ name: "Nibloft" })).not.toThrow();
  });

  it("fails an app that embeds the editor check's switch or the input's timing samples", () => {
    expect(() => checkEmbeddedConfig({ extra: { documentEditorCheck: true } })).toThrow(/carries documentEditorCheck:/);
    expect(() => checkEmbeddedConfig({ extra: { documentInputPrototype: true } })).toThrow(/carries documentInputPrototype:/);
    expect(() => checkEmbeddedConfig({ extra: { documentEditorCheck: "true", documentInputPrototype: 1 } })).toThrow(
      /carries documentEditorCheck and documentInputPrototype/,
    );
  });

  it("fails an app without an embedded configuration", () => {
    expect(() => checkEmbeddedConfig(undefined)).toThrow(/no embedded Expo configuration/);
  });
});
