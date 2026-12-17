import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { format, LANGUAGES, pickLanguage } from "../src/i18n/language.js";
import { LAUNCHER_STRINGS } from "../src/i18n/launcher.js";
import { MAIN_STRINGS } from "../src/i18n/main.js";
import type { ProbeErrorCode } from "../src/servers/probe.js";

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe.each([
  ["main process", MAIN_STRINGS],
  ["picker", LAUNCHER_STRINGS],
] as const)("%s texts", (_, table) => {
  const english = table.en as Record<string, string>;

  it.each(LANGUAGES)("%s has every key, filled in, with the same placeholders", (language) => {
    const strings = table[language] as Record<string, string>;
    expect(Object.keys(strings).sort()).toEqual(Object.keys(english).sort());
    for (const [key, text] of Object.entries(english)) {
      expect(strings[key].trim(), `${language}.${key}`).not.toBe("");
      expect(placeholders(strings[key]), `${language}.${key}`).toEqual(placeholders(text));
    }
  });
});

describe("picker texts", () => {
  const launcherDir = path.join(import.meta.dirname, "..", "launcher");
  const html = fs.readFileSync(path.join(launcherDir, "index.html"), "utf8");
  const script = fs.readFileSync(path.join(launcherDir, "launcher.js"), "utf8");

  it("cover every key the page and its script use", () => {
    const used = [...[...html.matchAll(/data-t(?:-placeholder)?="(\w+)"/g)].map((m) => m[1]), ...[...script.matchAll(/\bt\("(\w+)"/g)].map((m) => m[1])];
    expect(used.length).toBeGreaterThan(10);
    for (const key of used) expect(LAUNCHER_STRINGS.en, key).toHaveProperty(key);
  });

  it("word every probe error", () => {
    const codes: ProbeErrorCode[] = ["invalid_url", "unreachable", "timeout", "tls", "not_nibloft"];
    for (const code of codes) expect(LAUNCHER_STRINGS.en).toHaveProperty(`err_${code}`);
  });
});

describe("language", () => {
  it("follows the system's language, English otherwise", () => {
    expect(pickLanguage("fr-CA")).toBe("fr");
    expect(pickLanguage("de")).toBe("de");
    expect(pickLanguage("es-419")).toBe("es");
    expect(pickLanguage("it_IT")).toBe("it");
    expect(pickLanguage("EN-gb")).toBe("en");
    expect(pickLanguage("pt-BR")).toBe("en");
    expect(pickLanguage("")).toBe("en");
    expect(pickLanguage(undefined)).toBe("en");
  });

  it("fills placeholders and leaves unknown ones", () => {
    expect(format("Quit {app}", { app: "Nibloft" })).toBe("Quit Nibloft");
    expect(format("{a} and {b}", { a: "1" })).toBe("1 and {b}");
  });
});
