// The title of a database on a page: shown, or left to the page's own text.
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { blockLook, TitleRow } from "../src/database/BlockLook";

const row = (attrs: object, more: object = {}) =>
  renderToStaticMarkup(
    <TitleRow head={{ look: blockLook({ ...attrs }), fold: null, ...more }}>
      <span>Releases</span>
    </TitleRow>,
  );

it("a title that is hidden leaves nothing for readers, and its options for editors", () => {
  expect(row({})).toContain("Releases");
  expect(row({ hideTitle: true })).toBe("");
  const edited = row({ hideTitle: true }, { menu: <button>Options</button> });
  expect([edited.includes("Options"), edited.includes("Releases")]).toEqual([true, false]);
});

it("rows that fold away keep what unfolds them", () => {
  const folded = row({ hideTitle: true, collapsible: true }, { fold: { open: false, toggle: () => {} } });
  expect([folded.includes("data-database-block-fold"), folded.includes("Releases")]).toEqual([true, false]);
});
