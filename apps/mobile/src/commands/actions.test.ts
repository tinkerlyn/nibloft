import { appPalette, documentPalette, splitPalette, surfacePalette, t, type PageRole } from "../reuse/palette";
import { describe, expect, it } from "vitest";
import { noFeatures } from "../features/context";
import { availableCommands, nativeCommands, paletteSupport, visiblePageAction, type WorkspaceActions } from "./actions";

const ids = <T extends { id: string; when?: () => boolean }>(actions: readonly T[]) => actions.filter(({ when }) => when?.() ?? true).map(({ id }) => id);
const inputs = (role: PageRole = "full"): WorkspaceActions => ({
  app: {
    role: "member",
    types: ["notebook"],
    workspaces: [
      { id: "my", role: "owner", name: "Personal space" },
      { id: "shared", role: "editor", name: "Study" },
      { id: "read-only", role: "viewer", name: "Read only" },
    ],
    here: "shared",
    wide: () => true,
    tabs: () => true,
    locale: () => "en",
  },
  page: { role, kind: "page" },
  document: { starred: false, types: ["notebook"], documentBody: true },
  surface: { starred: false, original: false, focus: false },
  canClose: true,
  canBack: false,
  canForward: true,
  split: { canOpen: true, shown: false },
  features: noFeatures,
});

