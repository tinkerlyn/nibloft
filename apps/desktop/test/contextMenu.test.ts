import { describe, expect, it } from "vitest";

import { MAIN_STRINGS } from "../src/i18n/main.js";
import { contextMenuItems, type ContextItem } from "../src/window/contextMenuItems.js";

const flags = { canUndo: true, canRedo: true, canCut: true, canCopy: true, canPaste: true, canDelete: true, canSelectAll: true, canEditRichly: true };
const base = {
  x: 10,
  y: 20,
  linkURL: "",
  srcURL: "",
  mediaType: "none" as const,
  hasImageContents: false,
  isEditable: false,
  selectionText: "",
  misspelledWord: "",
  dictionarySuggestions: [] as string[],
  editFlags: flags,
};
const s = MAIN_STRINGS.en;
const labels = (items: ContextItem[]) => items.map((i) => (i.kind === "separator" ? "—" : i.label));

describe("context menu", () => {
  it("shows nothing on a plain spot", () => {
    expect(contextMenuItems(base, s, false)).toEqual([]);
  });

  it("offers up to five spellings, then adding the word", () => {
    const items = contextMenuItems(
      { ...base, isEditable: true, misspelledWord: "teh", dictionarySuggestions: ["the", "tea", "ten", "tech", "tel", "ted"] },
      s,
      false,
    );
    expect(labels(items)).toEqual(["the", "tea", "ten", "tech", "tel", "Add to Dictionary", "—", "Cut", "Copy", "Paste", "Select All"]);
    expect(items[0]).toEqual({ kind: "action", label: "the", action: { type: "replaceMisspelling", word: "the" } });
    expect(items[5]).toMatchObject({ action: { type: "addToDictionary", word: "teh" } });
  });

  it("says when there is no suggestion", () => {
    const items = contextMenuItems({ ...base, isEditable: true, misspelledWord: "zzxq" }, s, false);
    expect(items[0]).toEqual({ kind: "action", label: s.noSuggestions, action: null });
  });

  it("follows the edit flags", () => {
    const items = contextMenuItems({ ...base, isEditable: true, editFlags: { ...flags, canPaste: false } }, s, false);
    expect(items.find((i) => i.kind === "role" && i.role === "paste")).toMatchObject({ enabled: false });
  });

  it("opens and copies web links, copies mail addresses", () => {
    const web = contextMenuItems({ ...base, linkURL: "https://example.org/a" }, s, false);
    expect(web).toEqual([
      { kind: "action", label: s.openLink, action: { type: "openLink", url: "https://example.org/a" } },
      { kind: "action", label: s.copyLink, action: { type: "copyLink", url: "https://example.org/a" } },
    ]);
    const mail = contextMenuItems({ ...base, linkURL: "mailto:someone@example.org" }, s, false);
    expect(mail).toEqual([{ kind: "action", label: s.copyLink, action: { type: "copyLink", url: "someone@example.org" } }]);
  });

  it("offers nothing for links the app wouldn't open", () => {
    expect(contextMenuItems({ ...base, linkURL: "javascript:alert(1)" }, s, false)).toEqual([]);
    expect(contextMenuItems({ ...base, linkURL: "file:///etc/passwd" }, s, false)).toEqual([]);
  });

  it("copies and saves images, then copies the selection", () => {
    const items = contextMenuItems(
      { ...base, mediaType: "image", hasImageContents: true, srcURL: "https://notes.example.org/api/files/1", selectionText: "hello" },
      s,
      false,
    );
    expect(labels(items)).toEqual([s.copyImage, s.saveImageAs, "—", s.copy]);
    expect(items[0]).toMatchObject({ action: { type: "copyImage", x: 10, y: 20 } });
    expect(items[1]).toMatchObject({ action: { type: "saveImage", url: "https://notes.example.org/api/files/1" } });
  });

  it("offers Inspect in development only", () => {
    expect(contextMenuItems({ ...base, selectionText: "  " }, s, false)).toEqual([]);
    expect(contextMenuItems(base, s, true)).toEqual([{ kind: "action", label: s.inspect, action: { type: "inspect", x: 10, y: 20 } }]);
  });
});
