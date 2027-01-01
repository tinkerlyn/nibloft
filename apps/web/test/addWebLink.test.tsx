import type { PageDetail } from "@nibloft/shared";
import { beforeEach, expect, it, vi } from "vitest";
import { useAddLinks } from "../src/database/AddLinks";
import { ApiError } from "../src/lib/api";
import { dialogs } from "../src/lib/screens";
import { draw, forget, having } from "./hookedTree";
import { button, change, click, find, hasButton, must, text, type Item } from "./machineKeysTree";

/* "Add link to a page" and "Add web link" in the menu of a page. That the section "Links" comes and goes with the links: rowPageArrangement. */
const world = vi.hoisted(() => ({ sent: [] as unknown[], toasts: [] as string[], refuses: null as Error | null }));
vi.mock("react", async (original) => ({ ...(await original<typeof import("react")>()), ...(await import("./hookedTree")).reactHooks }));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => ({ setQueryData: () => {}, invalidateQueries: async () => {} }),
}));
vi.mock("../src/lib/api", async (original) => ({
  ...(await original<object>()),
  api: async (path: string, { method, body }: { method: string; body: { url: string } }) => {
    world.sent.push([method, path, body]);
    if (world.refuses) throw world.refuses;
    return { link: { id: "w", url: body.url, title: null } };
  },
}));
vi.mock("../src/components/Toasts", () => ({ toast: ({ text }: { text: string }) => void world.toasts.push(text), toastError: () => {} }));
vi.mock("../src/components/PageMenu", () => ({
  PageMenuItem: ({ onClick, children }: { onClick: () => void; children: string }) => <button onClick={onClick}>{children}</button>,
}));
vi.mock("../src/components/ui", () => ({ Button: "button" }));
vi.mock("../src/database/Popover", () => ({
  Popover: ({ children, onClose, anchor }: { children: unknown; onClose: () => void; anchor: unknown }) => (
    <aside {...{ anchor, onClose }}>{children as string}</aside>
  ),
}));
vi.mock("../src/dialogs", async () => ({
  AddWebLink: (await import("../src/database/WebLinkForms")).AddWebLink,
  AddPageLink: ({ pageId }: { pageId: string }) => <div data-add-page-link={pageId} />,
}));
vi.mock("../src/lib/i18n", () => ({ setLocale: () => {} }));
vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/lib/session", () => ({ getSessionUser: () => null }));

const row = { id: "r", kind: "row", role: "editor", locked: false, template: false };
const options = { focus: vi.fn() } as unknown as HTMLElement;
let page: typeof row;
let menu: HTMLElement | null;
let placed: boolean;
let items: Item[];
const Page = () => {
  const webLink = useAddLinks(page as unknown as PageDetail, menu, () => (menu = null));
  return (
    <>
      {menu && webLink.item}
      {webLink.dialog(placed)}
    </>
  );
};
const redraw = () => (items = draw(<Page />));
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((done) => setTimeout(done));
  redraw();
};
const form = () => find(items, having("data-add-web-link"));
const send = async (address: string) => {
  change(
    must(items, (el) => el.tag === "input", "field"),
    address,
  );
  redraw();
  must(items, (el) => el.tag === "form", "form").props.onSubmit({ preventDefault() {} });
  await settle();
};
const open = () => {
  menu = options;
  redraw();
  click(button(items, "Add web link"));
  redraw();
};

beforeEach(async () => {
  forget();
  vi.mocked(options.focus).mockClear();
  Object.assign(world, { sent: [], toasts: [], refuses: null });
  [page, menu, placed] = [row, options, true];
  await dialogs.get();
  redraw();
});

it("is offered to who may edit an item or an ordinary page, and nowhere else", () => {
  const offered = (one: object) => {
    forget();
    page = { ...row, ...one };
    redraw();
    expect(hasButton(items, "Add link to a page")).toBe(hasButton(items, "Add web link"));
    return hasButton(items, "Add web link");
  };
  expect([offered({}), offered({ role: "full" }), offered({ kind: "page" })]).toEqual([true, true, true]);
  const not = [{ role: "viewer" }, { role: "commenter" }, { locked: true }, { template: true }, { kind: "page", home: true }, { kind: "database" }];
  expect(not.map(offered)).toEqual(not.map(() => false));
});

it("opens the search for a page from its own entry of the menu", async () => {
  menu = options;
  redraw();
  click(button(items, "Add link to a page"));
  redraw();
  await settle();
  expect(menu).toBeNull();
  expect(find(items, having("data-add-page-link"))?.props["data-add-page-link"]).toBe("r");
  expect(form()).toBeUndefined();
});

it("takes the menu's place, with the field ready to type in, and goes with Escape", () => {
  open();
  expect(menu).toBeNull();
  expect(must(items, (el) => el.tag === "aside", "panel").props.anchor).toBe(options);
  expect(must(items, (el) => el.tag === "input", "field").props.autoFocus).toBe(true);
  // What Escape does there (Popover).
  must(items, (el) => el.tag === "aside", "panel").props.onClose();
  redraw();
  expect(form()).toBeUndefined();
  expect(options.focus).toHaveBeenCalledOnce();
  // The menu opened again over the form.
  open();
  menu = options;
  redraw();
  expect([form(), hasButton(items, "Add web link")]).toEqual([undefined, true]);
});

it("adds the address and says so, also where the page doesn't show its links", async () => {
  open();
  await send("example.com/a");
  expect(world.sent).toEqual([["POST", "/pages/r/web-links", { url: "https://example.com/a" }]]);
  expect([form(), world.toasts]).toEqual([undefined, ["Linked: example.com/a (Web link)"]]);
  placed = false;
  open();
  await send("example.com/b");
  expect(world.toasts.at(-1)).toBe("The link is saved, but this page doesn't show its section “Links”: it is hidden or was taken off the page.");
});

it("stays open with the reason when the address is refused", async () => {
  world.refuses = new ApiError(409, "link_exists", "This address is already linked here.");
  open();
  await send("example.com/a");
  expect(text(must(items, having("role", "alert"), "alert"))).toBe("This address is already linked here.");
  expect([!!form(), world.toasts]).toEqual([true, []]);
});
