import { beforeEach, expect, it, vi } from "vitest";
import { api, ApiError } from "../src/lib/api";
import { useVisit } from "../src/lib/visit";

const view = vi.hoisted(() => ({ online: true, deps: undefined as unknown[] | undefined, ref: undefined as { current: unknown } | undefined }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useRef: (initial: unknown) => (view.ref ??= { current: initial }),
  useEffect: (run: () => void, deps: unknown[]) => {
    const before = view.deps;
    view.deps = deps;
    if (!before || deps.some((dep, i) => dep !== before[i])) run();
  },
}));
vi.mock("../src/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/api")>()),
  api: vi.fn(async () => ({ ok: true })),
  useOnline: () => view.online,
}));

const said = () => vi.mocked(api).mock.calls.map(([path]) => path);
function show(opened: string | undefined, online = true) {
  view.online = online;
  useVisit(opened);
}

beforeEach(() => {
  view.deps = view.ref = undefined;
  vi.mocked(api).mockClear();
});

it("says each opening once, also of a page opened again", () => {
  show(undefined);
  show("a");
  show("a");
  show("b");
  show("a");
  expect(said()).toEqual(["/pages/a/visit", "/pages/b/visit", "/pages/a/visit"]);
});

it("says a page opened offline once, when the server can be reached, however often the network goes after that", () => {
  show("a", false);
  expect(said()).toEqual([]);
  show("a");
  show("a", false);
  show("a");
  expect(said()).toEqual(["/pages/a/visit"]);
});

it("says it again when the server was out of reach, not when it refused", async () => {
  vi.mocked(api).mockRejectedValueOnce(new ApiError(0, "offline", ""));
  show("a");
  await Promise.resolve();
  show("a", false);
  show("a");
  expect(said()).toHaveLength(2);

  vi.mocked(api).mockRejectedValueOnce(new ApiError(404, "not_found", ""));
  show("b");
  await Promise.resolve();
  show("b", false);
  show("b");
  expect(said()).toHaveLength(3);
});
