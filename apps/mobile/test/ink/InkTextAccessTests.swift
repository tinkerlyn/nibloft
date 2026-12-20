import CoreGraphics
import Foundation

// Who may change texts on a surface view, and how much memory a text view's backing store may take
// (InkTextLayout.swift `InkTextAccess`, `InkTextLayoutEngine.pixelScale`). Run by test/ink/native.test.ts.

var failures = 0
func check(_ condition: Bool, _ message: String) {
  if !condition {
    failures += 1
    print("FAIL: \(message)")
  }
}

// A Notebook sheet (texts not editable): no editing, no Text mode, whatever else is on.
check(!InkTextAccess.editable(readOnly: false, textsEditable: false), "a Notebook sheet's texts are read-only")
check(!InkTextAccess.mode(textMode: true, readOnly: false, textsEditable: false), "no Text mode on a Notebook sheet")
// A Whiteboard: editable unless the page is read-only; Text mode only while asked for.
check(InkTextAccess.editable(readOnly: false, textsEditable: true), "a Whiteboard's texts are editable")
check(!InkTextAccess.editable(readOnly: true, textsEditable: true), "a read-only Whiteboard's texts are not")
check(InkTextAccess.mode(textMode: true, readOnly: false, textsEditable: true), "Text mode on a Whiteboard")
check(!InkTextAccess.mode(textMode: false, readOnly: false, textsEditable: true), "Text mode off when not asked")
check(!InkTextAccess.mode(textMode: true, readOnly: true, textsEditable: true), "no Text mode on a read-only page")

// Off screen: one pixel per unit. On screen: sharp at the zoom, within the cap along the longer side.
check(InkTextLayoutEngine.pixelScale(side: 500, screenScale: 2, cameraScale: 8, visible: false) == 1, "off screen costs least")
check(InkTextLayoutEngine.pixelScale(side: 100, screenScale: 2, cameraScale: 1.5, visible: true) == 3, "sharp at the zoom")
let capped = InkTextLayoutEngine.pixelScale(side: 1000, screenScale: 2, cameraScale: 10, visible: true)
check(capped * 1000 <= InkTextLayoutEngine.maxPixelSide + 0.001, "capped at \(InkTextLayoutEngine.maxPixelSide) pixels a side")
check(InkTextLayoutEngine.pixelScale(side: 100_000, screenScale: 2, cameraScale: 1, visible: true) == 1, "never below one pixel per unit")

if failures > 0 {
  print("\(failures) checks failed")
  exit(1)
}
print("all checks passed")
