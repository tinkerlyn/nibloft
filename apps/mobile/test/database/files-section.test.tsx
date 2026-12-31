// The section "Files" on an item's page, as people use it: what is listed and said, and what each control asks for. What is kept
// and sent is in page-files.real-server.test.mjs.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RefusedFileChange, ShownPageFiles } from "../../src/database/files/page/changes";
import type { KeptFile } from "../../src/database/files/uploads";
import { nativeRoot } from "./native-tree";

const ui = vi.hoisted(() => ({
  alert: vi.fn(),
  prompt: vi.fn(),
  preview: vi.fn(async () => {}),
  camera: true,
  list: undefined as ShownPageFiles | undefined,
  failed: false,
  kept: [] as KeptFile[],
  refused: [] as RefusedFileChange[],
  refresh: vi.fn(),
  asset: vi.fn(async (_row: string, _id: string): Promise<string | null> => null),
  readiness: {},
  runtime: {
    pick: vi.fn(async (): Promise<unknown> => ({ kept: 1 })),
    take: vi.fn(async (): Promise<unknown> => ({ kept: 1 })),
    page: { change: vi.fn(async () => {}), retry: vi.fn(async () => {}), discard: vi.fn(async () => {}) },
    uploads: { remove: vi.fn(async () => "removed"), localFile: vi.fn(async (): Promise<string | null> => null) },
  },
}));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const { native } = await import("./native-tree");
  return {
    Alert: { alert: ui.alert, prompt: ui.prompt },
    Image: native("Image"),
    Pressable: native("Pressable"),
    StyleSheet: { create: (rules: unknown) => rules },
    Text: native("Text"),
    View: native("View"),
  };
});
vi.mock("../../modules/connection-keychain", () => ({ connectionKeychain: { cameraAvailable: () => ui.camera } }));
vi.mock("../../modules/nibloft-core", () => ({ nibloftCore: { previewDatabaseFile: ui.preview } }));
vi.mock("../../modules/popover", async () => ({ NativeMenuButton: (await import("./native-tree")).native("Menu") }));
vi.mock("../../modules/shell", async () => ({ NativeShellSymbol: (await import("./native-tree")).native("Symbol") }));
vi.mock("../../src/design/PageAction", async () => ({ PageAction: (await import("./native-tree")).native("Action") }));
vi.mock("../../src/library/DiscoveryViews", async () => {
  const { native } = await import("./native-tree");
  return { DiscoveryButton: native("Action"), DiscoveryText: native("Text") };
});
vi.mock("../../src/database/files/FileDrop", async () => ({ FileDropView: (await import("./native-tree")).native("Drop") }));
vi.mock("../../src/account/preferences/AccountProvider", async () => {
  const { tIn } = await import("../../src/reuse/i18n");
  const presentation = { t: tIn.bind(null, "en"), locale: "en", scheme: "light" };
  return { useAccountPresentation: () => presentation };
});
vi.mock("../../src/downloads/context", () => {
  const queue = { readAsset: ui.asset, recordOpen: async () => {}, viewPage: () => () => {} };
  return { useDownloadQueue: () => queue, usePageReadiness: () => ui.readiness };
});
vi.mock("../../src/database/files/useFileCells", () => ({
  useFileCellRuntime: () => ui.runtime,
  useItemFiles: () => ({ list: ui.list, loaded: true, failed: ui.failed, refresh: ui.refresh }),
  useKeptFiles: () => ui.kept,
  useRefusedFileChanges: () => ui.refused,
}));

const { FilesSection } = await import("../../src/database/page/FilesSection");

const file = (id: string, more: object = {}) => ({
  id,
  filename: `${id}.txt`,
  mimeType: "text/plain",
  size: 2048,
  url: "",
  createdAt: "2026-12-30T10:00:00.000Z",
  createdBy: { id: "u", name: "Ada", avatarUrl: null },
  inText: false,
  waiting: false,
  ...more,
});
const waiting = { id: "kept", filename: "beach.jpg", mediaType: "image/jpeg", size: 1024, state: "waiting" } as KeptFile;
const list = (files: ReturnType<typeof file>[], more: Partial<ShownPageFiles> = {}): ShownPageFiles => ({
  files,
  canEdit: true,
  names: new Map(),
  stamp: "s",
  stale: false,
  ...more,
});

