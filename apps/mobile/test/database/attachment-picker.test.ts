import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

function catalystSdk() {
  if (process.platform !== "darwin") return undefined;
  try {
    return execFileSync("xcrun", ["--show-sdk-path", "--sdk", "macosx"], { encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
}

const sdk = catalystSdk();

it.runIf(sdk)("settles the Files and Photos pickers once when their sheet is dismissed with a tap outside", { timeout: 120_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "nibloft-attachment-picker-"));
  try {
    const binary = join(dir, "check");
    const frameworks = join(sdk!, "System/iOSSupport/System/Library/Frameworks");
    execFileSync(
      "xcrun",
      [
        "swiftc",
        "-target",
        "arm64-apple-ios17.0-macabi",
        "-sdk",
        sdk!,
        "-Fsystem",
        frameworks,
        "modules/connection-keychain/ios/AttachmentFiles.swift",
        "modules/connection-keychain/ios/CoverFiles.swift",
        "modules/connection-keychain/ios/ImportFiles.swift",
        "test/database/AttachmentPickerTests.swift",
        "-o",
        binary,
      ],
      { stdio: "pipe" },
    );
    expect(execFileSync(binary, { encoding: "utf8" }).trim()).toBe("ok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
