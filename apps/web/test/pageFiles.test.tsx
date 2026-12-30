// The section "Files" of an item: when it asks for its list, what can be done with a file, and what is asked first.
import type { PageFile } from "@nibloft/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Files, type PageUploads } from "../src/components/Files";
import { ApiError } from "../src/lib/api";
import { refreshGrantAccess } from "../src/lib/live";
import { keys } from "../src/lib/queries";
import { filesList } from "../src/lib/screens";
import type { TinyNode } from "./tinyDom";

const { asked, answer, seen, pasted, viewed, picked, told } = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  const document = tinyDom();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", () => 0);
  const seen: ((entries: { isIntersecting: boolean }[]) => void)[] = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(call: (entries: { isIntersecting: boolean }[]) => void) {
        seen.push(call);
      }
      observe() {}
      disconnect() {}
    },
  );
  const pasted = new Set<(event: unknown) => void>();
  document.addEventListener = ((type: string, call: () => void) => type === "paste" && pasted.add(call)) as never;
  document.removeEventListener = ((_: string, call: () => void) => pasted.delete(call)) as never;
  return {
    asked: [] as string[],
    answer: { of: (_path: string, _method: string): unknown => ({}) },
    seen,
    pasted,
    viewed: vi.fn(),
    picked: vi.fn(),
    told: vi.fn(),
  };
});
vi.mock("../src/lib/api", async (original) => ({
  ...(await original<object>()),
  api: async (path: string, { method = "GET", body }: { method?: string; body?: unknown } = {}) => {
    if (path.includes("/attachments")) asked.push([method, path, ...(body ? [JSON.stringify(body)] : [])].join(" "));
    return answer.of(path, method);
  },
}));
vi.mock("../src/lib/client-policy", async (original) => ({ ...(await original<object>()), refreshClientPolicy: async () => {} }));
vi.mock("../src/lib/content-access", async (original) => ({
  ...(await original<object>()),
  captureContentAccess: () => () => true,
  blockContentAction: () => false,
}));
vi.mock("../src/editor/upload", async (original) => ({ ...(await original<object>()), pickFiles: picked }));
vi.mock("../src/components/Toasts", async (original) => ({ ...(await original<object>()), toast: told }));
vi.mock("../src/editor/imageViewer", () => ({ openImageViewer: viewed }));
// Its menu, open all the time.
vi.mock("../src/components/ActionMenu", async (original) => ({
  ...(await original<object>()),
  ActionMenu: ({ children }: { children: (close: () => void) => React.ReactNode }) => children(() => {}),
}));

const LIST = "GET /pages/row/attachments";
const file = (id: string, more: Partial<PageFile> = {}): PageFile => ({
  id,
  filename: `${id}.pdf`,
  mimeType: "application/pdf",
  size: 2048,
  url: `/api/attachments/${id}`,
  createdAt: "2026-12-30T10:42:00.000Z",
  createdBy: { id: "u", name: "Anna", avatarUrl: null },
  inText: false,
  ...more,
});

let root: Root;
let shown: TinyNode;
let client: QueryClient;
const start = vi.fn(async () => {});
const uploads = (): PageUploads => ({
  recovery: { subscribe: () => () => {}, getSnapshot: () => state, start } as unknown as PageUploads["recovery"],
  target: () => ({ apply: () => {} }),
  begin,
});
const begin = vi.fn();
let state: object;
const confirmed = vi.fn((_: string) => true);
beforeEach(async () => {
  asked.length = seen.length = 0;
  for (const mock of [start, begin, viewed, confirmed]) mock.mockClear();
  confirmed.mockReturnValue(true);
  vi.stubGlobal("confirm", confirmed);
  state = (await import("../src/editor/upload-recovery")).EMPTY_UPLOAD_STATE;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  shown = document.createElement("div") as unknown as TinyNode;
  Object.assign(Object.getPrototypeOf(shown), { focus() {}, setSelectionRange() {} });
  root = createRoot(shown as unknown as Element);
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear();
});
const settle = () => act(() => new Promise((done) => setTimeout(done, 20)));
const draw = async ({ canEdit = true, alone = true, waits = false } = {}) => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <div data-layout="">
            <Files pageId="row" canEdit={canEdit} uploads={uploads()} whole alone={alone} waits={waits} />
          </div>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await settle();
};
const look = async () => {
  await act(async () => seen.forEach((call) => call([{ isIntersecting: true }])));
  await filesList.get();
  await vi.waitFor(async () => {
    await settle();
    expect([shown.having("data-files-drop").length, client.isFetching()]).toEqual([1, 0]);
  });
  await settle();
};
const open = async (files: PageFile[], more?: Parameters<typeof draw>[0]) => {
  answer.of = () => ({ files, canEdit: true });
  await draw(more);
  await look();
};
const rows = () => shown.having("data-file-row");
const propsOf = (node: TinyNode) => Object.entries(node).find(([key]) => key.startsWith("__reactProps"))![1] as Record<string, any>;
const byText = (label: string) => shown.all().filter((node) => ["BUTTON", "A"].includes(node.tagName) && node.textContent.trim() === label);
const press = async (node: TinyNode, event: object = { preventDefault() {} }) => {
  await act(async () => propsOf(node).onClick(event));
  await settle();
};
const has = (label: string) => shown.textContent.includes(label);

