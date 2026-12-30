import { expect, it } from "vitest";
import { TextDraft } from "../src/lib/editedText";

/**
 * A title field as useEditedText runs it: the stored value reaches the draft only when it changes (an effect on it),
 * and what each call returns is shown.
 */
function field(initial: string) {
  const draft = new TextDraft(initial);
  let shown = initial;
  let stored = initial;
  const show = (next: string | null) => {
    if (next !== null) shown = next;
  };
  return {
    type(value: string) {
      draft.typed(value);
      shown = value;
    },
    stored(value: string) {
      if (value === stored) return;
      stored = value;
      show(draft.stored(value));
    },
    settled(value: string, saved = true) {
      show(draft.settled(value, saved));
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
  title.settled("Notes d");
  expect(title.shown).toBe("Notes du");
  // A background refetch answered before the last save reached the server.
  title.stored("Notes");
  expect(title.shown).toBe("Notes du");
  title.type("Notes du j");
  title.stored("Notes du");
  title.settled("Notes du");
  expect(title.shown).toBe("Notes du j");
  title.stored("Notes du j");
  title.settled("Notes du j");
  expect(title.shown).toBe("Notes du j");
});

it("shows a title changed elsewhere when nothing typed here is waiting", () => {
  const title = field("Notes");
  title.stored("Compte rendu");
  expect(title.shown).toBe("Compte rendu");
  title.type("Compte rendu final");
  title.stored("Compte rendu final");
  title.settled("Compte rendu final");
  title.stored("Plan");
  expect(title.shown).toBe("Plan");
});

it("shows someone else's rename that arrived while this field's save was finishing", () => {
  const title = field("Notes");
  title.type("Notes A");
  // The save stores "Notes A", then waits for the lists to reload; meanwhile a newer rename by someone else comes in.
  title.stored("Notes A");
  title.stored("Plan");
  expect(title.shown).toBe("Notes A");
  title.settled("Notes A");
  expect(title.shown).toBe("Plan");
});

it("never replaces what was typed during a save with the latest stored title", () => {
  const title = field("Notes");
  title.type("Notes A");
  title.stored("Notes A");
  title.stored("Plan");
  title.type("Notes AB");
  title.settled("Notes A");
  expect(title.shown).toBe("Notes AB");
});

it("leaves the typed text in the field when its save failed", () => {
  const title = field("Notes");
  title.type("Notes 2");
  title.settled("Notes 2", false);
  expect(title.shown).toBe("Notes 2");
  // Then follows the stored title again.
  title.stored("Renommée ailleurs");
  expect(title.shown).toBe("Renommée ailleurs");
});

it("never shows the title from before the save when the save ends before the new one was drawn", () => {
  const title = field("Notes");
  title.type("Notes A");
  title.settled("Notes A");
  // For a moment "Notes" would have been there, and the cursor at its end.
  expect(title.shown).toBe("Notes A");
  title.stored("Notes A");
  title.stored("Plan");
  expect(title.shown).toBe("Plan");
});

it("nor the one of an earlier save that was drawn while more was typed", () => {
  const title = field("Notes");
  title.type("Notes A");
  title.type("Notes AB");
  title.stored("Notes A");
  title.settled("Notes A");
  title.settled("Notes AB");
  expect(title.shown).toBe("Notes AB");
  title.stored("Notes AB");
  expect(title.shown).toBe("Notes AB");
});
