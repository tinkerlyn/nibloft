import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { expect, it, vi } from "vitest";
import { caretTarget } from "../src/editor/LinkEditor";

vi.mock("../src/lib/i18n", () => ({}));
vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }) }));

it("finds no link in an editor that isn't on the page yet, as when a reader becomes an editor", () => {
  const editor = new Editor({ element: null, extensions: [StarterKit], content: { type: "doc", content: [{ type: "paragraph" }] } });
  expect(caretTarget(editor)).toBeNull();
});
