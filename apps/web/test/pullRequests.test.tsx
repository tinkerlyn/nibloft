// Pull requests on the card of an item, in "Link item", and a name for its branch.
import { t, type DatabaseProperty } from "@nibloft/shared";
import type { PullOfItem } from "@nibloft/shared/github";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "../src/lib/api";
import { setSpaceFeatures } from "../src/lib/features";
import { copyBranchName } from "../src/trackers/branchName";
import { CardPulls, PullRequestForm } from "../src/trackers/PullRequests";
import { TinyNode } from "./tinyDom";

const { world } = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  tinyDom();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  return { world: { asked: [] as string[], answer: undefined as unknown, copied: [] as string[], toasts: [] as string[] } };
});
vi.mock("../src/lib/api", async (original) => ({
  ...(await original<object>()),
  api: async (path: string) => {
    world.asked.push(path);
    if (world.answer instanceof Error) throw world.answer;
    return world.answer;
  },
}));
vi.mock("../src/lib/browser", async (original) => ({
  ...(await original<object>()),
  copyText: async (text: string, allowed = () => true) => allowed() && !!world.copied.push(text),
}));
vi.mock("../src/components/Toasts", () => ({ toast: ({ text }: { text: string }) => void world.toasts.push(text), toastError: () => {} }));

