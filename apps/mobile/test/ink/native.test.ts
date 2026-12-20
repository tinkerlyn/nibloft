import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compileSwift, hasSwift, type SwiftOptions } from "./swift";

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
  }, 120_000);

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

describe.skipIf(!hasSwift())("Packed capture (Swift, native PencilKit)", () => {
  it("keeps thin and tapered strokes across zoom without changing ordinary packed ink", () => {
    const output = runSwiftChecks("PackedCaptureTests.swift", ["InkCodec.swift", "InkNib.swift", "FileInkModel.swift", "FileInk.swift", "InkModel.swift"], {
      uikit: ["PencilInk.swift", "InkItems.swift"],
      nativePencilKit: true,
    });
    expect(output).toContain("all checks passed");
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

describe.skipIf(!hasSwift())("PDF outline and Find (Swift, PDFKit on macOS)", () => {
  it("reads nested outlines and finds text across pages like the browser, from the page shown, capped, cancellable, and knows a scan has no text", () => {
    expect(runSwiftChecks("PDFNavigationTests.swift", ["PDFNavigation.swift"])).toContain("all checks passed");
  }, 120_000);
});

it.skipIf(!hasSwift())("fits notebook paper and PDFs to changing pane widths while preserving zoom and pan limits", () => {
  expect(runSwiftChecks("InkPageLayoutTests.swift", ["InkPageLayout.swift"])).toContain("all checks passed");
}, 120_000);
