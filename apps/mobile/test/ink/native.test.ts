import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** The native ink model, view model and canvas (against PencilKit stand-ins): compile them with their checks wherever swiftc exists. */
function hasSwift() {
  if (process.platform !== "darwin") return false;
  try {
    execFileSync("xcrun", ["--find", "swiftc"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Compiles the checks in `test` with the module's plain Swift `sources` and runs them. `uikit` sources are compiled
 * unchanged but for their UIKit and PencilKit imports, against the stand-ins in the test's `stubs`.
 */
function runSwiftChecks(test: string, sources: readonly string[], { uikit = [], stubs = [] }: { uikit?: readonly string[]; stubs?: readonly string[] } = {}) {
  const root = join(import.meta.dirname, "..", "..");
  const dir = mkdtempSync(join(tmpdir(), "ink-swift-"));
  try {
    const binary = join(dir, "checks");
    // Top-level statements must live in main.swift when compiling several files.
    const main = join(dir, "main.swift");
    copyFileSync(join(root, "test/ink", test), main);
    const files = sources.map((source) => join(root, "modules/study-ink/ios", source));
    for (const source of uikit) {
      const text = readFileSync(join(root, "modules/study-ink/ios", source), "utf8");
      const plain = text.replace(/^import PencilKit$/m, "import CoreGraphics").replace(/^import UIKit$/m, "import Foundation");
      if (/^import (?!CoreGraphics$|Foundation$)/m.test(plain)) throw new Error(`${source} imports more than UIKit and PencilKit`);
      const copy = join(dir, source);
      writeFileSync(copy, plain);
      files.push(copy);
    }
    files.push(...stubs.map((stub) => join(root, "test/ink", stub)));
    execFileSync("xcrun", ["swiftc", "-O", "-o", binary, ...files, main], { stdio: "pipe" });
    return execFileSync(binary, { encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!hasSwift())("InkModel (Swift)", () => {
  it("keeps ink through erase, undo and redo, binds a waiting undo to its stroke, undoes a partly refused erase per annotation and clips captured File strokes to the page", () => {
    expect(runSwiftChecks("InkModelTests.swift", ["InkCodec.swift", "FileInkModel.swift", "InkModel.swift"])).toContain("all checks passed");
  }, 120_000);
});

describe.skipIf(!hasSwift())("InkViewModel (Swift)", () => {
  it("runs an undo that waited through a cancelled touch, keeps redo parts per annotation, sends unconfirmed commits again when leaving the screen and takes back a refused erase", () => {
    expect(runSwiftChecks("InkViewModelTests.swift", ["InkCodec.swift", "FileInkModel.swift", "InkModel.swift", "InkViewModel.swift"])).toContain(
      "all checks passed",
    );
  }, 120_000);
});

describe.skipIf(!hasSwift())("InkCanvas (Swift, PencilKit stand-ins)", () => {
  it("keeps every fast stroke, reads new ink and erases from the drawing, never lets an empty or cancelled gesture decide a stroke's camera, tool or an erase, and draws only with a projection", () => {
    const output = runSwiftChecks("InkCanvasTests.swift", ["InkCodec.swift", "FileInkModel.swift", "InkModel.swift"], {
      uikit: ["InkCanvas.swift", "InkItems.swift"],
      stubs: ["PencilKitStubs.swift"],
    });
    expect(output).toContain("all checks passed");
  }, 120_000);
});