describe("workspace command availability", () => {
  it.each(["viewer", "commenter", "editor", "full"] as const)("uses the same page rules as the web for %s", (role) => {
    const options = inputs(role);
    const web = documentPalette(t, options.page!, options.document);
    const mobile = availableCommands(t, options, ({ id }) => !["page:export", "page:print"].includes(id));
    expect(ids(mobile.filter(({ section, id }) => section === "page" && id !== "page:trash"))).toEqual(
      ids(web).filter((id) => id !== "page:export" && id !== "page:print"),
    );
    expect(ids(mobile)).toContain("page:copy-link");
    expect(ids(mobile).includes("page:duplicate")).toBe(role === "editor" || role === "full");
    expect(ids(mobile).includes("page:share")).toBe(role === "full");
    expect(ids(mobile).includes("page:trash")).toBe(role === "full");
  });

  it("shares app rules and orders writable spaces with the active space first", () => {
    const options = inputs();
    const supports = paletteSupport({
      duplicate: true,
      trash: true,
      favorite: true,
      trashSupported: true,
      tasksSupported: true,
      allowDiscovery: true,
      sharing: true,
      comments: true,
      move: true,
      editable: true,
      creatable: ["document", "notebook"],
      theme: true,
      language: true,
    });
    expect(ids(availableCommands(t, options, supports))).not.toContain("gallery");
    options.app.gallery = true;
    for (const role of ["member", "guest", "admin", undefined] as const) {
      options.app.role = role;
      const web = appPalette(t, options.app);
      const mobile = ids(availableCommands(t, options, supports));
      expect(mobile.includes("gallery")).toBe(role === "member" || role === "admin");
      expect(mobile).toContain("go:account");
      expect(mobile).not.toContain("go:admin");
      expect(mobile.filter((id) => web.some((item) => item.id === id))).toEqual(ids(web.filter(supports)));
      expect(ids(web).includes("capture")).toBe(role !== "guest");
      expect(ids(web).includes("go:admin")).toBe(role === "admin");
    }
    const web = appPalette(t, options.app);
    expect(web.find(({ id }) => id === "page.new")?.workspace).toBe("shared");
    expect(web.some(({ workspace }) => workspace === "read-only")).toBe(false);
  });

  it("shares surface focus rules and protects home and rows from the document-only commands", () => {
    const options = inputs();
    options.page = { role: "full", kind: "row", pageType: "notebook" };
    options.surface.focus = true;
    const web = surfacePalette(t, options.page, options.surface);
    expect(ids(availableCommands(t, options, () => true).filter(({ section, id }) => section === "page" && id !== "page:trash"))).toEqual(ids(web));
    expect(ids(web)).not.toContain("page:share");
    options.page = { role: "full", kind: "page", home: true };
    expect(ids(availableCommands(t, options, () => true))).not.toContain("page:trash");
    options.page = { role: "full", kind: "row" };
    expect(ids(availableCommands(t, options, () => true))).not.toContain("page:duplicate");
  });

  it("never offers Duplicate on Home in the palette or menu", () => {
    const options = inputs();
    options.page = { role: "full", kind: "page", home: true };
    const actions = availableCommands(t, options, () => true);
    expect(ids(actions)).not.toContain("page:duplicate");
    expect(ids(nativeCommands(actions))).not.toContain("command:page:duplicate");
  });

  it("only sends available commands to the menu bar and maps each requested shortcut", () => {
    const options = inputs();
    const actions = availableCommands(t, options, () => true);
    expect(nativeCommands(actions).map(({ id, input }) => [id, input])).toEqual(
      expect.arrayContaining([
        ["command:palette:open", "k"],
        ["command:tab:new", "t"],
        ["command:tab:close", "w"],
        ["command:page:duplicate", "d"],
        ["command:page:trash", "\b"],
        ["command:history:forward", "]"],
      ]),
    );
    expect(nativeCommands(actions).some(({ id }) => id === "command:history:back")).toBe(false);
    expect(ids(actions)).toContain("newWindow");
    expect(nativeCommands(actions)).not.toContainEqual(expect.objectContaining({ id: "command:newWindow" }));
    expect(nativeCommands(availableCommands(t, { ...options, canBack: true }, () => true)).some(({ input }) => input === "[")).toBe(true);
    const split = { shown: true, canOpen: true, closeKey: "⇧⌘\\", switchKey: "⌥⌘\\" };
    expect(ids(actions.filter(({ id }) => id.startsWith("split:")))).toEqual(["split:open"]);
    const menu = nativeCommands(availableCommands(t, { ...options, split }, () => true));
    expect(menu.filter(({ id }) => id.startsWith("command:split:")).map(({ id }) => id)).toEqual(
      ids(splitPalette(t, split))
        // The pin has no keyboard shortcut: it is in the palette only.
        .filter((id) => id !== "split:open" && id !== "split:pin")
        .map((id) => "command:" + id),
    );
  });

  it("hides Trash offline", () => {
    expect(visiblePageAction("page.trash", true)).toBe(false);
    expect(visiblePageAction("page.trash", false)).toBe(true);
    expect(visiblePageAction("page.duplicate", true)).toBe(true);
  });

  it("keeps New Tab in the palette and menu so a full pane can explain the limit", () => {
    const actions = availableCommands(t, inputs(), () => true);
    expect(ids(actions)).toContain("tab:new");
    expect(nativeCommands(actions)).toContainEqual(expect.objectContaining({ id: "command:tab:new", input: "t" }));
  });
});

it("goes to the places of features in the spaces where they are on, and to no others", () => {
  const places = (spaces: string[]) => {
    const on = { features: [{ id: "product_management", name: "" }], trackers: [] };
    const features = { supported: true, members: new Set(["my", "shared"]), spaces: new Map(spaces.map((id) => [id, { id, ...on }])) };
    const none = { duplicate: false, trash: false, favorite: false, trashSupported: false, tasksSupported: false, allowDiscovery: false };
    const supports = paletteSupport({ ...none, sharing: false, comments: false, move: false, editable: false, creatable: [], theme: false, language: false });
    return availableCommands(t, { ...inputs(), features }, supports).flatMap(({ id, title }) => (id.includes("place") ? [[id, title()]] : []));
  };
  expect(places(["shared"])).toEqual([["go:place:shared/trackers", "Go to: Trackers · Study"]]);
  expect(places(["shared", "my"])).toHaveLength(2);
  expect(places([])).toEqual([]);
});
