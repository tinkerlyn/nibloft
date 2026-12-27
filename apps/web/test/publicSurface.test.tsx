import { setLocaleResolver, t } from "@nibloft/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncedSurfaceStore } from "../src/surface/sync/engine";

/* No DOM here, so no effects either: what a public Notebook or Whiteboard shows at once in each state of its store. */
const at = vi.hoisted(() => ({ store: null as object | null }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}));
vi.mock("../src/surface/sync/useSurfaceStore", () => ({ useSurfaceStore: () => at.store }));
import { PublicSyncedSurface } from "../src/page-types/PublicSyncedSurface";

const store = (status: Partial<ReturnType<SyncedSurfaceStore["getStatus"]>>, { ready = false, read = false } = {}) => ({
  subscribe: () => () => {},
  getStatus: () => status,
  isReady: () => ready,
  getScopes: () => [{ id: "board" }, { id: "gone", deletedAt: "2026-01-01" }],
  isScopeLoaded: (id: string) => read && id === "board",
});
const show = (type: "notebook" | "whiteboard" = "whiteboard") =>
  renderToStaticMarkup(
    <PublicSyncedSurface page={{ id: "page" } as never} token="token" type={type}>
      {() => "the drawing"}
    </PublicSyncedSurface>,
  )
    .replace(/<[^>]+>/g, "")
    .replace("&#x27;", "'");

beforeEach(() => setLocaleResolver(() => "en"));

describe("a public drawing", () => {
  it("shows no words at first, while it is waited for", () => {
    at.store = null;
    expect(show()).toBe("");
    at.store = store({});
    expect(show()).toBe("");
    expect(show("notebook")).toBe("");
  });

  it("shows a whiteboard together with what is on it, and a notebook as soon as its sheets are known", () => {
    at.store = store({}, { ready: true });
    expect(show()).toBe("");
    expect(show("notebook")).toBe("the drawing");
    at.store = store({}, { ready: true, read: true });
    expect(show()).toBe("the drawing");
  });

  it.each([
    [{ error: "access" }, "public.unavailable"],
    [{ error: "rate_limit" }, "surfaceSync.rateLimited"],
    [{ error: "server" }, "surfaceSync.error"],
    [{ disconnected: true }, "offline.unavailable"],
  ] as const)("says at once what is wrong: %o", (status, text) => {
    at.store = store(status);
    expect(show()).toBe(t(text));
    expect(show("notebook")).toBe(t(text));
  });

  it("asks to reload for content from a newer version, even with a drawing", () => {
    at.store = store({ error: "version" }, { ready: true, read: true });
    expect(show()).toContain(t("pageType.reloadHint"));
  });
});
