import { fileURLToPath } from "node:url";
import { CATALOGUES, completion, currentLocale, LOCALES, t, type Catalogue, type Locale } from "@nibloft/shared";
import { build } from "vite";
import { beforeEach, describe, expect, it, vi } from "vitest";

const all = { ...CATALOGUES };
const progress = new Map(LOCALES.map((locale) => [locale, completion(locale)]));
let saved: Map<string, string>;

/** The app as built: only English is there, whatever language it starts in. */
async function start(language: Locale) {
  for (const locale of LOCALES) if (locale !== "en") CATALOGUES[locale] = {};
  saved = new Map([["nibloft-locale", language]]);
  vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => void saved.set(key, value) });
  vi.stubGlobal("document", { documentElement: { lang: "" } });
  vi.resetModules();
  vi.doMock("@nibloft/shared", async () => shared);
  return import("../src/lib/i18n");
}
const shared = await import("@nibloft/shared");

beforeEach(() => vi.unstubAllGlobals());

describe("the interface language", () => {
  it("is there before the app draws anything", async () => {
    const { startLocale } = await start("de");
    await startLocale;
    expect(t("common.cancel")).toBe(all.de["common.cancel"]);
    expect(CATALOGUES.fr).toEqual({});
  });

  it("changes only once the texts of the new one are there", async () => {
    const { setLocale } = await start("en");
    const change = setLocale("fr");
    expect(currentLocale()).toBe("en");
    expect(t("common.cancel")).toBe(all.en["common.cancel"]);
    await change;
    expect(t("common.cancel")).toBe(all.fr["common.cancel"]);
    expect([document.documentElement.lang, saved.get("nibloft-locale")]).toEqual(["fr", "fr"]);
  });

  it("is the last one chosen, whichever loads first", async () => {
    const { setLocale } = await start("en");
    await Promise.all([setLocale("es"), setLocale("en")]);
    expect(currentLocale()).toBe("en");
  });
});

it("the build keeps English in the app's code, the others apart, and knows how complete each is", async () => {
  // What loads the languages, and the menu that lists them.
  const input = ["../src/lib/i18n.ts", "../src/components/ui.tsx"].map((file) => fileURLToPath(new URL(file, import.meta.url)));
  const result = await build({
    root: fileURLToPath(new URL("../", import.meta.url)),
    logLevel: "silent",
    publicDir: false,
    build: { write: false, minify: false, rollupOptions: { input, preserveEntrySignatures: "strict" } },
  });
  if (Array.isArray(result) || !("output" in result)) throw new Error("Expected a web build with one output");
  const chunks = result.output.flatMap((file) => (file.type === "chunk" ? [file] : []));
  const start = chunks
    .filter((chunk) => !chunk.isDynamicEntry)
    .map((chunk) => chunk.code)
    .join("");
  const text = (catalogue: Catalogue) => JSON.stringify(catalogue["offline.screenFailed"]);
  const has = (part: string) => start.replace(/\s/g, "").includes(part.replace(/\s/g, ""));
  expect(has(text(all.en))).toBe(true);
  for (const locale of LOCALES.filter((l) => l !== "en")) {
    expect(has(text(all[locale])), locale).toBe(false);
    expect(
      chunks.filter((chunk) => chunk.code.includes(text(all[locale]))),
      locale,
    ).toHaveLength(1);
    expect(has(`["${locale}",${progress.get(locale)}]`), locale).toBe(true);
  }
}, 15_000);
