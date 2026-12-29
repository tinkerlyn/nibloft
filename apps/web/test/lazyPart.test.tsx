import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lazyPart, loadPart } from "../src/components/LazyPart";
import { MoveCard, SearchDialog, ShareDialog } from "../src/components/LateDialogs";
import { code, dialogs } from "../src/lib/screens";
import { draw, forget, having } from "./hookedTree";
import { button, find, text, type Item } from "./machineKeysTree";

vi.mock("react", async (original) => ({ ...(await original<object>()), ...(await import("./hookedTree")).reactHooks }));
vi.mock("../src/lib/i18n", () => ({ setLocale: () => {} }));
vi.mock("../src/lib/branding", () => ({}));
vi.mock("../src/components/ui", () => ({
  Button: "button",
  CancelButton: ({ onClose, label }: { onClose: () => void; label: string }) => <button onClick={onClose}>{label}</button>,
  Modal: ({ title, children }: { title: string; children: unknown }) => <section aria-label={title}>{children as string}</section>,
}));
vi.mock("../src/dialogs", () => ({ MoveCard: () => <p>move</p>, SearchDialog: () => <p>search</p>, ShareDialog: () => <p>share</p> }));

const gone = () => Promise.reject(new TypeError("Failed to fetch dynamically imported module: https://example.com/assets/x.js"));
/** Whether the server answers, as the guard asks it (/api/health). */
let server = false;
const reload = vi.fn();

beforeEach(() => {
  forget();
  server = false;
  vi.stubGlobal("fetch", async () => {
    if (!server) throw new TypeError("Failed to fetch");
    return new Response("{}");
  });
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location: { reload } }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

let items: Item[] = [];
/** Draws until the loads started on the way are over. */
async function show(node: React.ReactNode) {
  for (let turn = 0; turn < 4; turn++) {
    items = draw(node);
    await vi.dynamicImportSettled();
    await new Promise((resolve) => setTimeout(resolve));
  }
  items = draw(node);
}
const notice = () => find(items, having("data-load-failed"));
const press = (label: string) => (button(items, label)!.props.onClick as () => void)();

/** A part whose file comes only once `ready` is set. */
function part() {
  const file = { ready: false, asked: 0 };
  const loads = code(async () => {
    file.asked++;
    if (!file.ready) await gone();
    return { Setting: ({ name }: { name: string; onClose?: () => void }) => <b>{name}</b> };
  });
  return { file, loads };
}

describe("a part of a page whose code can't be loaded", () => {
  it("says so in its place, the page around it stays, and trying again loads it", async () => {
    const { file, loads } = part();
    const Setting = lazyPart(loads, (m) => m.Setting);
    const page = (
      <main>
        <h1>Tasks</h1>
        <Setting name="Groups" />
      </main>
    );
    await show(page);
    expect(text(items)).toBe("TasksThis could not be loaded.Check the connection and try again.Try again");
    file.ready = true;
    press("Try again");
    await show(page);
    expect(text(items)).toBe("TasksGroups");
  });

  it("asks for a reload, and never does it by itself, when the server answers but the file doesn't come", async () => {
    server = true;
    const { file, loads } = part();
    const Setting = lazyPart(loads, (m) => m.Setting);
    await show(<Setting name="Groups" />);
    expect(notice()!.props["data-load-failed"]).toBe("outdated");
    expect(text(notice()!)).toBe("This could not be loaded.Nibloft may have been updated. Reload the page.Reload");
    expect(file.asked).toBe(2);
    expect(reload).not.toHaveBeenCalled();
    press("Reload");
    expect(reload).toHaveBeenCalledOnce();
  });

  it("is a dialog where one was asked for, which can be closed", async () => {
    const { loads } = part();
    const closed = vi.fn();
    const Dialog = lazyPart(loads, (m) => m.Setting, { closes: (props) => props.onClose! });
    await show(<Dialog name="Numbers" onClose={closed} />);
    expect(find(items, having("aria-label", "This could not be loaded."))).toBeDefined();
    press("Close");
    expect(closed).toHaveBeenCalledOnce();
  });

  it("loads by itself the second time when the connection has just come back", async () => {
    let failures = 1;
    const loads = code(async () => (failures-- > 0 ? gone() : "the module"));
    expect(await loadPart(loads, async () => true)).toEqual({ module: "the module" });
  });
});

it("is the only way a part of a page is loaded late: React's lazy() alone takes the screen with it", () => {
  const src = fileURLToPath(new URL("../src/", import.meta.url));
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file));
  const lazy = files.filter((file) => /\blazy\(\s*\(/.test(readFileSync(src + file, "utf8"))).sort();
  // Screens, whose failure ChunkErrorBoundary takes, and what only the development server has.
  expect(lazy).toEqual(["App.tsx", "lib/screens.ts", "surface/dev/NotebookHarness.tsx", "surface/dev/WhiteboardHarness.tsx"]);
});

describe("a dialog loaded apart whose file can't be loaded", () => {
  const fail = () => {
    vi.spyOn(dialogs, "loaded").mockReturnValue(undefined);
    return vi.spyOn(dialogs, "get").mockImplementation(gone);
  };

  it("says so, with a way to try again", async () => {
    const get = fail();
    const card = <MoveCard anchor={{} as HTMLElement} choices={[]} onClose={() => {}} />;
    await show(card);
    expect(notice()!.props["data-load-failed"]).toBe("unreachable");
    get.mockRestore();
    press("Try again");
    await show(card);
    expect(text(items)).toBe("move");
  });

  it("does so for the search too", async () => {
    fail();
    await show(<SearchDialog onClose={() => {}} />);
    expect(notice()).toBeDefined();
  });

  it("says nothing when nobody asked for it, and asks again once somebody does", async () => {
    const get = fail();
    await show(<ShareDialog {...({} as React.ComponentProps<typeof ShareDialog>)} quiet onClose={() => {}} />);
    expect(items).toEqual([]);
    get.mockRestore();
    await show(<ShareDialog {...({} as React.ComponentProps<typeof ShareDialog>)} onClose={() => {}} />);
    expect(text(items)).toBe("share");
  });
});
