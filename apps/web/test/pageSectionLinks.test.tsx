import type { PageLinkEntry, PageLinks, WebLink } from "@nibloft/shared";
import { QueryClient } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import { Backlinks } from "../src/components/Backlinks";
import { PageSectionLinks } from "../src/database/PageSectionLinks";
import { dialogs } from "../src/lib/screens";
import { draw, forget, having } from "./hookedTree";
import { find, findAll, must, text, type Item } from "./machineKeysTree";

/* The section "Links" of a page that is no item, and the pages that "Linked from" has from the links of others. */
const world = vi.hoisted(() => ({
  qc: null as unknown as import("@tanstack/react-query").QueryClient,
  get: (() => undefined) as (path: string, options?: { method?: string }) => unknown,
}));
vi.mock("react", async (original) => ({ ...(await original<typeof import("react")>()), ...(await import("./hookedTree")).reactHooks }));
vi.mock("react-router-dom", () => ({ Link: ({ to, children }: { to: string; children: unknown }) => <a href={to}>{children as string}</a> }));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => world.qc,
  useQuery: (options: { queryKey: readonly unknown[] }) => {
    const state = world.qc.getQueryState(options.queryKey);
    if (!state) void world.qc.fetchQuery(options as never).catch(() => {});
    return { data: state?.data, isPending: state?.data === undefined, isError: state?.status === "error" };
  },
}));
vi.mock("../src/lib/api", async (original) => ({
  ...(await original<object>()),
  api: async (path: string, options?: object) => world.get(path, options),
}));
vi.mock("../src/components/Toasts", () => ({ toast: () => {}, toastError: () => {} }));
vi.mock("../src/dialogs", async () => ({ AddLink: ({ pageId }: { pageId: string }) => <div data-adds={pageId} /> }));
vi.mock("../src/lib/print", () => ({ usePrinting: () => false }));
vi.mock("../src/lib/i18n", () => ({ setLocale: () => {} }));
vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/session", () => ({ getSessionUser: () => null }));
vi.mock("../src/lib/icons", () => ({ PageGlyph: () => null, RowGlyph: () => null, isTypedBody: () => false }));

const entry = (id: string, title: string, key?: string) =>
  ({ id, title, icon: null, kind: key ? "row" : "page", pageType: "document", ...(key && { item: { databaseId: "db", key } }) }) as PageLinkEntry;
let pages: PageLinks;
let web: WebLink[];
let page = { id: "p", role: "editor" as "editor" | "viewer", locked: false, template: false };
let items: Item[];
let element: () => React.ReactElement;
const settle = async () => {
  for (let i = 0; i < 6; i++) {
    items = draw(element());
    await new Promise((done) => setTimeout(done));
  }
  items = draw(element());
};
const show = async (next: () => React.ReactElement) => {
  forget();
  world.qc = new QueryClient();
  element = next;
  await settle();
};
const lines = (mark: string) => findAll(items, having(mark)).map((line) => text(must(line.children, (el) => el.tag === "a", "link")));
const buttons = () => findAll(items, (el) => el.tag === "button").map((el) => (el.props["aria-label"] as string | undefined) ?? text(el).trim());

beforeEach(async () => {
  pages = { links: [], linkedFrom: [], canEdit: true };
  web = [];
  page = { id: "p", role: "editor", locked: false, template: false };
  world.get = (path, { method } = {}) => {
    if (method === "DELETE") {
      pages.links = [];
      return { ok: true };
    }
    if (path.endsWith("/web-links")) return { links: structuredClone(web) };
    if (path.endsWith("/page-links")) return structuredClone(pages);
    return { pages: [{ id: "text", title: "Notes", icon: null, kind: "page", pageType: "document", excerpt: "see [[p]]" }] };
  };
  await dialogs.get();
});

it("shows nothing on a page without links", async () => {
  await show(() => <PageSectionLinks page={page} />);
  expect(items).toEqual([]);
});

it("shows the pages and web links of a page, with what changes them for who may edit it", async () => {
  pages.links = [entry("spec", "Specification"), entry("t", "Ticket", "BUG-7")];
  web = [{ id: "w1", url: "https://example.com/a", title: "Plan" }];
  await show(() => <PageSectionLinks page={page} />);
  expect([lines("data-page-link"), lines("data-web-link")]).toEqual([["Specification", "BUG-7Ticket"], ["Planexample.com"]]);
  expect(buttons()).toEqual([
    "Add link",
    "Remove link: Specification (Page)",
    "Remove link: BUG-7 Ticket (Page)",
    "Rename: Plan",
    "Remove link: Plan (Web link)",
  ]);

  must(items, (el) => el.tag === "button" && text(el).trim() === "Add link", "Add link").props.onClick({ currentTarget: { focus() {} } });
  await settle();
  expect(find(items, having("data-adds"))?.props["data-adds"]).toBe("p");

  for (const only of [{ locked: true }, { role: "viewer" as const }]) {
    page = { ...page, role: "editor", locked: false, ...only };
    await show(() => <PageSectionLinks page={page} />);
    expect([lines("data-page-link").length, buttons()]).toEqual([2, []]);
  }
  // Nothing new goes on a template, but what it has can be taken away.
  page = { ...page, role: "editor", locked: false, template: true };
  await show(() => <PageSectionLinks page={page} />);
  expect(buttons()).not.toContain("Add link");
  expect(buttons()).toContain("Remove link: Specification (Page)");
});

it("lists under “Linked from” the pages that have this one under their “Links”, once each", async () => {
  pages.linkedFrom = [entry("text", "Notes"), entry("t", "Ticket", "BUG-7")];
  await show(() => <Backlinks pageId="p" />);
  const list = findAll(items, (el) => el.tag === "li").map(text);
  expect(list).toEqual(["Notessee [[p]]", "BUG-7TicketUnder its “Links”"]);
  expect(text(must(items, (el) => el.tag === "button", "heading"))).toContain("2");
});
