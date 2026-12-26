import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

/** What a page looks like to the theme code: the saved choice, the system's preference and what gets set on the document. */
function page(stored: string | null, systemDark: boolean) {
  const classes = new Set<string>();
  const style = { colorScheme: "" };
  const metas = ["light", "dark"].map((media) => {
    const attributes = new Map([["media", media]]);
    return {
      attributes,
      removeAttribute: (name: string) => attributes.delete(name),
      setAttribute: (name: string, value: string) => attributes.set(name, value),
    };
  });
  const matchMedia = () => ({ matches: systemDark, addEventListener: () => {} });
  return {
    globals: {
      window: { matchMedia },
      matchMedia,
      localStorage: {
        getItem: (key: string) => {
          if (stored === "blocked") throw new Error("Storage blocked");
          return key === "nibloft-theme" ? stored : null;
        },
      },
      document: {
        documentElement: { classList: { toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)) }, style },
        querySelectorAll: (selector: string) => (selector === 'meta[name="theme-color"]' ? metas : []),
      },
    },
    result: () => ({ classes: [...classes], ...style, metas: metas.map((m) => Object.fromEntries(m.attributes)) }),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("the script that sets the theme before the app has loaded", () => {
  const cases = [null, "light", "dark", "unknown", "blocked"].flatMap((stored) => [false, true].map((systemDark) => ({ stored, systemDark })));

  it.each(cases)("does the same as the app: saved $stored, dark system $systemDark", async ({ stored, systemDark }) => {
    const early = page(stored, systemDark);
    runInNewContext(read("public/theme.js"), early.globals);

    const app = page(stored, systemDark);
    for (const [name, value] of Object.entries(app.globals)) vi.stubGlobal(name, value);
    vi.resetModules();
    (await import("../src/lib/theme")).initTheme();

    const dark = stored === "dark" || (stored !== "light" && systemDark);
    expect(early.result()).toEqual(app.result());
    expect(early.result()).toMatchObject({ classes: dark ? ["dark"] : [], colorScheme: dark ? "dark" : "light" });
  });

  it("is loaded by the page as a blocking script, after the tags it changes and before the app", () => {
    const html = read("index.html");
    const script = html.indexOf('<script src="/theme.js"></script>');
    expect(script).toBeGreaterThan(html.lastIndexOf('name="theme-color"'));
    expect(script).toBeLessThan(html.indexOf("</head>"));
  });
});
