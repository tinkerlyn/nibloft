import { expect, it } from "vitest";
import { page, space as makeSpace } from "../../test/downloads/fixtures";
import { downloadHierarchy } from "../downloads/hierarchy";
import { emptyView, type DownloadView, type Readiness, type Selection } from "../downloads/model";
import { LOCALES, tIn } from "../reuse/i18n";
import type { Target } from "../sidebar/model";
import type { PageFrame } from "../sync/types";
import { downloadButton, downloadTarget, pageDownload, type DownloadTarget } from "./pageDownload";
import { home } from "./state";

const sidebar = { type: "sidebar" as const, homePageId: "start", inboxPageId: "mail", captureTargetPageId: "capture", hidden: [] };
const direct = (id: string, databaseId?: string): Target => ({ type: "page", id, databaseId });
const document = page("doc");
const db = { ...page("db"), kind: "database" as const };
const row = { ...page("row"), kind: "row" as const, parentId: "db" };
const frames: PageFrame[] = [
  page("start"),
  page("mail"),
  document,
  db,
  row,
  ...["file", "notebook", "whiteboard"].map((pageType) => ({ ...page(pageType), pageType })),
];
const pages = new Map(frames.map((frame) => [frame.id, frame]));
const pin: Selection = { kind: "page", id: "doc" };
const space: Selection = { kind: "space", id: "w" };
const catalogSpaces = new Map([["w", makeSpace()]]);
const tree = { sidebar, spaces: [{ space: makeSpace(), roots: [] }], recents: [], favorites: [], shared: [], unlisted: frames };
function status(view: DownloadView, target: DownloadTarget, projected?: PageFrame) {
  const rows = projected ? [{ ...projected, parentId: "db", after: null, retentionOnly: 1 }] : [];
  return pageDownload(view, target, downloadHierarchy({ tree, rows }, view, false, (key) => key).nodes);
}

it("resolves Home and direct notes, ignoring legacy Inbox and other destinations", () => {
  expect(downloadTarget(home, pages, sidebar, false)).toMatchObject({ id: "start" });
  expect(downloadTarget(home, pages, sidebar, true)).toBeUndefined();
  expect(downloadTarget(home, pages, undefined, false)).toBeUndefined();
  expect(downloadTarget(home, new Map(), sidebar, false)).toBeUndefined();
  expect(downloadTarget(direct("mail"), pages, sidebar, false)).toBeUndefined();
  expect(downloadTarget(direct("mail"), pages, sidebar, true)).toBeUndefined();
  for (const id of ["tasks", "trash", "account", "reminders", "library", "graph", "search", "status", "shared", "offline", "capture", "doc"])
    expect(downloadTarget({ type: "destination", id }, pages, sidebar, false)).toBeUndefined();
  for (const frame of frames.filter(({ id }) => id !== "mail")) expect(downloadTarget(direct(frame.id), pages, sidebar, false)).toMatchObject({ id: frame.id });
  expect(downloadTarget(direct("doc"), pages, sidebar, true)).toMatchObject({ id: "doc" });
});

it("requires the particular row grant even when a restored tab has a real parent", () => {
  expect(downloadTarget(direct("row", "db"), pages, sidebar, false)).toMatchObject({ id: "row" });
  for (const target of [direct("missing"), direct("missing", "doc"), direct("row", "wrong"), direct("db", "db")])
    expect(downloadTarget(target, pages, sidebar, false)).toBeUndefined();
  const projected = downloadTarget(direct("cold", "db"), pages, sidebar, false)!;
  expect(projected).toMatchObject({ id: "cold", projection: "db" });
  const view = { ...emptyView, catalog: pages, catalogSpaces, pins: [space] };
  expect(status(view, projected)).toBeUndefined();
  expect(status(view, projected, row)).toBeUndefined();
  expect(status(view, projected, { ...row, id: "cold" })).toMatchObject({ exact: false, inherited: false });
  expect(status({ ...view, paused: "account" }, { id: "doc", grant: document })).toBeUndefined();
  expect(status({ ...view, catalog: new Map() }, { id: "doc", grant: document })).toBeUndefined();
});

function button(pins: Selection[], readiness: Readiness, frame: PageFrame = document, locale: (typeof LOCALES)[number] = "en") {
  const view = {
    ...emptyView,
    pins,
    supportedBodies: new Set(["document", "file"] as const),
    catalogSpaces,
    catalog: new Map([[frame.id, frame]]),
    pages: new Map([
      [
        frame.id,
        {
          readiness,
          copy: { readiness, outdated: readiness.status === "stale", updatedAt: null, used: 0 },
          selected: true,
          used: 0,
          total: 0,
          canRemove: false,
          temporary: false,
          cached: false,
          dependency: false,
          protectedWork: false,
        },
      ],
    ]),
  };
  return downloadButton(status(view, { id: frame.id, grant: frame })!, "Notes", (key, vars) => tIn(locale, key, vars), locale);
}

it("checks only verified kept content and distinguishes an active reader, dependency, page, space and both", () => {
  const ready = { status: "ready" } as const;
  expect(button([], ready)).toMatchObject({ checked: false, symbol: "arrow.down.circle", value: expect.stringContaining("Local copy") });
  expect(button([space], ready)).toMatchObject({ checked: true, label: expect.stringContaining("Manage"), value: expect.stringContaining("this space") });
  expect(button([space, pin], ready)).toMatchObject({
    checked: true,
    label: expect.stringContaining("separately"),
    value: expect.stringContaining("also kept"),
  });
  expect(button([pin], ready)).toMatchObject({ checked: true, symbol: "checkmark.circle.fill", hint: expect.stringContaining("releases") });
  for (const frame of frames.filter(({ id }) => ["db", "whiteboard", "notebook"].includes(id))) {
    expect(button([space], ready, frame)).toMatchObject({ checked: false, value: expect.stringContaining("isn’t supported") });
  }
  expect(button([space], ready, pages.get("file"))).toMatchObject({ checked: true });
});

it("keeps unpin available with honest progress, stale, paused and retryable states in every locale", () => {
  const cases: [Readiness, string][] = [
    [{ status: "queued" }, "Waiting to download"],
    [{ status: "queued", paused: "budget" }, "limit"],
    [{ status: "downloading", bytes: 1, total: 4 }, "25%"],
    [{ status: "downloading", bytes: 0, total: 0 }, "Downloading…"],
    [{ status: "stale" }, "Update available"],
    [{ status: "not_downloaded" }, "Not downloaded"],
  ];
  for (const [readiness, status] of cases) {
    const action = button([pin], readiness);
    expect(action.label).toContain("Stop");
    expect(action.value).toContain(status);
    expect(action.checked).toBe(false);
  }
  // A "!" says what is the matter: its tap must not promise to stop the download.
  for (const pins of [[pin], [space], [space, pin]]) {
    const action = button(pins, { status: "incomplete", reason: "network" });
    expect(action).toMatchObject({ symbol: "exclamationmark.circle", checked: false, value: expect.stringContaining("Could not reach") });
    expect(action.label).toContain("wrong");
    expect(action.hint).toContain("stays on");
  }
  const problems = LOCALES.map((locale) => button([pin], { status: "incomplete", reason: "network" }, document, locale));
  for (const key of ["label", "value", "hint"] as const) expect(new Set(problems.map((model) => model[key])).size).toBe(5);
  const localized = LOCALES.map((locale) => button([pin], { status: "downloading", bytes: 0, total: 0 }, document, locale));
  for (const key of ["label", "value", "manage"] as const) expect(new Set(localized.map((model) => model[key])).size).toBe(5);
});
