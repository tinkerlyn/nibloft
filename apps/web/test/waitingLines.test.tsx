import { setLocaleResolver, type Locale } from "@nibloft/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { QUIET, waitOf, WaitingLines } from "../src/components/WaitingLines";

vi.mock("../src/lib/i18n", () => ({}));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: null }) }));
vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }) }));

const words = (waited: number, quiet?: boolean) => {
  const html = renderToStaticMarkup(<WaitingLines since={performance.now() - waited} quiet={quiet} />);
  expect(html).toContain("nt-skeleton-bar");
  // The place of the words is there from the start, so that a screen reader says them when they come.
  return /<p role="status"[^>]*>(.*?)<\/p>/.exec(html)![1]!;
};

afterEach(() => setLocaleResolver(() => "en"));

it("says nothing beside the lines of a page that comes soon", () => {
  expect(words(0)).toBe("");
  expect(words(QUIET - 500)).toBe("");
});

it("says what is happening once a page takes long, in every language", () => {
  let locale: Locale = "en";
  setLocaleResolver(() => locale);
  const said = new Set<string>();
  for (locale of ["en", "fr", "de", "es", "it"] as const) said.add(words(QUIET));
  expect(said.size).toBe(5);
  expect(said).not.toContain("");
});

it("leaves the word to what already says why the page doesn't come", () => {
  expect(words(QUIET, true)).toBe("");
});

it("counts from when the page was asked for, and anew when a page that was shown or gone comes back", () => {
  const now = vi.spyOn(performance, "now");
  const at = (time: number, ...args: Parameters<typeof waitOf>) => (now.mockReturnValue(time), waitOf(...args));
  let wait = at(1_000, undefined, "a", "loading");
  wait = at(3_000, wait, "a", "shown");
  expect(wait.at).toBe(1_000);
  expect(at(4_000, wait, "a", "shown")).toBe(wait);
  // In the trash, and restored much later.
  wait = at(5_000, wait, "a", "none");
  expect(at(90_000, wait, "a", "shown").at).toBe(90_000);
  // Asked for again from nothing, and another page.
  wait = at(100_000, wait, "a", "loading");
  expect(at(101_000, wait, "a", "shown").at).toBe(100_000);
  expect(at(102_000, wait, "b", "shown").at).toBe(102_000);
  now.mockRestore();
});
