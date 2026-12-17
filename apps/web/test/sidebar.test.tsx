import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SpaceHeading, TreeArrow } from "../src/components/TreeRow";
import { t } from "@nibloft/shared";
import { NewPageControl } from "../src/components/TypedCreation";

const fixture = vi.hoisted(() => ({
  touch: false,
  creatable: ["document"],
  role: "member",
  spaces: [{ id: "space", kind: "shared", role: "owner" }] as { id: string; kind: string; role: string }[],
}));
vi.mock("../src/components/ui", () => ({}));
vi.mock("../src/lib/mobile", () => ({ useIsTouch: () => fixture.touch }));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: "reader", role: fixture.role } }) }));
vi.mock("../src/lib/capabilities", () => ({ useCapabilities: () => ({ creatable: fixture.creatable }) }));
vi.mock("../src/lib/queries", () => ({ useRefreshPages: () => vi.fn(), useWorkspaces: () => ({ data: fixture.spaces }) }));
vi.mock("../src/components/TemplateGallery", () => ({ TemplateGallery: () => null }));
// An open menu: its entries, in order.
vi.mock("../src/components/ActionMenu", () => ({
  actionItem: "item",
  ActionMenu: ({ icon, label, children }: { icon: React.ReactNode; label: string; children: (close: () => void) => React.ReactNode }) => (
    <div data-menu aria-label={label}>
      {icon}
      {children(() => {})}
    </div>
  ),
}));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));

describe("sidebar hierarchy", () => {
  it.each([true, false])("puts the disclosure before the space name, expanded=%s", (expanded) => {
    fixture.touch = false;
    const html = renderToStaticMarkup(
      <SpaceHeading name="Learning Hub" expanded={expanded} onToggle={vi.fn()}>
        🎓
      </SpaceHeading>,
    );
    expect(html).toContain(`aria-expanded="${expanded}"`);
    expect(html.indexOf("nt-tree-arrow")).toBeLessThan(html.indexOf("🎓"));
    expect(html.indexOf("🎓")).toBeLessThan(html.indexOf(">Learning Hub<"));
  });

  it("only identifies the arrow as a disclosure on touch screens", () => {
    fixture.touch = true;
    const html = renderToStaticMarkup(
      <SpaceHeading name="Notes" expanded onToggle={vi.fn()}>
        📓
      </SpaceHeading>,
    );
    expect(html.match(/aria-expanded/g)).toHaveLength(1);
  });

  it("reserves the indentation without a button on pages that have no children", () => {
    const html = renderToStaticMarkup(<TreeArrow name="Notes" expanded={false} onToggle={vi.fn()} disabled />);
    expect(html).not.toContain("<button");
    expect(html).not.toContain("<svg");
  });
});

describe.each([undefined, "parent"])("sidebar creation, parent %s", (parentId) => {
  const render = () => renderToStaticMarkup(<NewPageControl workspaceId="space" parentId={parentId} parentTitle="Parent" onCreated={vi.fn()} />);
  const entries = (html: string) => [...html.matchAll(/role="menuitem"[^>]*>(?:<svg.*?<\/svg>)?([^<]*)</g)].map((match) => match[1]);

  it.each([
    { optional: [], role: "viewer", spaces: "writable", menu: false },
    { optional: ["unknown"], role: "viewer", spaces: "writable", menu: false },
    { optional: ["file"], role: "viewer", spaces: "writable", menu: true },
    { optional: ["notebook"], role: "viewer", spaces: "writable", menu: true },
    { optional: ["whiteboard"], role: "viewer", spaces: "writable", menu: true },
    // Members can start from a template in a space they can write in, so the menu is always there.
    { optional: [], role: "member", spaces: "writable", menu: true },
    { optional: [], role: "member", spaces: "read-only", menu: false },
    { optional: [], role: "guest", spaces: "writable", menu: false },
  ])("uses one button, offering a menu for supported optional types or templates ($optional, $role, $spaces)", ({ optional, role, spaces, menu }) => {
    fixture.creatable = ["document", ...optional];
    fixture.role = role;
    fixture.spaces = [{ id: "space", kind: "shared", role: spaces === "writable" ? "owner" : "viewer" }];
    const html = render();
    // Without a menu: one plain button; with it: the menu's entries only.
    expect(html.match(/<button/g)).toHaveLength(menu ? (html.match(/role="menuitem"/g)?.length ?? 0) : 1);
    expect(html.includes("data-menu")).toBe(menu);
    expect(html).toContain("lucide-plus");
  });

  it("lists an empty page, a page from a template, then the other types unchanged", () => {
    fixture.creatable = ["document", "file", "notebook", "whiteboard"];
    fixture.role = "admin";
    fixture.spaces = [{ id: "space", kind: "shared", role: "editor" }];
    expect(entries(render())).toEqual([t("typedCreate.emptyPage"), t("typedCreate.fromTemplate"), t("typedCreate.file"), "Notebook", "Whiteboard"]);
    expect(t("typedCreate.emptyPage")).toBe("Empty page");
    expect(t("typedCreate.fromTemplate")).toBe("Page from template");
  });

  it("leaves the template out where it can't be used: personal spaces, read-only spaces, other accounts' roles", () => {
    fixture.creatable = ["document", "file"];
    fixture.role = "member";
    for (const space of [
      { id: "space", kind: "personal", role: "owner" },
      { id: "space", kind: "shared", role: "viewer" },
      { id: "elsewhere", kind: "shared", role: "owner" },
    ]) {
      fixture.spaces = [space];
      expect(entries(render())).toEqual([t("typedCreate.emptyPage"), t("typedCreate.file")]);
    }
  });
});
