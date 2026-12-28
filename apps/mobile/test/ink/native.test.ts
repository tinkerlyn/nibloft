import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compileSwift, hasSwift, type SwiftOptions } from "./swift";

// Each case compiles Swift, which takes minutes when several test suites run on the machine at once: hence the long limits.
function runSwiftChecks(test: string, sources: readonly string[], options: SwiftOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ink-swift-"));
  try {
    const binary = compileSwift(dir, test, sources, options);
    return execFileSync(binary, { encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!hasSwift())("InkModel (Swift)", () => {
  it("keeps the painted width of new PDF strokes through clipping, replay and zoom", () => {
    const output = runSwiftChecks("FileInkTests.swift", ["InkCodec.swift", "InkModel.swift", "FileInkModel.swift", "FileInk.swift", "InkNib.swift"], {
      uikit: ["PencilInk.swift", "InkItems.swift"],
      nativePencilKit: true,
    });
    expect(output).toContain("all checks passed");
  }, 300_000);

  it("keeps ink through erase, undo and redo, binds a waiting undo to its stroke, undoes a partly refused erase per annotation and clips captured File strokes to the page", () => {
    expect(runSwiftChecks("InkModelTests.swift", ["InkCodec.swift", "FileInkModel.swift", "InkModel.swift"])).toContain("all checks passed");
  }, 300_000);
});

describe.skipIf(!hasSwift())("InkViewModel (Swift)", () => {
  it("runs an undo that waited through a cancelled touch, keeps redo parts per annotation, sends unconfirmed commits again when leaving the screen and takes back a refused erase", () => {
    expect(runSwiftChecks("InkViewModelTests.swift", ["InkCodec.swift", "FileInkModel.swift", "InkModel.swift", "InkViewModel.swift"])).toContain(
      "all checks passed",
    );
  }, 300_000);
});

describe.skipIf(!hasSwift())("Packed capture (Swift, native PencilKit)", () => {
  it("keeps thin and tapered strokes across zoom without changing ordinary packed ink", () => {
    const output = runSwiftChecks("PackedCaptureTests.swift", ["InkCodec.swift", "InkNib.swift", "FileInkModel.swift", "FileInk.swift", "InkModel.swift"], {
      uikit: ["PencilInk.swift", "InkItems.swift"],
      nativePencilKit: true,
    });
    expect(output).toContain("all checks passed");
  }, 300_000);
});

describe.skipIf(!hasSwift())("InkCanvas (Swift, PencilKit stand-ins)", () => {
  it("keeps every fast stroke, reads new ink and erases from the drawing, never lets an empty or cancelled gesture decide a stroke's camera, tool or an erase, and draws only with a projection", () => {
    const output = runSwiftChecks("InkCanvasTests.swift", ["InkCodec.swift", "FileInkModel.swift", "InkModel.swift"], {
      uikit: ["InkCanvas.swift", "InkItems.swift"],
      stubs: ["PencilKitStubs.swift"],
    });
    expect(output).toContain("all checks passed");
  }, 300_000);
});

describe.skipIf(!hasSwift())("PDF outline and Find (Swift, PDFKit on macOS)", () => {
  it("reads nested outlines and finds text across pages like the browser, from the page shown, capped, cancellable, and knows a scan has no text", () => {
    expect(runSwiftChecks("PDFNavigationTests.swift", ["PDFNavigation.swift"])).toContain("all checks passed");
  }, 300_000);
});

it.skipIf(!hasSwift())("fits notebook paper and PDFs to changing pane widths while preserving zoom and pan limits", () => {
  expect(runSwiftChecks("InkPageLayoutTests.swift", ["InkPageLayout.swift"])).toContain("all checks passed");
}, 300_000);

/** The iOS simulator SDK, when Xcode has one: the module's UIKit views are type-checked against it without an app build. */
function iosSdk() {
  if (!hasSwift()) return undefined;
  try {
    return execFileSync("xcrun", ["--sdk", "iphonesimulator", "--show-sdk-version"], { encoding: "utf8" }).trim() || undefined;
  } catch {
    return undefined;
  }
}

it.skipIf(!iosSdk())("type-checks every study-ink Swift file but the module definition against the iOS SDK", () => {
  const root = join(import.meta.dirname, "..", "..");
  const ios = join(root, "modules/study-ink/ios");
  const dir = mkdtempSync(join(tmpdir(), "ink-ios-"));
  try {
    const files = readdirSync(ios)
      .filter((name) => name.endsWith(".swift") && name !== "StudyInkModule.swift")
      .map((name) => {
        // ExpoModulesCore is not built here: its few uses are stood in by ExpoModulesStubs.swift.
        const copy = join(dir, name);
        writeFileSync(copy, readFileSync(join(ios, name), "utf8").replace(/^import ExpoModulesCore$/m, ""));
        return copy;
      });
    const major = iosSdk()!.split(".")[0];
    execFileSync(
      "xcrun",
      ["swiftc", "-typecheck", "-sdk", execFileSync("xcrun", ["--sdk", "iphonesimulator", "--show-sdk-path"], { encoding: "utf8" }).trim(), "-target", `arm64-apple-ios${major}.0-simulator`, "-swift-version", "5", ...files, join(root, "test/ink/ExpoModulesStubs.swift")],
      { stdio: "pipe" },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 300_000);

it.skipIf(!hasSwift())("keeps Notebook texts read-only (VoiceOver's actions included) and caps a text view's backing store", () => {
  expect(runSwiftChecks("InkTextAccessTests.swift", ["InkTextLayout.swift"])).toContain("all checks passed");
}, 300_000);