const FEATURE = "/features/product_management";
// For the field that is ready to type in.
Object.assign(TinyNode.prototype, { focus() {} });
let root: Root;
let shown: TinyNode;
let qc: QueryClient;
beforeEach(() => {
  Object.assign(world, { asked: [], answer: undefined, copied: [], toasts: [] });
  shown = document.createElement("div") as unknown as TinyNode;
  root = createRoot(shown as unknown as Element);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(async () => {
  await act(async () => root.unmount());
});
const settle = () => act(() => new Promise((done) => setTimeout(done, 30)));
const draw = async (what: ReactNode) => {
  await act(async () => root.render(<QueryClientProvider client={qc}>{what}</QueryClientProvider>));
  await settle();
};
type Props = Record<string, unknown> & { onClick: () => void; onChange: (event: unknown) => void; onSubmit: (event: unknown) => void };
const all = (name: string) =>
  shown
    .all()
    .filter((node) => node.nodeName.toLowerCase() === name)
    .map((node) => ({ text: node.textContent, props: (Object.entries(node).find(([key]) => key.startsWith("__reactProps"))?.[1] ?? {}) as Props }));

it("a card says how its pull requests are; all cards of a board ask once, and one without any says nothing", async () => {
  const pulls: Record<string, PullOfItem[]> = {
    one: [{ number: 41, state: "open" }],
    two: [
      { number: 42, state: "merged" },
      { number: 43, state: "open" },
    ],
  };
  world.answer = { pulls };
  const cards = (
    <>
      {["one", "two", "none"].map((id) => (
        <CardPulls key={id} databaseId="db" rowId={id} />
      ))}
    </>
  );
  await draw(cards);
  expect(all("p").map(({ text, props }) => [text, props.title])).toEqual([
    ["#41 · open", "#41 · open"],
    ["1 of 2 merged", "#42 · merged, #43 · open"],
  ]);
  expect(world.asked).toEqual([`${FEATURE}/databases/db/pull-requests`]);
  // Merged: as lib/live.ts asks again.
  world.answer = { pulls: { one: [{ number: 41, state: "merged" }] } };
  await act(() => qc.invalidateQueries({ queryKey: ["pull-requests"] }));
  await settle();
  expect(all("p").map(({ text }) => text)).toEqual(["#41 · merged"]);
  // Switched off, or no longer theirs.
  world.answer = new ApiError(404, "not_found", "Not found.");
  await act(() => qc.invalidateQueries({ queryKey: ["pull-requests"] }));
  await settle();
  expect(all("p")).toEqual([]);
});

const choice = (number: number, title: string | null, more = {}) => ({
  ...{ number, title, state: "open", repository: "acme/website", url: `https://github.com/acme/website/pull/${number}` },
  ...more,
});
const type = async (value: string) => {
  await act(async () => all("input")[0]!.props.onChange({ target: { value } }));
};
const submit = async () => {
  await act(async () => all("form")[0]!.props.onSubmit({ preventDefault() {} }));
  await settle();
};

it("one of the last pull requests is found by its number or title, and linked with a click", async () => {
  world.answer = { pulls: [choice(42, "Sign out"), choice(41, "Größe ändern", { state: "draft" })] };
  const [onAdd, onClose] = [vi.fn(async () => {}), vi.fn()];
  await draw(<PullRequestForm pageId="r" onAdd={onAdd} onClose={onClose} />);
  expect(world.asked).toEqual([`${FEATURE}/pages/r/pull-requests`]);
  const lines = () => all("button").map(({ text }) => text);
  expect(lines()).toEqual(["#42Sign outopen", "#41Größe änderndraft"]);
  await type("größe");
  expect(lines()).toEqual(["#41Größe änderndraft"]);
  await type("42");
  expect(lines()).toEqual(["#42Sign outopen"]);
  await act(async () => all("button")[0]!.props.onClick());
  await settle();
  expect(onAdd).toHaveBeenCalledExactlyOnceWith("https://github.com/acme/website/pull/42");
  expect(onClose).toHaveBeenCalledOnce();
});

it("an older one is linked by its address, and a refusal is said and keeps the form", async () => {
  world.answer = { pulls: [choice(42, null), choice(7, null, { repository: "acme/shop" })] };
  const onAdd = vi.fn(async () => {
    throw new ApiError(409, "link_exists", "Already linked.");
  });
  const onClose = vi.fn();
  await draw(<PullRequestForm pageId="r" onAdd={onAdd} onClose={onClose} />);
  // Without titles they are told apart by their repository.
  expect(all("button").map(({ text }) => text)).toEqual(["#42acme/websiteopen", "#7acme/shopopen"]);
  await type("nothing like it");
  expect(shown.textContent).toContain(t("github.choose.none"));
  await submit();
  expect(onAdd).not.toHaveBeenCalled();
  await type("github.com/acme/website/pull/3/files");
  expect(all("button").map(({ text }) => text)).toEqual([t("github.choose.address")]);
  await submit();
  expect(onAdd).toHaveBeenCalledExactlyOnceWith("https://github.com/acme/website/pull/3/files");
  expect(shown.textContent).toContain("Already linked.");
  expect(onClose).not.toHaveBeenCalled();
});

it("says that none are known", async () => {
  world.answer = { pulls: [] };
  await draw(<PullRequestForm pageId="r" onAdd={async () => {}} onClose={() => {}} />);
  expect(shown.textContent).toContain(t("github.choose.empty"));
});

it("copies a name for the branch of an item that has a key, where the feature is on", async () => {
  const column = (config: DatabaseProperty["config"]) => ({ id: "key", name: "ID", type: "unique_id", config, position: 0 }) as DatabaseProperty;
  const numbered = column({ prefix: "WEB", numberBy: { relationPropertyId: "project", keyPropertyId: "k" } });
  const row = { title: "Fix token refresh", values: { key: 12 }, keys: { key: "WEB-12" } };
  setSpaceFeatures([{ id: "a", features: ["product_management"] }, { id: "b" }]);
  await copyBranchName("a", [numbered], row)!();
  await copyBranchName("a", [column({ prefix: "TASK" })], { ...row, keys: undefined, title: "ログインを直す" })!();
  expect(world.copied).toEqual(["web-12-fix-token-refresh", "task-12"]);
  expect(world.toasts).toEqual(["Copied: web-12-fix-token-refresh", "Copied: task-12"]);
  // No access any more: nothing is copied, and nothing said.
  await copyBranchName("a", [numbered], row, () => false)!();
  expect([world.copied.length, world.toasts.length]).toEqual([2, 2]);
  for (const none of [
    copyBranchName("b", [numbered], row),
    copyBranchName(undefined, [numbered], row),
    copyBranchName("a", [], row),
    copyBranchName("a", [numbered], { ...row, values: {}, keys: {} }),
    // A number alone isn't recognised on GitHub.
    copyBranchName("a", [column({})], { ...row, keys: undefined }),
  ])
    expect(none).toBeNull();
});