it("asks for nothing before its place is about to be seen, and isn't printed", async () => {
  answer.of = () => ({ files: [file("plan"), file("shot", { inText: true })], canEdit: true });
  await draw({ waits: true });
  expect([seen.length, asked]).toEqual([0, []]);
  await draw();
  expect([seen.length, asked, begin.mock.calls.length, has("Files")]).toEqual([1, [], 0, true]);
  expect(propsOf(shown.having("data-files")[0]!).className).toMatch(/(^| )print:hidden( |$)/);
  await look();
  expect([asked, begin.mock.calls.length]).toEqual([[LIST], 1]);
  expect(rows().map(({ textContent }) => textContent)).toEqual([
    expect.stringMatching(/^plan\.pdf2.*Anna · Dec 30, 2026/),
    expect.stringMatching(/^shot\.pdfin the text/i),
  ]);
  expect(shown.having("data-in-text")).toHaveLength(1);
});

it("offers somebody who may only read nothing but the files and their download", async () => {
  await open([file("plan")], { canEdit: false });
  expect([byText("Delete"), byText("Rename"), shown.having("data-files-add"), propsOf(shown.having("data-files-drop")[0]!).onDrop]).toEqual([
    [],
    [],
    [],
    undefined,
  ]);
  const links = shown.all().filter(({ tagName }) => tagName === "A");
  expect(links.map((link) => propsOf(link).href)).toEqual(["/file/plan", "/api/attachments/plan?download"]);
});

it("shows pictures over the page, with the others to leaf through, and leaves other files to the reader", async () => {
  const picture = (id: string) => file(id, { filename: `${id}.png`, mimeType: "image/png" });
  await open([picture("one"), file("plan"), picture("two")]);
  await press(byText("two.png")[0]!, { preventDefault() {} });
  expect(viewed.mock.calls).toEqual([
    [
      [
        { src: "/api/attachments/one?w=1920", alt: "one.png" },
        { src: "/api/attachments/two?w=1920", alt: "two.png" },
      ],
      1,
    ],
  ]);
  await press(byText("plan.pdf")[0]!, { preventDefault() {}, defaultPrevented: true });
  expect(viewed).toHaveBeenCalledTimes(1);
});

it("adds what is dropped, without folders, and what is pasted where nothing else takes it", async () => {
  await open([], { alone: true });
  expect(has("No files yet")).toBe(true);
  const zone = () => shown.having("data-files-drop")[0]!;
  const [plan, folder] = [{ name: "plan.pdf" }, { name: "folder" }];
  const dataTransfer = {
    types: ["Files"],
    files: [plan, folder],
    items: [plan, folder].map((one) => ({ kind: "file", webkitGetAsEntry: () => ({ isDirectory: one === folder }) })),
  };
  const preventDefault = vi.fn();
  await act(async () => propsOf(zone()).onDragOver({ dataTransfer, preventDefault }));
  expect(zone().attributes["data-files-drop"]).toBe("over");
  await act(async () => propsOf(zone()).onDrop({ dataTransfer, preventDefault }));
  expect([start.mock.calls.map(([files]: any[]) => files), zone().attributes["data-files-drop"]]).toEqual([[[plan]], ""]);
  // A block of the text that is dragged over it is none of its business.
  preventDefault.mockClear();
  await act(async () => propsOf(zone()).onDrop({ dataTransfer: { ...dataTransfer, types: ["text/html"] }, preventDefault }));
  expect([start.mock.calls.length, preventDefault.mock.calls.length]).toEqual([1, 0]);

  const paste = (target: unknown, more: object = {}) =>
    act(async () => pasted.forEach((call) => call({ target, clipboardData: { files: [plan] }, preventDefault, ...more })));
  const field = document.createElement("input");
  Object.assign(field, { closest: () => field });
  await paste(field);
  await paste(zone(), { defaultPrevented: true });
  await paste(zone(), { clipboardData: { files: [] } });
  await paste(document.createElement("p"));
  expect(start).toHaveBeenCalledTimes(1);
  await paste(zone());
  expect(start).toHaveBeenCalledTimes(2);
});

