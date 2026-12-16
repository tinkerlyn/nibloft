import { BUILTIN_TEMPLATES, LOCALES } from "@nibloft/shared";
import { expect, it } from "vitest";
import { builtins } from "../../mobile/src/gallery/builtins.generated.js";
import { builtinList } from "../src/gallery.js";

it("ships only the localized gallery cards on iPad", () => {
  expect(Object.keys(builtins)).toEqual([...LOCALES]);
  for (const locale of LOCALES) {
    expect(builtins[locale].map(({ id }) => id)).toEqual(BUILTIN_TEMPLATES.map((key) => `builtin:${key}`));
    expect(builtins[locale]).toStrictEqual(builtinList(locale));
  }
  expect(JSON.stringify(builtins)).not.toMatch(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i);
});
