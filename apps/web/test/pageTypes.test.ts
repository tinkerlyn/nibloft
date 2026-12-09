import { describe, expect, it } from "vitest";
import { hasDocumentBody } from "@nibloft/shared";

describe("hasDocumentBody", () => {
  it("opens the editor for Documents, including payloads cached before page types existed", () => {
    expect(hasDocumentBody({ kind: "page", pageType: "document" })).toBe(true);
    expect(hasDocumentBody({ kind: "row", pageType: "document" })).toBe(true);
    // The offline copy of an API answer saved by an older server has no pageType.
    expect(hasDocumentBody({ kind: "page" })).toBe(true);
    expect(hasDocumentBody({ kind: "row" })).toBe(true);
  });

  it("never for typed, unknown or structural pages", () => {
    for (const pageType of ["file", "notebook", "whiteboard", "future-format", ""]) expect(hasDocumentBody({ kind: "page", pageType })).toBe(false);
    expect(hasDocumentBody({ kind: "database", pageType: null })).toBe(false);
    expect(hasDocumentBody({ kind: "block", pageType: null })).toBe(false);
  });
});