let root: ReturnType<typeof nativeRoot>;
const props = {
  identity: { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "u" },
  selection: { databaseId: "db" },
  rowId: "row",
  rowTitle: "Item",
  title: "",
  folded: false,
  onFold: () => {},
  online: true,
  editable: true,
};
const render = (more: Partial<typeof props> = {}) => root.render(<FilesSection {...props} {...more} />);
const all = (kind: string) => root.container.all().filter((element) => element.kind === kind);
const actions = () => all("Action").map((element) => element.props.title);
const rows = () => all("Pressable").flatMap(({ props }) => (props.accessibilityRole === "button" ? [props.accessibilityLabel] : []));
const press = (title: string) =>
  act(
    async () =>
      void (await all("Action")
        .find((element) => element.props.title === title)!
        .props.onPress()),
  );
const menu = (at: number, id: string) => act(async () => all("Menu")[at]!.props.onMenuAction({ nativeEvent: { id } }));
const answer = (at: number, call = ui.alert.mock.lastCall!) => act(async () => call[2][at].onPress());
const target = { selection: props.selection, rowId: "row", rowTitle: "Item" };

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(ui, { list: list([]), failed: false, kept: [], refused: [], camera: true, readiness: {} });
  ui.asset.mockResolvedValue(null);
  root = nativeRoot();
});
afterEach(async () => {
  await root.unmount();
  vi.unstubAllGlobals();
});

it("lists what the server said, and first what waits here to be sent", async () => {
  ui.list = list([file("a", { inText: true }), file("b", { createdBy: null, waiting: true })], { names: new Map([["kept", "dunes.jpg"]]) });
  ui.kept = [waiting];
  await render({ online: false });
  expect(rows()).toEqual([
    "dunes.jpg, 1 kB · Waiting for a connection",
    "a.txt, in the text, 2 kB · Ada · Dec 30, 2026",
    "b.txt, 2 kB · Dec 30, 2026 · Change waiting to be sent",
  ]);
  expect(actions()).toEqual(["Add from Photos", "Take a photo", "Add from Files"]);
});

it("offers no changes to who may not make them, on a locked item, and no camera where there is none", async () => {
  ui.list = list([file("a")], { canEdit: false });
  await render();
  expect([actions(), all("Menu").length, all("Drop")[0]!.props.enabled]).toEqual([[], 0, false]);
  ui.list = list([file("a")]);
  await render({ editable: false });
  expect([actions(), all("Menu").length, all("Drop")[0]!.props.enabled]).toEqual([[], 0, false]);
});

it("says what it doesn't know, and asks again when told to", async () => {
  await render();
  expect(root.container.text).toContain("No files yet.");
  ui.list = list([], { files: undefined, canEdit: undefined });
  await render({ online: false });
  expect(root.container.text).toContain("aren’t on this iPad yet");
  ui.failed = true;
  await render();
  expect(root.container.text).toContain("couldn’t be loaded");
  await press("Retry");
  expect(ui.refresh).toHaveBeenCalled();
});

it("adds from the camera and by dropping, and says why something was not added", async () => {
  await render();
  await press("Take a photo");
  expect(ui.runtime.pick).toHaveBeenCalledWith("camera", { ...target, propertyId: "", propertyName: "" }, 10);
  ui.runtime.pick.mockResolvedValueOnce({ error: "camera" });
  await press("Take a photo");
  expect(root.container.text).toContain("Allow it for Nibloft in the Settings app");
  const dropped = [{ path: "/tmp/x", filename: "x.pdf", contentType: "application/pdf" }];
  await act(async () => all("Drop")[0]!.props.onFiles({ nativeEvent: { files: dropped, failed: 2 } }));
  expect(ui.runtime.take).toHaveBeenCalledWith({ ...target, propertyId: "", propertyName: "" }, dropped);
  expect(root.container.text).toContain("2 files could not be read");
});

