import { expect, it } from "vitest";
import type { Readiness } from "../downloads/model";
import { tIn } from "../reuse/i18n";
import { sidebarDownloads } from "./downloads";
import type { Translate } from "./model";

const t: Translate = (key, vars) => tIn("en", key, vars);
const statuses = (entries: [string, Readiness["status"]][]) => new Map(entries);

it("marks downloaded, downloading, waiting, outdated and incomplete pages, and leaves the rest unmarked", () => {
  const result = sidebarDownloads(
    statuses([
      ["ready", "ready"],
      ["loading", "downloading"],
      ["waiting", "queued"],
      ["old", "stale"],
      ["broken", "incomplete"],
      ["absent", "not_downloaded"],
    ]),
    t,
  );
  expect(result.pages).toEqual({ ready: "ready", loading: "downloading", waiting: "queued", old: "stale", broken: "incomplete" });
  expect(result.legend).toEqual({
    // The same symbols as the page header's download button.
    ready: { symbol: "checkmark.circle.fill", label: "Ready offline", checked: true },
    downloading: { symbol: "arrow.down.circle.fill", label: "Downloading…", checked: false },
    queued: { symbol: "clock", label: "Waiting to download", checked: false },
    stale: { symbol: "arrow.clockwise.circle", label: "Update available", checked: false },
    incomplete: { symbol: "exclamationmark.circle", label: "Offline copy incomplete", checked: false },
  });
});

it("sends each state's words once, only for states that some page has", () => {
  const many = statuses(Array.from({ length: 500 }, (_, index) => ["page" + index, index % 2 ? "ready" : "not_downloaded"]));
  const result = sidebarDownloads(many, t);
  expect(Object.keys(result.legend)).toEqual(["ready"]);
  expect(Object.keys(result.pages)).toHaveLength(250);
});

it("sends nothing when no page is downloaded or the queue is not open", () => {
  expect(sidebarDownloads(new Map(), t)).toEqual({ legend: {}, pages: {} });
  expect(sidebarDownloads(statuses([["a", "not_downloaded"]]), t)).toEqual({ legend: {}, pages: {} });
});

it("words the marks in the account's language", () => {
  const de: Translate = (key, vars) => tIn("de", key, vars);
  const { legend } = sidebarDownloads(statuses([["a", "incomplete"], ["b", "ready"]]), de);
  expect(legend.incomplete?.label).toBe("Offline-Kopie unvollständig");
  expect(legend.ready?.label).toBe(tIn("de", "mobileDownloads.ready"));
});
