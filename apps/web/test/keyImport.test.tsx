import { t } from "@nibloft/shared";
import type { KeyImportPreview } from "@nibloft/shared/row-keys";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import KeyImport from "../src/database/KeyImport";

vi.mock("../src/components/ui", () => ({
  Modal: ({ children }: { children: ReactNode }) => children,
  Button: "button",
  CancelButton: () => null,
  useModalClose: (close: () => void) => close,
}));

const dialog = (preview: Partial<KeyImportPreview>) =>
  renderToStaticMarkup(
    createElement(KeyImport, { preview: { columns: ["ID"], kept: 3, without: 0, problems: [], ...preview }, onImport: async () => {}, onClose() {} }),
  ).replaceAll("&#x27;", "'");
const choices = (html: string) => [...html.matchAll(/<input[^>]*type="radio"[^>]*>/g)].map(([input]) => [/ checked=/.test(input), / disabled=/.test(input)]);
const canStart = (html: string) => !/<button type="submit" disabled/.test(html);

it("says how many rows keep a key, and keeps them unless something else is chosen", () => {
  const html = dialog({ without: 2 });
  expect(html).toContain(t("import.keysFound", { count: 3, names: "ID" }));
  expect(html).toContain(t("import.keysWithout", { count: 2 }));
  expect(choices(html)).toEqual([[true, false], [false, false]]); // prettier-ignore
  expect(canStart(html)).toBe(true);
  expect(dialog({})).not.toContain(t("import.keysWithout", { count: 0 }));
});

it("lists the keys that can't be had with their lines, and starts only once new keys are chosen", () => {
  const problems = Array.from({ length: 130 }, (_, i) => ({ key: `WEB-${i + 1}`, problem: "taken" as const, column: "ID", line: i + 2 }));
  const html = dialog({ kept: 200, problems });
  expect(html).toContain(t("import.keysRefused", { count: 130 }));
  expect(html).toContain(t("import.line", { line: 2 }));
  expect(html).toContain(t("error.keyTaken", { key: "WEB-100" }));
  expect(html).not.toContain(t("error.keyTaken", { key: "WEB-101" }));
  expect(html).toContain(t("property.oneEntryMore", { count: 30 }));
  expect(choices(html)).toEqual([[false, true], [false, false]]); // prettier-ignore
  expect(canStart(html)).toBe(false);
});
