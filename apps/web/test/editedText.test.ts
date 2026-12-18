import { expect, it } from "vitest";
import { TextDraft } from "../src/lib/editedText";

/** A title field as the page frame runs it: what it shows when the stored title changes. */
function field(initial: string) {
  const draft = new TextDraft();
  let shown = initial;
  return {
    type(value: string) {
      draft.typed(value);
      shown = value;
    },
    stored(value: string) {
      if (draft.takesStored) shown = value;
    },
    saved(value: string) {
      draft.settled(value);
    },
    get shown() {
      return shown;
    },
  };
}

it("keeps what is being typed when the save of an earlier value, or a refetch with an older title, lands", () => {
  const title = field("Notes");
  title.type("Notes d");
  // The pause after typing: "Notes d" is sent, and the person keeps typing meanwhile.
  title.type("Notes du");
  title.stored("Notes d");
  title.saved("Notes d");
  expect(title.shown).toBe("Notes du");
  // A background refetch answered before the last save reached the server.
  title.stored("Notes");
  expect(title.shown).toBe("Notes du");
  title.stored("Notes du");
  title.saved("Notes du");
  expect(title.shown).toBe("Notes du");
});

it("shows a title changed elsewhere when nothing typed here is waiting", () => {
  const title = field("Notes");
  title.stored("Compte rendu");
  expect(title.shown).toBe("Compte rendu");
  title.type("Compte rendu final");
  title.saved("Compte rendu final");
  title.stored("Plan");
  expect(title.shown).toBe("Plan");
});

it("follows the stored title again once a failed save is over", () => {
  const title = field("Notes");
  title.type("Notes 2");
  title.stored("Renommée ailleurs");
  expect(title.shown).toBe("Notes 2");
  title.saved("Notes 2");
  title.stored("Encore renommée");
  expect(title.shown).toBe("Encore renommée");
});
