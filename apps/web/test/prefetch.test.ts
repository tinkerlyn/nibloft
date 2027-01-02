import { QueryClient, QueryObserver } from "@tanstack/react-query";
import type { DatabaseData, PageSummary } from "@nibloft/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { databaseQuery } from "../src/database/hooks";
import { warm as warmDocument } from "../src/editor/document-pool";
import { createIntent, createWarmer, mayPrefetch, targetOf, watchPointing } from "../src/lib/prefetch";
import { keys, PAGE_VIEW, pageQuery } from "../src/lib/queries";
import { preloadPlace } from "../src/lib/screens";
import { preloadSurface } from "../src/page-types/registry";

vi.mock("../src/lib/i18n", () => ({ setLocale: () => {} }));
vi.mock("../src/lib/branding", () => ({ BrandLogo: () => null, useBranding: () => ({ name: "Nibloft", customName: false, logoUrl: null }) }));
vi.mock("../src/page-types/registry", () => ({ preloadSurface: vi.fn(async () => {}) }));
vi.mock("../src/lib/screens", () => ({ preloadPlace: vi.fn(async () => {}), featurePlaceAt: () => undefined }));
vi.mock("../src/editor/document-pool", () => ({ warm: vi.fn(async () => {}) }));
let account: { id: string } | null = null;
vi.mock("../src/lib/session", async (load) => ({ ...(await load<object>()), getSessionUser: () => account }));

const page = new EventTarget() as EventTarget & { visibilityState: string };
const browser = { onLine: true, connection: { saveData: false, effectiveType: "4g" } };

