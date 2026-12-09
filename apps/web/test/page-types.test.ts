import { describe, expect, it } from "vitest";
import { t, type FileBody } from "@nibloft/shared";
import { ApiError, creationError } from "../src/lib/api";
import { fileFailureMessage, isFileBody } from "../src/page-types/fileBody";
import { leavesFocus } from "../src/page-types/focus";
import { canDuplicateTypes, hasDocumentBody, hasTypedBody } from "../src/page-types/type";

describe("page body dispatch", () => {
  it.each(["page", "row"] as const)("treats a legacy %s as a Document", (kind) => {
    for (const pageType of [undefined, null, "document"]) {
      expect(hasDocumentBody({ kind, pageType })).toBe(true);
      expect(hasTypedBody({ kind, pageType })).toBe(false);
    }
  });

  it.each(["file", "notebook", "whiteboard", "future-format", ""])("keeps the explicit type %j out of the Document editor", (pageType) => {
    for (const kind of ["page", "row"] as const) {
      expect(hasDocumentBody({ kind, pageType })).toBe(false);
      expect(hasTypedBody({ kind, pageType })).toBe(true);
    }
  });

  it.each(["database", "block"] as const)("preserves the structural path for a %s", (kind) => {
    expect(hasDocumentBody({ kind, pageType: null })).toBe(false);
    expect(hasTypedBody({ kind, pageType: null })).toBe(false);
  });
});

describe("leaving a File page's focus mode", () => {
  it("leaves on an Escape nothing else used", () => {
    expect(leavesFocus({ key: "Escape", defaultPrevented: false }, false)).toBe(true);
  });

  it("lets the reader's find bar, popovers and selection, then menus and dialogs, take Escape first", () => {
    expect(leavesFocus({ key: "Escape", defaultPrevented: true }, false)).toBe(false);
    expect(leavesFocus({ key: "Escape", defaultPrevented: false }, true)).toBe(false);
    expect(leavesFocus({ key: "Enter", defaultPrevented: false }, false)).toBe(false);
  });
});

describe("a File page that can't show its PDF", () => {
  const body: FileBody = {
    pageType: "file",
    schemaVersion: 1,
    revision: 1,
    attachmentId: "a",
    filename: "a.pdf",
    mimeType: "application/pdf",
    size: 1,
    sha256: "0".repeat(64),
    actions: ["download"],
  };

  it("says the original is missing for an empty action set or a broken body", () => {
    expect(fileFailureMessage({ offline: false, error: null, body: { ...body, actions: [] } })).toBe("pageType.originalUnavailable");
    const broken = new ApiError(409, "file_body_unavailable", "The file for this page is unavailable.");
    expect(fileFailureMessage({ offline: false, error: broken })).toBe("pageType.originalUnavailable");
  });

  it("tells apart offline, no access and other failures", () => {
    expect(fileFailureMessage({ offline: true, error: new ApiError(0, "offline", "") })).toBe("offline.unavailable");
    expect(fileFailureMessage({ offline: false, error: new ApiError(404, "not_found", "") })).toBe("reader.notFound");
    expect(fileFailureMessage({ offline: false, error: new ApiError(500, "internal", "") })).toBe("reader.loadFailed");
    expect(isFileBody(body)).toBe(true);
    expect(isFileBody({ ...body, schemaVersion: 2 } as unknown as FileBody)).toBe(false);
  });
});

describe("File creation errors", () => {
  const message = (code: string, status = 409, server = "Server text") => creationError(new ApiError(status, code, server)).message;

  it("keeps the server's reason for a refused PDF, with a translated fallback", () => {
    expect(message("invalid_pdf", 422, "Password-protected or encrypted PDFs are unsupported.")).toBe("Password-protected or encrypted PDFs are unsupported.");
    expect(message("invalid_pdf", 422, "")).toBe(t("typedCreate.invalidPdf"));
  });

  it("explains a typed parent, a synced space, a missing original and a busy validator", () => {
    expect(message("page_type_leaf")).toBe(t("error.pageTypeLeaf"));
    expect(message("page_type_space_synced")).toBe(t("error.pageTypeSpaceSynced"));
    expect(message("file_body_unavailable")).toBe(t("error.fileBodyUnavailable"));
    expect(message("pdf_validation_unavailable", 503)).toBe(t("error.filePageParserUnavailable"));
  });

  it("maps the switch, the key and the type checks to their own messages", () => {
    expect(message("page_type_disabled")).toBe(t("typedCreate.disabled"));
    expect(message("unsupported_page_type")).toBe(t("typedCreate.disabled"));
    expect(message("idempotency_key_reused")).toBe(t("typedCreate.keyReused"));
    expect(message("unsupported_file_type", 415)).toBe(t("typedCreate.notPdf"));
    expect(message("not_found", 404)).toBe(t("typedCreate.noAccess"));
    expect(message("locked", 423, "This page is locked.")).toBe("This page is locked.");
    expect(message("error", 502, "")).toBe(t("common.errorStatus", { status: 502 }));
  });
});

describe("duplicating rows", () => {
  it("offers a copy of File rows only while File creation is on", () => {
    const rows = [{ pageType: "document" }, { pageType: "file" }, {}];
    expect(canDuplicateTypes(rows, ["document", "file"])).toBe(true);
    expect(canDuplicateTypes(rows, ["document"])).toBe(false);
    expect(canDuplicateTypes([{ pageType: null }, { pageType: "document" }], ["document"])).toBe(true);
  });
});
