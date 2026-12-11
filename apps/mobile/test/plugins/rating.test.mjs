import { expect, it } from "vitest";
import { activate } from "../../../server/plugins/rating/client.js";
import { ratingGridAction } from "../../src/plugins/rating/keyboard";
import { ratingEdit, ratingTapGuard, readRating, starAt, validRatingWrite } from "../../src/plugins/rating/value";

let WebStars;
activate({
  locale: "en",
  React: { createElement: (type, props, children) => ({ type, props, children }), useState: () => [0, () => undefined] },
  registerPropertyType: (_name, definition) => (WebStars = definition.Cell),
});

it("stores the same value as clicks on the browser plugin for every star and starting value", () => {
  for (const existing of [null, "", "junk", "0", "1", "2", "3", "4", "5", "3.5", "-1", "15"]) {
    for (let star = 1; star <= 5; star++) {
      let expected;
      const rendered = WebStars({ value: existing, editable: true, setValue: (value) => (expected = value) });
      rendered.children[star - 1].props.onClick({ stopPropagation: () => undefined });
      expect(ratingEdit(existing, { tap: star }), `${existing} → ${star}`).toBe(expected);
    }
  }
  expect(readRating(3)).toBe(0);
});

it("steps by one and refuses to exceed the bounds", () => {
  expect(ratingEdit(null, { step: -1 })).toBeUndefined();
  expect(ratingEdit("5", { step: 1 })).toBeUndefined();
  expect(ratingEdit(null, { step: 1 })).toBe("1");
  expect(ratingEdit("3", { step: 1 })).toBe("4");
  expect(ratingEdit("3", { step: -1 })).toBe("2");
  expect(ratingEdit("1", { step: -1 })).toBeNull();
  expect(ratingEdit("3.5", { step: -1 })).toBe("3");
  expect(ratingEdit("3.5", { step: 1 })).toBe("4");
});

it("sets the last star of a drag without toggling it off and rejects invalid targets", () => {
  expect(ratingEdit("4", { drag: 4 })).toBe("4");
  expect(ratingEdit("4", { drag: 1.5 })).toBeUndefined();
  expect(ratingEdit("4", { tap: 0 })).toBeUndefined();
  expect(ratingEdit("4", { tap: 6 })).toBeUndefined();
  expect([-1, 0, 20, 21, 100, 140].map((x) => starAt(x, 100))).toEqual([1, 1, 1, 2, 5, 5]);
});

it("accepts only canonical writes", () => {
  expect([null, "1", "5"].every(validRatingWrite)).toBe(true);
  expect([0, 3, undefined, "0", "5.0", "6", "5\n", "04", {}, []].some(validRatingWrite)).toBe(false);
});

it("collapses a repeated tap even after the displayed value changes, then allows a later clear", () => {
  const once = ratingTapGuard();
  expect(once(4, 1000)).toBe(true);
  expect(once(4, 1100)).toBe(false);
  expect(once(4, 1300)).toBe(true);
  expect(once(3, 1350)).toBe(true);
});

it("reserves arrows for navigation unless Return has entered a confirmed editable rating", () => {
  const prop = { type: "plugin", config: { plugin: { id: "rating", type: "stars" } } };
  const enabled = [{ id: "rating", name: "Rating", enabled: true, blocks: [] }];
  const disabled = [{ ...enabled[0], enabled: false }];
  expect(ratingGridAction("up", false, prop, enabled, true, false)).toBeUndefined();
  expect(ratingGridAction("down", false, prop, enabled, true, false)).toBeUndefined();
  expect(ratingGridAction("return", false, prop, enabled, true, false)).toBe("enter");
  expect(ratingGridAction("up", true, prop, enabled, true, false)).toBe(1);
  expect(ratingGridAction("left", true, prop, enabled, true, false)).toBe(-1);
  expect(ratingGridAction("return", true, prop, enabled, true, false)).toBe("exit");
  expect(ratingGridAction("escape", true, prop, enabled, true, false)).toBe("exit");
  expect(ratingGridAction("return", false, prop, disabled, true, false)).toBeUndefined();
  expect(ratingGridAction("up", true, prop, disabled, true, false)).toBeUndefined();
  expect(ratingGridAction("return", false, prop, undefined, true, false)).toBeUndefined();
  expect(ratingGridAction("return", false, prop, enabled, false, false)).toBeUndefined();
  expect(ratingGridAction("return", false, prop, enabled, true, true)).toBeUndefined();
  expect(ratingGridAction("return", false, { type: "number" }, enabled, true, false)).toBeUndefined();
});