beforeEach(() => {
  vi.useFakeTimers();
  page.visibilityState = "visible";
  Object.assign(browser, { onLine: true, connection: { saveData: false, effectiveType: "4g" } });
  vi.stubGlobal("document", page);
  vi.stubGlobal("navigator", browser);
  vi.stubGlobal("location", { origin: "https://notes.example" });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Something drawn on the page: a link, or an element with data-prefetch, or neither. */
const drawn = (target: { href?: string; prefetch?: string; download?: boolean } | null) => {
  const url = target?.href ? new URL(target.href, "https://notes.example") : undefined;
  const found = target && { dataset: { prefetch: target.prefetch }, origin: url?.origin, pathname: url?.pathname, hasAttribute: () => !!target.download };
  return { closest: () => found } as unknown as EventTarget;
};
const happen = (type: string, target: EventTarget, more: object = {}) => {
  const event = new Event(type);
  Object.defineProperty(event, "target", { value: target });
  page.dispatchEvent(Object.assign(event, { buttons: 0, relatedTarget: {}, ...more }));
};

describe("what is pointed at", () => {
  it("is a place of the app, from a link or from data-prefetch, without what it points at in there", () => {
    expect(targetOf(drawn({ href: "/page/a?comment=1#task-2" }))).toBe("/page/a");
    expect(targetOf(drawn({ prefetch: "/page/a#words" }))).toBe("/page/a");
    expect(targetOf(drawn({ href: "/tasks" }))).toBe("/tasks");
  });

  it("is nothing for another site, a file, a public page or no link", () => {
    expect(targetOf(drawn({ href: "https://elsewhere.example/page/a" }))).toBeNull();
    expect(targetOf(drawn({ href: "/api/attachments/a" }))).toBeNull();
    expect(targetOf(drawn({ href: "/page/a", download: true }))).toBeNull();
    expect(targetOf(drawn({ prefetch: "/p/token/a" }))).toBeNull();
    expect(targetOf(drawn(null))).toBeNull();
    expect(targetOf(page)).toBeNull();
  });
});

describe("when it is loaded", () => {
  let warmed: string[];
  let finish: (() => void)[];
  let intent: ReturnType<typeof createIntent>;
  let stop: () => void;
  beforeEach(() => {
    warmed = [];
    finish = [];
    intent = createIntent((place) => {
      warmed.push(place);
      return new Promise<void>((resolve) => finish.push(resolve));
    });
    stop = watchPointing(intent);
  });
  afterEach(() => stop());
  const done = async () => {
    finish.splice(0).forEach((resolve) => resolve());
    await vi.advanceTimersByTimeAsync(0);
  };
  const over = (id: string | null, more?: object) => happen("pointerover", drawn(id ? { href: `/page/${id}` } : null), more);

  it("after the pointer rested on it, not when it only passes", () => {
    over("a");
    vi.advanceTimersByTime(99);
    expect(warmed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(warmed).toEqual(["/page/a"]);

    over("b");
    vi.advanceTimersByTime(50);
    over(null);
    vi.advanceTimersByTime(500);
    over("c");
    happen("pointerout", drawn(null), { relatedTarget: null });
    vi.advanceTimersByTime(500);
    expect(warmed).toEqual(["/page/a"]);
  });

  it("not at all for a pointer going down a long sidebar", () => {
    for (let i = 0; i < 50; i++) {
      over(`p${i}`);
      vi.advanceTimersByTime(20);
    }
    over(null);
    vi.advanceTimersByTime(1000);
    expect(warmed).toEqual([]);
  });

  it("without starting the wait again while moving inside the same target", () => {
    for (let i = 0; i < 4; i++) {
      over("a");
      vi.advanceTimersByTime(30);
    }
    expect(warmed).toEqual(["/page/a"]);
  });

  it("at once when pressed, and once with the hover before it", () => {
    happen("pointerdown", drawn({ prefetch: "/page/a" }));
    expect(warmed).toEqual(["/page/a"]);
    over("b");
    vi.advanceTimersByTime(100);
    happen("pointerdown", drawn({ href: "/page/b" }));
    vi.advanceTimersByTime(500);
    expect(warmed).toEqual(["/page/a", "/page/b"]);
  });

  it("under a finger that stays, not one that scrolls or only taps", () => {
    const touch = (type: string, id: string, more?: object) => happen(type, drawn({ href: `/page/${id}` }), { pointerType: "touch", ...more });
    for (const id of ["a", "b"]) {
      touch("pointerover", id);
      touch("pointerdown", id, { buttons: 1 });
      vi.advanceTimersByTime(60);
      // The browser takes the finger over to scroll, or it is lifted.
      touch("pointerout", id, { relatedTarget: null });
      vi.advanceTimersByTime(500);
    }
    expect(warmed).toEqual([]);
    touch("pointerover", "c");
    touch("pointerdown", "c", { buttons: 1 });
    vi.advanceTimersByTime(100);
    expect(warmed).toEqual(["/page/c"]);
  });

  it("not with Tab held down, over links and the buttons between them", () => {
    for (let i = 0; i < 20; i++) {
      happen("focusin", drawn({ href: `/page/p${i}` }));
      vi.advanceTimersByTime(40);
      happen("focusin", drawn(null));
      vi.advanceTimersByTime(80);
    }
    expect(warmed).toEqual([]);
  });

  it("when the keyboard stays on it", () => {
    happen("focusin", drawn({ href: "/page/a" }));
    vi.advanceTimersByTime(40);
    happen("focusin", drawn({ href: "/page/b" }));
    vi.advanceTimersByTime(100);
    expect(warmed).toEqual(["/page/b"]);
  });

  it("not while something is dragged or selected", () => {
    over("a");
    happen("dragstart", drawn({ href: "/page/a" }));
    vi.advanceTimersByTime(500);
    over("b", { buttons: 1 });
    vi.advanceTimersByTime(500);
    expect(warmed).toEqual([]);
  });

  it("two at a time, then the last one still pointed at; a press doesn't wait", async () => {
    for (const id of ["a", "b", "c"]) {
      over(id);
      vi.advanceTimersByTime(100);
    }
    expect(warmed).toEqual(["/page/a", "/page/b"]);
    await done();
    expect(warmed).toEqual(["/page/a", "/page/b", "/page/c"]);

    over("d");
    vi.advanceTimersByTime(100);
    over("e");
    vi.advanceTimersByTime(100);
    over(null);
    await done();
    expect(warmed).toEqual(["/page/a", "/page/b", "/page/c", "/page/d"]);

    over("f");
    vi.advanceTimersByTime(100);
    happen("pointerdown", drawn({ href: "/page/g" }));
    happen("pointerdown", drawn({ href: "/page/h" }));
    expect(warmed.slice(-3)).toEqual(["/page/f", "/page/g", "/page/h"]);
  });

  it("again only after a while", async () => {
    const visit = () => {
      over("a");
      vi.advanceTimersByTime(100);
      over(null);
    };
    visit();
    await done();
    visit();
    expect(warmed).toHaveLength(1);
    vi.advanceTimersByTime(10_000);
    visit();
    expect(warmed).toHaveLength(2);
  });

  it("not offline, in a hidden tab, or on a metered or very slow connection", () => {
    const expectNothing = () => {
      expect(mayPrefetch()).toBe(false);
      happen("pointerdown", drawn({ href: "/page/a" }));
      over("b");
      vi.advanceTimersByTime(500);
      expect(warmed).toEqual([]);
    };
    browser.onLine = false;
    expectNothing();
    browser.onLine = true;
    page.visibilityState = "hidden";
    expectNothing();
    page.visibilityState = "visible";
    browser.connection.saveData = true;
    expectNothing();
    browser.connection = { saveData: false, effectiveType: "slow-2g" };
    expectNothing();
    browser.connection = { saveData: false, effectiveType: "3g" };
    expect(mayPrefetch()).toBe(true);
    // Browsers that say nothing of the connection.
    Object.assign(browser, { connection: undefined });
    expect(mayPrefetch()).toBe(true);
  });

  it("nothing once it stopped listening", () => {
    stop();
    over("a");
    vi.advanceTimersByTime(500);
    expect(warmed).toEqual([]);
  });
});

describe("what is loaded", () => {
  let qc: QueryClient;
  let warm: ReturnType<typeof createWarmer>;
  let asked: { path: string; method: string }[];
  /** What the server says instead: a status, or no answer at all. */
  let failing: number | "network" | undefined;
  /** What the person may do with the PDF. */
  let actions: string[];
  const summary = (id: string, more: Partial<PageSummary> = {}) =>
    ({ id, title: id, icon: null, kind: "page", pageType: "document", workspaceId: "w1", parentId: null, position: 0, ...more }) as PageSummary;
  const unlisted: Record<string, PageSummary> = { row: summary("row", { kind: "row", parentId: "db" }) };
  const paths = () =>
    asked
      .splice(0)
      .map(({ path }) => path)
      .sort();

  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(keys.pages("w1"), [
      summary("doc"),
      summary("other"),
      summary("board", { pageType: "whiteboard" }),
      ...Array.from({ length: 12 }, (_, i) => summary(`db${i}`, { kind: "database" })),
    ]);
    warm = createWarmer(qc);
    asked = [];
    failing = undefined;
    actions = ["download"];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        asked.push({ path: url.replace("/api", ""), method: init.method ?? "GET" });
        if (failing === "network") throw new TypeError("Failed to fetch");
        if (failing) return Response.json({ error: "failed" }, { status: failing });
        const [, , kind, id = "", part] = url.split("/");
        if (kind === "databases") return Response.json(part ? { role: "owner" } : { database: { id, rows: [], properties: [] } });
        if (part === "body") return Response.json({ pageType: "file", schemaVersion: 1, revision: 1, attachmentId: "a1", actions });
        if (part) return Response.json({ threads: [], pages: [] });
        return Response.json({ page: { ...(unlisted[id] ?? summary(id, /^db/.test(id) ? { kind: "database" } : {})), role: "owner" }, tasks: [], done: [] });
      }),
    );
  });
  afterEach(() => qc.clear());

  it("a page with its comments and backlinks, only by reading, so that it doesn't count as visited", async () => {
    await warm("/page/doc");
    expect(asked.every(({ method }) => method === "GET")).toBe(true);
    expect(paths()).toEqual(["/pages/doc", "/pages/doc/backlinks", "/pages/doc/comments"]);
    // The page view finds it, and asks for nothing.
    expect(qc.getQueryData(pageQuery("doc").queryKey)).toMatchObject({ id: "doc" });
    await warm("/page/doc");
    expect(paths()).toEqual([]);
  });

  it("a Document's text, for who is signed in, and not of what has none", async () => {
    vi.mocked(warmDocument).mockClear();
    await warm("/page/doc");
    expect(warmDocument).not.toHaveBeenCalled();
    account = { id: "alice" };
    vi.advanceTimersByTime(20_000);
    for (const id of ["doc", "row", "board", "db0"]) await warm(`/page/${id}`);
    account = null;
    expect(vi.mocked(warmDocument).mock.calls).toEqual([
      ["doc", "alice"],
      ["row", "alice"],
    ]);
  });

  it("a database with its rows, once in a while and only so many a minute", async () => {
    await warm("/page/db0");
    expect(paths()).toEqual(["/databases/db0", "/pages/db0", "/pages/db0/backlinks"]);
    vi.advanceTimersByTime(20_000);
    await warm("/page/db0");
    expect(paths()).not.toContain("/databases/db0");
    for (let i = 1; i < 12; i++) await warm(`/page/db${i}`);
    expect(paths().filter((path) => path.startsWith("/databases"))).toHaveLength(9);
    vi.advanceTimersByTime(60_000);
    await warm("/page/db11");
    expect(paths()).toContain("/databases/db11");
  });

  it("a row in none of the lists, with its properties unless its database has them", async () => {
    await warm("/page/row");
    expect(paths()).toEqual(["/databases/db/rows/row", "/pages/row", "/pages/row/backlinks", "/pages/row/comments"]);
    qc.removeQueries({ queryKey: keys.page("row") });
    qc.removeQueries({ queryKey: ["database-row"] });
    qc.setQueryData(["database", "db"], { id: "db", role: "owner", rows: [{ ...unlisted.row }], properties: [] } as unknown as DatabaseData);
    await warm("/page/row");
    expect(paths()).not.toContain("/databases/db/rows/row");
  });

  it("the code of a drawing, and the first lists of a place", async () => {
    await warm("/page/board");
    expect(preloadSurface).toHaveBeenCalledWith("whiteboard");
    paths();
    await warm("/tasks");
    expect(preloadPlace).toHaveBeenLastCalledWith("/tasks");
    expect(paths()).toEqual(["/tasks", "/tasks/rows?limit=200"]);
    await warm("/trash");
    expect(paths()).toEqual([]);
  });

  it("which PDF a File page shows and what is known of it, not the PDF", async () => {
    unlisted.pdf = summary("pdf", { pageType: "file" });
    await warm("/page/pdf");
    expect(preloadSurface).toHaveBeenCalledWith("file");
    expect(paths()).toEqual(["/attachments/a1/info", "/pages/pdf", "/pages/pdf/backlinks", "/pages/pdf/body", "/pages/pdf/comments"]);
    // Someone who may not have the file is not asked about it.
    actions = [];
    qc.clear();
    await warm("/page/pdf");
    expect(paths()).not.toContain("/attachments/a1/info");
  });

  it("nothing of a page that is open", async () => {
    qc.setQueryData(keys.page("doc"), { id: "doc", kind: "page" } as never, { updatedAt: Date.now() - 60_000 });
    const close = new QueryObserver(qc, { ...pageQuery("doc"), staleTime: Infinity, meta: PAGE_VIEW }).subscribe(() => {});
    await warm("/page/doc");
    expect(paths()).toEqual([]);
    close();
  });

  it("without a trace of a refusal", async () => {
    failing = 404;
    await warm("/page/doc");
    expect(qc.getQueryCache().findAll({ predicate: ({ state }) => state.status === "error" })).toEqual([]);
    expect(qc.getQueryState(keys.page("doc"))).toBeUndefined();
    // Another page isn't concerned.
    failing = undefined;
    paths();
    await warm("/page/other");
    expect(paths()).toContain("/pages/other");
  });

  it("without a trace of a failure in what was already there, then nothing for a while", async () => {
    qc.setQueryData(keys.page("doc"), { id: "doc", title: "Kept", kind: "page" } as never, { updatedAt: Date.now() - 60_000 });
    failing = "network";
    await warm("/page/doc");
    expect(qc.getQueryState(keys.page("doc"))).toMatchObject({ status: "success", error: null, fetchStatus: "idle", data: { title: "Kept" } });
    expect(qc.getQueryCache().findAll({ predicate: ({ state }) => state.status === "error" })).toEqual([]);
    failing = undefined;
    paths();
    await warm("/page/other");
    expect(paths()).toEqual([]);
    vi.advanceTimersByTime(30_000);
    await warm("/page/other");
    expect(paths()).toContain("/pages/other");
  });

  it("once from a busy server, unless it is opened in the meantime: then it is tried again", async () => {
    failing = 503;
    await warm("/page/db0");
    expect(paths().filter((path) => path === "/databases/db0")).toHaveLength(1);
    expect(qc.getQueryState(["database", "db0"])).toBeUndefined();

    vi.advanceTimersByTime(30_000);
    failing = undefined;
    const refusing = vi.mocked(fetch).getMockImplementation()!;
    let refused = false;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const answer = await refusing(url, init);
      if (String(url) !== "/api/databases/db1" || refused) return answer;
      refused = true;
      close = new QueryObserver(qc, databaseQuery("db1")).subscribe(() => {});
      return Response.json({ error: "try_again", message: "Busy." }, { status: 503 });
    });
    let close = () => {};
    const warmed = warm("/page/db1");
    await vi.advanceTimersByTimeAsync(5000);
    await warmed;
    expect(paths().filter((path) => path === "/databases/db1")).toHaveLength(2);
    expect(qc.getQueryState(["database", "db1"])).toMatchObject({ status: "success", error: null });
    close();
  });

  it("nothing for long in memory, unless it is opened", async () => {
    await warm("/page/db0");
    await warm("/page/db1");
    const close = new QueryObserver(qc, databaseQuery("db1")).subscribe(() => {});
    close();
    vi.advanceTimersByTime(61_000);
    expect(qc.getQueryData(["database", "db0"])).toBeUndefined();
    expect(qc.getQueryData(["database", "db1"])).toBeDefined();
  });

  it("leaves what is on screen alone when the answer is the same", async () => {
    await warm("/page/db0");
    const [before, seen] = [qc.getQueryData(["database", "db0"]), vi.fn()];
    const stop = new QueryObserver(qc, { queryKey: ["database", "db0"], notifyOnChangeProps: ["data"], staleTime: Infinity }).subscribe(seen);
    vi.advanceTimersByTime(40_000);
    paths();
    await warm("/page/db0");
    await vi.advanceTimersByTimeAsync(10);
    expect(paths()).toContain("/databases/db0");
    expect(qc.getQueryData(["database", "db0"])).toBe(before);
    expect(seen).not.toHaveBeenCalled();
    stop();
  });
});
