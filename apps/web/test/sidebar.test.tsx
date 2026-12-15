import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SpaceHeading, TreeArrow } from "../src/components/TreeRow";
import { NewPageControl } from "../src/components/TypedCreation";

const fixture = vi.hoisted(() => ({ touch: false, creatable: ["document"] }));
vi.mock("../src/components/ui", () => ({}));
vi.mock("../src/lib/mobile", () => ({ useIsTouch: () => fixture.touch }));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: "reader" } }) }));
vi.mock("../src/lib/capabilities", () => ({ useCapabilities: () => ({ creatable: fixture.creatable }) }));
vi.mock("../src/lib/queries", () => ({ useRefreshPages: () => vi.fn() }));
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
  it.each([
    { optional: [], menu: false },
    { optional: ["unknown"], menu: false },
    { optional: ["file"], menu: true },
    { optional: ["notebook"], menu: true },
    { optional: ["whiteboard"], menu: true },
  ])("uses one button, offering a menu only for supported optional types ($optional)", ({ optional, menu }) => {
    fixture.creatable = ["document", ...optional];
    const html = renderToStaticMarkup(<NewPageControl workspaceId="space" parentId={parentId} onCreated={vi.fn()} />);
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toContain("lucide-plus");
    expect(html.includes('aria-haspopup="menu"')).toBe(menu);
  });
});
