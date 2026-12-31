import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const module = "modules/shell/ios";

/** What the shell takes from Expo and React Native. */
const expo = `import UIKit
public class AppContext {}
open class ExpoView: UIView {
  public required init(appContext: AppContext? = nil) { super.init(frame: .zero) }
  @available(*, unavailable) public required init?(coder: NSCoder) { fatalError() }
  open func mountChildComponentView(_ childComponentView: UIView, index: Int) {}
  open func unmountChildComponentView(_ childComponentView: UIView, index: Int) {}
}
public final class EventDispatcher {
  public var handler: (([String: Any]) -> Void)?
  public init() {}
  public func callAsFunction(_ payload: [String: Any] = [:]) { handler?(payload) }
}
public final class RCTSurfaceTouchHandler: UIGestureRecognizer {
  public func attach(to view: UIView) { view.addGestureRecognizer(self) }
}
`;

/** UIKit only starts an application that has a bundle identifier. */
const info = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.nibloft.test.top-bar</string>
<key>CFBundleExecutable</key><string>check</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSBackgroundOnly</key><true/>
</dict></plist>
`;

/** The parts of two sources that register the module and the window scene with Expo are left out. */
const expoOnly: Record<string, RegExp> = {
  "NibloftShellModule.swift": /^public final class NibloftShellModule: Module \{[\s\S]*?^\}\n/m,
  "SceneState.swift": /^@objc\(NibloftSceneDelegate\)[\s\S]*/m,
};

/** The shell's sources with UIKit on macOS (Mac Catalyst), so its split view collapses and expands without a simulator. */
it.runIf(process.platform === "darwin")("keeps the top bar and one listener for touches while the window changes width", { timeout: 300_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "nibloft-top-bar-"));
  try {
    const sources = readdirSync(module).filter((name) => name.endsWith(".swift"));
    for (const name of sources) {
      let source = readFileSync(join(module, name), "utf8").replace(/^import (Expo(ModulesCore)?|React)$/gm, "");
      const registration = expoOnly[name];
      if (registration) {
        expect(source).toMatch(registration);
        source = source.replace(registration, "");
      }
      writeFileSync(join(dir, name), source);
    }
    writeFileSync(join(dir, "Expo.swift"), expo);
    writeFileSync(join(dir, "InspectorTests.swift"), readFileSync("test/shell/InspectorTests.swift"));
    // Top-level statements must live in main.swift when compiling several files.
    writeFileSync(join(dir, "main.swift"), readFileSync("test/shell/TopBarTests.swift"));
    const sdk = execFileSync("xcrun", ["--sdk", "macosx", "--show-sdk-path"], { encoding: "utf8" }).trim();
    const support = join(sdk, "System/iOSSupport");
    const contents = join(dir, "Check.app", "Contents");
    mkdirSync(join(contents, "MacOS"), { recursive: true });
    writeFileSync(join(contents, "Info.plist"), info);
    const binary = join(contents, "MacOS", "check");
    execFileSync(
      "xcrun",
      [
        ...["swiftc", "-sdk", sdk, "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-ios26.0-macabi`],
        ...["-Fsystem", join(support, "System/Library/Frameworks"), "-I", join(support, "usr/lib/swift")],
        ...["-L", join(support, "usr/lib/swift"), "-L", join(support, "usr/lib"), "-o", binary],
        ...[...sources, "Expo.swift", "InspectorTests.swift", "main.swift"].map((name) => join(dir, name)),
      ],
      { stdio: "pipe" },
    );
    let output: string;
    try {
      output = execFileSync(binary, { encoding: "utf8", stdio: "pipe", timeout: 60_000 });
    } catch (error) {
      output = String((error as { stdout?: string }).stdout || error);
    }
    expect(output.trim()).toBe("ok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