it("renames and deletes, with the question of the web for a file of the text", async () => {
  ui.list = list([file("a"), file("b", { inText: true })]);
  ui.kept = [waiting];
  await render();
  await menu(1, "rename");
  await act(async () => ui.prompt.mock.lastCall![2][1].onPress(" agenda.txt "));
  expect(ui.runtime.page.change).toHaveBeenLastCalledWith(target, { id: "a", filename: "a.txt" }, { newName: "agenda.txt" });
  await menu(1, "delete");
  expect(ui.alert.mock.lastCall![1]).toContain("Delete “a.txt”?");
  await answer(1);
  expect(ui.runtime.page.change).toHaveBeenLastCalledWith(target, { id: "a", filename: "a.txt" }, { used: false });
  await menu(2, "delete");
  expect(ui.alert.mock.lastCall![1]).toContain("is in the text of this page");
  await answer(1);
  expect(ui.runtime.page.change).toHaveBeenLastCalledWith(target, { id: "b", filename: "b.txt" }, { used: true });
  // One that is only here.
  await menu(0, "delete");
  expect(ui.alert.mock.lastCall![1]).toContain("only on this iPad");
  await answer(1);
  expect(ui.runtime.uploads.remove).toHaveBeenCalledWith("kept");
});

it("asks at once when the server says that a text shows the file, but only about what was asked for here", async () => {
  ui.list = list([file("a")]);
  const refusal = { id: "r", rowId: "row", fileId: "a", rowTitle: "Item", filename: "a.txt", reason: "in_other_text" } as const;
  ui.refused = [refusal];
  await render();
  expect(ui.alert).not.toHaveBeenCalled();
  ui.refused = [];
  await render();
  await menu(0, "delete");
  await answer(1);
  ui.refused = [{ ...refusal }];
  await render();
  expect(ui.alert.mock.lastCall![1]).toContain("The text of another page shows “a.txt”");
  await answer(1);
  expect(ui.runtime.page.retry).toHaveBeenCalledWith("r", true);
  ui.alert.mockClear();
  ui.refused = [{ ...refusal }];
  await render();
  expect(ui.alert).not.toHaveBeenCalled();
});

it("opens a file with the system's viewer, and one that isn't here once it is", async () => {
  ui.list = list([file("a")]);
  await render();
  const open = () =>
    act(async () =>
      all("Pressable")
        .find(({ props }) => props.accessibilityRole === "button")!
        .props.onPress(),
    );
  await open();
  expect(ui.preview).not.toHaveBeenCalled();
  expect(root.container.text).toContain("“a.txt” opens as soon as it is downloaded.");
  ui.asset.mockResolvedValue("/store/a");
  ui.readiness = { status: "ready" };
  await render();
  await act(async () => {});
  expect(ui.preview).toHaveBeenCalledExactlyOnceWith("/store/a", "a.txt", expect.any(String));
  expect(root.container.text).not.toContain("opens as soon");
  // Offline there is nothing to wait for.
  ui.asset.mockResolvedValue(null);
  await render({ online: false });
  await open();
  expect(root.container.text).toContain("You're offline: this needs a connection to the server.");
});

it("says that the storage limit is in the way, and opens the file once there is room", async () => {
  ui.list = list([file("a")]);
  ui.readiness = { status: "incomplete", reason: "budget" };
  await render();
  await act(async () =>
    all("Pressable")
      .find(({ props }) => props.accessibilityRole === "button")!
      .props.onPress(),
  );
  expect(root.container.text).toContain("Increase the storage limit in Offline downloads to continue.");
  expect(root.container.text).not.toContain("opens as soon");
  ui.readiness = { status: "downloading", bytes: 0, total: 1 };
  await render();
  expect(root.container.text).toContain("“a.txt” opens as soon as it is downloaded.");
  ui.asset.mockResolvedValue("/store/a");
  ui.readiness = { status: "ready" };
  await render();
  await act(async () => {});
  expect(ui.preview).toHaveBeenCalledExactlyOnceWith("/store/a", "a.txt", expect.any(String));
});
