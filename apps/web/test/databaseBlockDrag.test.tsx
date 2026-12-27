import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DatabaseBlockView, PublicDatabase } from "../src/database/DatabaseBlockView";

// Capture the boundary before rendering a database or making any requests.
vi.mock("@tiptap/react", () => ({ NodeViewWrapper: vi.fn(() => null) }));
vi.mock("../src/database/ReadState", () => ({ ReadState: () => null }));
vi.mock("../src/database/DatabaseTable", () => ({}));
vi.mock("../src/database/hooks", () => ({}));

function renderBlock(linked: boolean, publicToken: string | null = null) {
  const props = {
    node: { attrs: { pageId: "database", linked, linkId: linked ? "view" : null } },
    extension: { options: { pageId: "host", publicToken } },
    editor: { isEditable: !publicToken },
  } as unknown as NodeViewProps;
  vi.mocked(NodeViewWrapper).mockClear();
  renderToStaticMarkup(<DatabaseBlockView {...props} />);
  return vi.mocked(NodeViewWrapper).mock.lastCall![0];
}

describe.each([false, true])("embedded database, linked=%s", (linked) => {
  it("keeps a card's native move inside the database without selecting the block", () => {
    const wrapper = renderBlock(linked);
    // At this point the card has set the transfer. Tiptap replaces the drag image
    // and selects the node if the event bubbles one step further to the wrapper.
    const event = Object.assign(new Event("dragstart", { bubbles: true, cancelable: true }), {
      dataTransfer: { effectAllowed: "move", setDragImage: vi.fn() },
    });
    wrapper.children.props.onDragStart?.(event);
    expect(event.cancelBubble).toBe(true);
    expect(event.defaultPrevented).toBe(false);
    expect(event.dataTransfer.effectAllowed).toBe("move");
    expect(event.dataTransfer.setDragImage).not.toHaveBeenCalled();
  });

  it("keeps the handle on the block and leaves other input alone", () => {
    const wrapper = renderBlock(linked);
    expect(wrapper["data-drag-handle"]).toBe("");
    expect(wrapper["data-linked-view"]).toBe(linked ? "" : undefined);
    expect(wrapper.contentEditable).toBe(false);
    expect(Object.keys(wrapper.children.props).filter((key) => key.startsWith("on"))).toEqual(["onDragStart"]);
  });

  it("keeps public embeds read-only with the right view owner", () => {
    const database = renderBlock(linked, "public").children.props.children;
    expect(database.type).toBe(PublicDatabase);
    expect(database.props.token).toBe("public");
    expect(database.props.head.menu).toBeNull();
    expect(database.props.owner ?? null).toEqual(linked ? { pageId: "host", blockId: "view" } : null);
  });
});
