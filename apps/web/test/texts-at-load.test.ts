import { setLocaleResolver } from "@nibloft/shared";
import { expect, it, vi } from "vitest";

it("the app's code reads no text while it loads: it can arrive before the person's language", async () => {
  const element = { lang: "", classList: { toggle: () => {} }, style: {} };
  vi.stubGlobal("window", Object.assign(new EventTarget(), { matchMedia: () => new EventTarget(), location: { href: "http://localhost/" } }));
  vi.stubGlobal("document", Object.assign(new EventTarget(), { documentElement: element, querySelector: () => null, querySelectorAll: () => [] }));
  await import("../src/lib/i18n");
  const read = vi.fn(() => "en" as const);
  setLocaleResolver(read);
  await import("../src/places");
  expect(read).not.toHaveBeenCalled();
}, 60_000);
