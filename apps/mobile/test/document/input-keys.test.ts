import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const module = "modules/document-input/ios";

/** What the view takes from Expo. */
const expo = `import UIKit
public class AppContext {}
public class ExpoView: UIView {
  public required init(appContext: AppContext? = nil) { super.init(frame: .zero) }
  @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }
}
public final class EventDispatcher {
  public var handler: (([String: Any]) -> Void)?
  public init() {}
  public func callAsFunction(_ payload: [String: Any]) { handler?(payload) }
}
`;

/** The module's sources with UIKit on macOS (Mac Catalyst), so its text view and queue run without a simulator. */
it.runIf(process.platform === "darwin")("keeps every key the keyboard finishes while the view moves its own caret", { timeout: 120_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "nibloft-input-keys-"));
  try {
    const sources = readdirSync(module).filter((name) => name.endsWith(".swift") && name !== "DocumentInputModule.swift");
    for (const name of sources) writeFileSync(join(dir, name), readFileSync(join(module, name), "utf8").replace(/^import ExpoModulesCore$/m, ""));
    writeFileSync(join(dir, "Expo.swift"), expo);
    // Top-level statements must live in main.swift when compiling several files.
    writeFileSync(join(dir, "main.swift"), readFileSync("test/document/InputKeysTests.swift"));
    const sdk = execFileSync("xcrun", ["--sdk", "macosx", "--show-sdk-path"], { encoding: "utf8" }).trim();
    const support = join(sdk, "System/iOSSupport");
    const binary = join(dir, "check");
    execFileSync(
      "xcrun",
      [
        ...["swiftc", "-sdk", sdk, "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-ios26.0-macabi`],
        ...["-Fsystem", join(support, "System/Library/Frameworks"), "-I", join(support, "usr/lib/swift")],
        ...["-L", join(support, "usr/lib/swift"), "-L", join(support, "usr/lib"), "-o", binary],
        ...[...sources, "Expo.swift", "main.swift"].map((name) => join(dir, name)),
      ],
      { stdio: "pipe" },
    );
    let output: string;
    try {
      output = execFileSync(binary, { encoding: "utf8", stdio: "pipe" });
    } catch (error) {
      output = String((error as { stdout?: string }).stdout ?? error);
    }
    expect(output.trim()).toBe("ok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
