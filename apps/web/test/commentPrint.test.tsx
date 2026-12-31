// Comments drawn only when printing starts, on a tab never opened: what they still load is marked, for the printing to wait.
import type { CommentThread, LinkedPages } from "@nibloft/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { CommentsPanel } from "../src/comments/CommentsPanel";
import type { TinyNode } from "./tinyDom";

const { asked, listed } = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  tinyDom();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("location", { origin: "https://nibloft.test", host: "nibloft.test", protocol: "https:", pathname: "/", search: "", hash: "" });
  return { asked: new Map<string, (answer: unknown) => void>(), listed: { threads: [] as object[] } };
});
vi.mock("../src/lib/api", async (original) => ({
  ...(await original<object>()),
  api: (path: string) => new Promise((resolve) => asked.set(path, resolve)),
}));
vi.mock("../src/comments/queries", () => ({ useComments: () => ({ data: listed.threads, isSuccess: true }), useThreadUpdate: () => async () => undefined }));
vi.mock("../src/lib/session", async (original) => ({ ...(await original<object>()), useSession: () => ({ user: { id: "me" } }) }));
vi.mock("../src/lib/branding", () => ({}));

const ITEM = "0b4f1c1e-8a55-4d1c-9a0c-0f6b7f4f9a11";
const SECRET = "1c4f1c1e-8a55-4d1c-9a0c-0f6b7f4f9a22";
const comment = (id: string, body: string) => ({
  id,
  authorId: "ann",
  authorName: "Ann",
  body,
  format: "markdown",
  files: [],
  createdAt: "2026-12-30T10:00:00Z",
});

it("marks its links until their titles are there, and the names of people", async () => {
  listed.threads = [
    {
      id: "t",
      anchor: null,
      quote: "",
      resolvedAt: null,
      comments: [comment("a", `See [@](/page/${ITEM})`), comment("b", `[@](/page/${SECRET})`), comment("c", "<@ann>")],
    },
  ] as unknown as CommentThread[];
  const shown = document.createElement("div") as unknown as TinyNode;
  const root = createRoot(shown as unknown as Element);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, networkMode: "always" } } })}>
        <MemoryRouter>
          <CommentsPanel
            inline
            pageId="p"
            canComment={false}
            canDeleteAll={false}
            active={null}
            onActive={() => {}}
            draft={null}
            onDraftDone={() => {}}
            onPassage={() => {}}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  const waiting = () => shown.having("data-print-wait").length;
  const words = (id: string) => shown.having("data-comment").find(({ attributes }) => attributes["data-comment"] === id)!.textContent;
  const answer = (path: string, value: unknown) =>
    act(async () => {
      asked.get(path)!(value);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  // First the code that draws formatting: until then the signs of the comment stand there.
  expect(waiting()).toBeGreaterThan(0);
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(shown.having("data-page-link")).toHaveLength(2);
  }, 20_000);
  expect(words("a")).toMatch(/…$/);
  expect(waiting()).toBe(3);
  await answer("/users", { users: [{ id: "ann", name: "Ann" }] });
  expect(words("c")).toMatch(/@Ann$/);
  expect(waiting()).toBe(2);
  const pages = [{ id: ITEM, title: "Fix login", icon: null, kind: "row", pageType: "document", parentId: "db" }];
  await answer("/pages/p/comments/links", { pages, unavailable: [SECRET], items: { [ITEM]: { key: "WEB-12", status: null } } } as unknown as LinkedPages);
  expect(words("a")).toMatch(/WEB-12 Fix login$/);
  // One that may not be read says so, on paper as on the screen, and nothing waits for it.
  expect(words("b")).toMatch(/🔒 Page not found$/);
  expect(waiting()).toBe(0);
  await act(async () => root.unmount());
});
