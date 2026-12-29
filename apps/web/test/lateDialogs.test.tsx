import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MoveCard, PrintDialog, preloadDialogs, SearchDialog } from "../src/components/LateDialogs";
import { dialogs } from "../src/lib/screens";

vi.mock("../src/lib/i18n", () => ({ setLocale: () => {} }));
vi.mock("../src/lib/branding", () => ({ BrandLogo: () => null, useBranding: () => ({ name: "Nibloft", customName: false, logoUrl: null }) }));
vi.mock("../src/dialogs", () => ({
  MoveCard: () => <p>move</p>,
  PrintDialog: () => <p>print</p>,
  SearchDialog: ({ initial }: { initial?: { query?: string } }) => <p>search for "{initial?.query}"</p>,
}));

const print = <PrintDialog allowed={() => true} onClose={() => {}} />;
const button = { closest: (selector: string) => (selector === "button" ? {} : null) };
const text = { closest: () => null };

/** An event of the document, on something. */
function send(type: string, target: object, more: object = {}) {
  const event = Object.assign(new Event(type), more);
  Object.defineProperty(event, "target", { value: target });
  document.dispatchEvent(event);
}

describe("dialogs loaded apart", () => {
  it("draw nothing until all of them is there, except a field that takes what is typed for the search", async () => {
    expect(renderToString(print)).toBe("");
    expect(renderToString(<SearchDialog onClose={() => {}} />)).toMatch(/^<input[^>]*class="sr-only"/);
    await dialogs.preload();
    expect(renderToString(print)).toBe("<p>print</p>");
    // Offline as well, a card can be moved without dragging it.
    expect(renderToString(<MoveCard anchor={{} as HTMLElement} choices={[]} onClose={() => {}} />)).toBe("<p>move</p>");
    expect(renderToString(<SearchDialog onClose={() => {}} />)).not.toContain("<input");
  });

  describe("are loaded ahead", () => {
    let stop: () => void;
    const preload = vi.spyOn(dialogs, "preload");
    beforeEach(() => {
      vi.stubGlobal("document", new EventTarget());
      preload.mockClear();
      stop = preloadDialogs();
    });
    afterEach(() => {
      stop();
      vi.unstubAllGlobals();
    });

    it.each([
      ["the pointer is on a button", "pointerover", button, {}],
      ["the keyboard reaches a button", "focusin", button, {}],
      ["the key of a shortcut is held", "keydown", text, { key: "Control" }],
      ["the key of a shortcut is held on a Mac", "keydown", text, { key: "Meta" }],
    ])("when %s, once", (_name, type, target, more) => {
      send(type, target, more);
      expect(preload).toHaveBeenCalledOnce();
      // A file that is gone is not asked for at each move of the pointer.
      send(type, target, more);
      expect(preload).toHaveBeenCalledOnce();
    });

    it("not for a text, a letter, or once the app is left", () => {
      send("pointerover", text);
      send("keydown", button, { key: "k" });
      stop();
      send("pointerover", button);
      expect(preload).not.toHaveBeenCalled();
    });
  });
});