it("says so when the page was locked while the files were chosen, and only then", async () => {
  await open([]);
  picked.mockResolvedValue([{ name: "plan.pdf" }]);
  const page = { locked: false };
  await client.fetchQuery({ queryKey: keys.page("row"), queryFn: async () => ({ ...page }) });
  type Start = (selection: () => Promise<object[]>, target: { apply: (files: object[]) => unknown }) => Promise<void>;
  const add = async (starting: Start) => {
    (start as unknown as { mockImplementationOnce: (call: Start) => void }).mockImplementationOnce(starting);
    await press(shown.having("data-files-add")[0]!);
  };
  await add(async (choose) => void (await choose()));
  page.locked = true;
  await add(async (choose, target) => void target.apply(await choose()));
  expect(told).not.toHaveBeenCalled();
  await add(async (choose) => void (await choose()));
  expect(told.mock.calls).toEqual([[{ text: "This page is locked: unlock it to change it.", tone: "error" }]]);
});

it("leaves what is pasted beside it to the text", async () => {
  await open([], { alone: false });
  const beside = shown.having("data-layout")[0]!;
  const event = { clipboardData: { files: [{ name: "a.png" }] }, preventDefault() {} };
  await act(async () => pasted.forEach((call) => call({ ...event, target: beside })));
  expect(start).not.toHaveBeenCalled();
  await draw({ alone: true });
  await act(async () => pasted.forEach((call) => call({ ...event, target: beside })));
  expect(start).toHaveBeenCalledTimes(1);
});

it("renames a file, keeps its name with Escape or nothing typed", async () => {
  await open([file("plan")]);
  const field = () => shown.all().find(({ tagName }) => tagName === "INPUT");
  const type = async (value: string, key: string) => {
    await press(byText("Rename")[0]!);
    await act(async () => propsOf(field()!).onChange({ target: { value } }));
    await act(async () => propsOf(field()!).onKeyDown({ key, nativeEvent: {}, preventDefault() {}, stopPropagation() {} }));
    await settle();
  };
  asked.length = 0;
  await type("other", "Escape");
  await type("  ", "Enter");
  expect([asked, field()]).toEqual([[], undefined]);
  answer.of = (_, method) => (method === "GET" ? { files: [file("plan", { filename: "final.pdf" })] } : { ok: true });
  await type(" final.pdf ", "Enter");
  expect(asked).toEqual(['PATCH /pages/row/attachments/plan {"filename":"final.pdf"}', LIST]);
  expect(byText("final.pdf")).toHaveLength(1);
});

it("asks before it deletes, and says so when the text shows the file", async () => {
  await open([file("plan"), file("shot", { inText: true })]);
  asked.length = 0;
  confirmed.mockReturnValue(false);
  await press(byText("Delete")[0]!);
  await press(byText("Delete")[1]!);
  expect([asked, rows().length]).toEqual([[], 2]);
  expect(confirmed.mock.calls.map(([text]) => /text/.test(text))).toEqual([false, true]);
  // Nobody looks for those: the question names them, whether there are any or not.
  expect(confirmed.mock.calls[0]![0]).toContain("Any earlier version or other page that still shows it will lose it.");
  confirmed.mockReturnValue(true);
  answer.of = (_, method) => (method === "GET" ? { files: [] } : { ok: true });
  await press(byText("Delete")[1]!);
  expect(asked).toEqual(["DELETE /pages/row/attachments/shot?used=1", LIST]);
  expect(rows()).toHaveLength(0);
});

it.each([
  ["file_in_text", "is in the text of this page"],
  ["file_in_other_text", "another page"],
])("asks again when the server knows better than the list: %s", async (code, says) => {
  await open([file("plan")]);
  const refusing = (path: string, method: string) => {
    if (method === "DELETE" && !path.includes("used=1")) throw new ApiError(409, code, "no");
    return method === "GET" ? { files: [file("plan", { inText: true })] } : { ok: true };
  };
  answer.of = refusing;
  asked.length = 0;
  confirmed.mockReturnValueOnce(true).mockReturnValueOnce(false);
  await press(byText("Delete")[0]!);
  expect(confirmed.mock.calls.at(-1)![0]).toContain(says);
  expect([asked, rows().length]).toEqual([["DELETE /pages/row/attachments/plan", LIST], 1]);
  asked.length = 0;
  await press(byText("Delete")[0]!);
  expect(asked.filter((line) => line.startsWith("DELETE")).at(-1)).toBe("DELETE /pages/row/attachments/plan?used=1");
});

it("shows the first fifty of many", async () => {
  await open(Array.from({ length: 60 }, (_, n) => file(`f${n}`)));
  expect(rows()).toHaveLength(50);
  await press(byText("Show all 60 files")[0]!);
  expect(rows()).toHaveLength(60);
});

it("keeps nothing that was read before somebody's access changed", async () => {
  await open([file("secret")]);
  answer.of = (path) => (path.includes("/attachments") ? { files: [file("open")] } : {});
  await act(async () => void refreshGrantAccess(client));
  await settle();
  expect(rows().map(({ attributes }) => attributes["data-file-row"])).toEqual(["open"]);
});
