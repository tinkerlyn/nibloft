import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function hasSwift() {
  if (process.platform !== "darwin") return false;
  try {
    execFileSync("xcrun", ["--find", "swiftc"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export type SwiftOptions = { uikit?: readonly string[]; stubs?: readonly string[]; nativePencilKit?: boolean };

/**
 * Compiles the checks in `test` with the module's plain Swift `sources`. `uikit` sources are compiled
 * unchanged but for their UIKit and PencilKit imports, using the test's stand-ins by default.
 * Native PencilKit checks keep PencilKit and substitute AppKit for UIKit on macOS.
 */
export function compileSwift(dir: string, test: string, sources: readonly string[], { uikit = [], stubs = [], nativePencilKit = false }: SwiftOptions = {}) {
  const root = join(import.meta.dirname, "..", "..");
  const binary = join(dir, "checks");
  // Top-level statements must live in main.swift when compiling several files.
  const main = join(dir, "main.swift");
  copyFileSync(join(root, "test/ink", test), main);
  const files = sources.map((source) => join(root, "modules/study-ink/ios", source));
  for (const source of uikit) {
    const text = readFileSync(join(root, "modules/study-ink/ios", source), "utf8");
    const plain = nativePencilKit
      ? text.replace(/^import UIKit$/m, "import AppKit")
      : text.replace(/^import PencilKit$/m, "import CoreGraphics").replace(/^import UIKit$/m, "import Foundation");
    if (!nativePencilKit && /^import (?!CoreGraphics$|Foundation$)/m.test(plain)) throw new Error(`${source} imports more than UIKit and PencilKit`);
    const copy = join(dir, source);
    writeFileSync(copy, plain);
    files.push(copy);
  }
  files.push(...stubs.map((stub) => join(root, "test/ink", stub)));
  execFileSync("xcrun", ["swiftc", "-O", "-o", binary, ...files, main], { stdio: "pipe" });
  return binary;
}
