import type { DatabaseData, DatabaseViewInfo, FavoriteView } from "@nibloft/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FavoriteViews } from "../src/components/FavoriteViews";
import { DatabaseViews } from "../src/database/DatabaseTable";
import { useActiveView } from "../src/database/hooks";
import type { TinyNode } from "./tinyDom";

/** Saved views in the sidebar, and the address that names the view a page shows. */

const { stored } = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  tinyDom();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return { stored: new Map<string, string>() };
});
vi.mock("../src/components/Toasts", () => ({ toastError: () => {} }));
vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ weekStart: 1 }) }));
vi.mock("../src/lib/mobile", () => ({ useIsMobile: () => false }));
vi.mock("../src/lib/print", () => ({ usePrinting: () => false }));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: "me" } }), getSessionUser: () => null, setSessionExpiredHandler() {} }));
vi.mock("../src/plugins/registry", () => ({ usePluginPropertyTypes: () => [] }));

const views = ["First", "Second", "Third"].map((name, position) => ({ id: name.toLowerCase(), name, type: "table", config: {}, position }) as DatabaseViewInfo);

beforeEach(() => {
  stored.clear();
  vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value) });
});

describe("the view an address names", () => {
  let root: Root;
  let shown: TinyNode;
  beforeEach(() => {
    shown = document.createElement("div") as unknown as TinyNode;
    root = createRoot(shown as unknown as Element);
  });
  afterEach(() => act(() => root.unmount()));

  let active: string;
  let select: (id: string) => void;
  let search: string;
  function Table({ ofAddress, linkId }: { ofAddress: boolean; linkId?: string }) {
    const [view, choose] = useActiveView("db", views, linkId, ofAddress);
    [active, select, search] = [view!.id, choose, useLocation().search];
    return null;
  }
  const open = (address: string, ofAddress = true) =>
    act(async () =>
      root.render(
        <MemoryRouter key={address} initialEntries={[address]}>
          <Table ofAddress={ofAddress} />
        </MemoryRouter>,
      ),
    );

  it("is shown, and remembered by this browser", async () => {
    stored.set("nibloft-view-db", "second");
    await open("/page/db?view=third&tab=x");
    expect([active, stored.get("nibloft-view-db")]).toEqual(["third", "third"]);
    // Another one is chosen: the address no longer says which view it is, and keeps the rest.
    await act(async () => select("first"));
    expect([active, search]).toEqual(["first", "?tab=x"]);
  });

  it("is the first on the database's own page where it is none of its views, whatever was remembered", async () => {
    for (const named of ["of-another-database", "hidden"]) {
      stored.set("nibloft-view-db", "second");
      await open(`/page/db?view=${named}`);
      expect([active, stored.get("nibloft-view-db")]).toEqual(["first", "second"]);
    }
    await act(async () => select("third"));
    expect([active, search]).toEqual(["third", ""]);
  });

  it("leaves another table of the page what it remembers, and the address to the one it names", async () => {
    stored.set("nibloft-view-db", "second");
    await open("/page/host?view=elsewhere", false);
    expect(active).toBe("second");
    await act(async () => select("third"));
    expect([active, search]).toEqual(["third", "?view=elsewhere"]);
  });

  it("selects the tab of a database drawn for it", () => {
    const data = { id: "db", title: "", icon: null, role: "viewer", locked: false, properties: [], views, rows: [], templates: [], people: {}, related: {}, rollupTargets: {} } as unknown as DatabaseData;
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/page/db?view=second"]}>
        <QueryClientProvider client={new QueryClient()}>
          <DatabaseViews data={data} rowHref={(r) => `/page/${r.id}`} />
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(html.match(/aria-selected="true"[^>]*>.*?<\/button>/)?.[0]).toContain("Second");
  });
});

describe("favorite views in the sidebar", () => {
  const favorite = (id: string, more: Partial<FavoriteView> = {}): FavoriteView => ({
    id,
    name: id,
    type: "board",
    database: { id: "db", title: "Tasks", icon: null, workspaceId: "ws" },
    page: null,
    ...more,
  });
  const draw = (address: string) =>
    renderToStaticMarkup(
      <MemoryRouter initialEntries={[address]}>
        <QueryClientProvider client={new QueryClient()}>
          <FavoriteViews views={[favorite("Web board"), favorite("Sprint table", { page: { id: "notes", title: "Notes", workspaceId: "ws" } }), favorite("", { type: "timeline" })]} />
        </QueryClientProvider>
      </MemoryRouter>,
    );
  const links = (html: string) => [...html.matchAll(/<a [^>]*>/g)].map(([tag]) => [/href="([^"]*)"/.exec(tag)![1], tag.includes('aria-current="page"')]);

  it("open the database, or the page of a linked view, with the view", () => {
    const html = draw("/page/db?view=Web+board");
    expect(links(html)).toEqual([
      ["/page/db?view=Web+board", true],
      ["/page/notes?view=Sprint+table", false],
      ["/page/db?view=", false],
    ]);
    // One without a name goes by its layout.
    expect(html).toContain(">Timeline</span>");
  });

  it("are marked only while their own view is the one the address names", () => {
    for (const address of ["/page/db", "/page/db?view=other", "/page/notes?view=Web+board"]) expect(links(draw(address)).map(([, current]) => current), address).toEqual([false, false, false]);
  });
});
