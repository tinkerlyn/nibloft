import { CATALOGUES, currentLocale, LOCALES, t, type Locale } from "@nibloft/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const all = { ...CATALOGUES };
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

const GERMAN = "../../../packages/shared/src/i18n/de";

beforeEach(() => vi.unstubAllGlobals());
afterEach(() => {
  vi.doUnmock(GERMAN);
  vi.useRealTimers();
});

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

  it("is English when its file can't be loaded, and there once it can", async () => {
    vi.doMock(GERMAN, () => {
      throw new Error("Failed to fetch dynamically imported module");
    });
    const { startLocale, loadLocale } = await start("de");
    await startLocale;
    expect(t("common.cancel")).toBe(all.en["common.cancel"]);
    vi.doUnmock(GERMAN);
    await loadLocale("de");
    expect(t("common.cancel")).toBe(all.de["common.cancel"]);
  });

  it("is not waited for without end", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    vi.doMock(GERMAN, () => new Promise(() => {}));
    const { startLocale } = await start("de");
    vi.advanceTimersByTime(5_000);
    await startLocale;
    expect(t("common.cancel")).toBe(all.en["common.cancel"]);
  });
});
