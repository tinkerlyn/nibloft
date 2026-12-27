import { t, type PageDetail } from "@nibloft/shared";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import NotebookSurface from "../src/page-types/NotebookSurface";
import { WaitContext } from "../src/page-types/Opening";
import WhiteboardSurface from "../src/page-types/WhiteboardSurface";
import { surfaceKey } from "../src/surface/sync/browser-sync";
import { emptyPage, type Gesture } from "../src/surface/sync/model";
import { memoryStorage } from "../src/surface/sync/storage";

const status = { state: "saving", pending: 0, canEdit: true, durable: true, error: undefined as string | undefined };
const board = { id: "b", kind: "board", deletedAt: null };
const store = {
  ready: false,
  loaded: false,
  isReady: () => store.ready,
  isScopeLoaded: () => store.loaded,
  getScopes: () => [board],
  subscribe: () => () => {},
  getRecovery: () => [],
};
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: "ann" } }) }));
vi.mock("../src/surface/store", () => ({ useSurfaceStatus: () => status }));
vi.mock("../src/surface/sync/useSurfaceStore", () => ({ useSurfaceStore: () => store }));
vi.mock("../src/surface/notebook/NotebookSurface", () => ({ default: () => "sheets" }));
vi.mock("../src/surface/whiteboard/WhiteboardSurface", () => ({ default: () => "strokes" }));
vi.mock("../src/page-types/SurfaceFrame", () => ({
  SurfaceFrame: ({ toolbar, children }: { toolbar?: ReactNode; children: ReactNode }) => [toolbar, children],
}));

const page = (pageType: string) => ({ id: "p", workspaceId: "w", role: "editor", locked: false, pageType }) as PageDetail;
const notebook = () => renderToStaticMarkup(<NotebookSurface page={page("notebook")} />);
const whiteboard = () => renderToStaticMarkup(<WhiteboardSurface page={page("whiteboard")} />);
beforeEach(() => {
  Object.assign(store, { ready: false, loaded: false });
  Object.assign(status, { canEdit: true, durable: true, error: undefined });
  vi.stubGlobal("location", { origin: "https://nibloft.test" });
});
afterEach(() => vi.unstubAllGlobals());

it("says which kind of page is being opened once its content has been on its way for long, and nothing before", () => {
  const long = (drawing: ReactNode) => renderToStaticMarkup(<WaitContext.Provider value={{ since: 0, said: 1 }}>{drawing}</WaitContext.Provider>);
  expect(long(<NotebookSurface page={page("notebook")} />)).toContain(t("notebook.loading"));
  const board = long(<WhiteboardSurface page={page("whiteboard")} />);
  expect(board).toContain(t("whiteboard.loading"));
  expect(board).not.toContain(t("notebook.loading"));
  for (const drawing of [notebook(), whiteboard()]) expect(drawing.replace(/<[^>]*>/g, "")).toBe("");
});

it("shows a whiteboard together with what is on it, and a notebook as soon as its sheets are known", () => {
  store.ready = true;
  expect(notebook()).toContain("sheets");
  expect(whiteboard()).not.toContain("strokes");
  store.loaded = true;
  expect(whiteboard()).toContain("strokes");
});

it("shows a whiteboard whose content can't be read, with what is wrong", () => {
  store.ready = true;
  status.error = "server";
  expect(whiteboard()).toContain("strokes");
  expect(whiteboard()).toContain(t("surfaceSync.error"));
  store.ready = false;
  expect(whiteboard()).toContain(t("surfaceSync.retry"));
});

it("warns that the device keeps nothing only where changes can be lost by it", () => {
  const warns = (more: Partial<PageDetail> = {}) =>
    renderToStaticMarkup(<NotebookSurface page={{ ...page("notebook"), ...more }} />).includes(t("surfaceSync.volatile"));
  store.ready = true;
  expect(warns()).toBe(false);
  status.durable = false;
  expect(warns()).toBe(true);
  // Opened to read: nothing is kept on the device, and there is nothing to keep.
  status.canEdit = false;
  expect(warns({ role: "viewer" })).toBe(false);
  expect(warns({ locked: true })).toBe(false);
  // Locked while changes made in this tab, without storage, had not been sent yet.
  const held = { phase: "queued" } as Gesture;
  memoryStorage(surfaceKey("ann", "p"), { ...emptyPage(), journal: new Map([["change", held]]) });
  expect(warns({ locked: true })).toBe(true);
  memoryStorage(surfaceKey("ann", "p"), { ...emptyPage(), journal: new Map([["change", { ...held, phase: "acknowledged" }]]) });
  expect(warns({ locked: true })).toBe(false);
});
