import { expect, it } from "vitest";
import { importErrorKey } from "../../src/import/messages";
import { fileExtensions, fileSelectionError } from "../../src/import/sources";
import { LOCALES, tIn } from "../../src/reuse/i18n";

const selection = (...names: string[]) => fileSelectionError(names.map((name) => ({ name })));

it("offers the system JSON file type but accepts only one exported surface file by its full suffix", () => {
  expect(fileExtensions).toContain("json");
  expect(selection("course.zip")).toBeUndefined();
  expect(selection("lecture.NIBLOFT-SURFACE.JSON")).toBeUndefined();
  expect(selection("lecture.json")).toBe("fileImport.error.json");
  expect(selection("lecture.nibloft-surface.backup.json")).toBe("fileImport.error.json");
  expect(selection("lecture.nibloft-surface.json", "notes.md")).toBe("fileImport.error.surfaceBatch");
  expect(selection("notes.md", "records.csv", "file.pdf")).toBeUndefined();
});

it.each(LOCALES)("localizes refusals and recognizes older servers in %s", (locale) => {
  const legacy = tIn(locale, "error.surfaceImportUnavailable");
  expect(importErrorKey(undefined, legacy)).toBe("error.surfaceImportUnavailable");
  expect(importErrorKey("invalid_input", legacy)).toBe("error.surfaceImportUnavailable");
  expect(importErrorKey("invalid_input", "unrecognized server detail")).toBe("error.invalidInput");
  expect(importErrorKey("storage_limit")).toBe("policy.storageLimit");
  expect(importErrorKey("storage_limit", "server text", "later_limit")).toBe("policy.storageLimit");
  expect(importErrorKey("storage_limit", "server text", "reserved_for_members")).toBe("policy.storage.reservedForMembers");
  expect(importErrorKey("too_large", "server text", "reserved_for_members")).toBe("mobileImport.serverLimit");
  expect(importErrorKey("unsupported_surface_version")).toBe("fileImport.error.surfaceVersion");
  expect(importErrorKey("unsupported_surface_layout")).toBe("fileImport.error.surfaceLayout");
});
