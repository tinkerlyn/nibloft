// What is being written in the comments of a page, when the place they stand in goes and comes back: another tab, or another arrangement.
// And which of them go on paper.
import { t, type CommentThread } from "@nibloft/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CommentDraftsContext, CommentsPanel, type CommentDrafts } from "../src/comments/CommentsPanel";
import type { TinyNode } from "./tinyDom";

const { sent } = await vi.hoisted(async () => {
  const { tinyDom } = await import("./tinyDom");
  tinyDom();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("location", { origin: "https://nibloft.test", host: "nibloft.test", protocol: "https:", pathname: "/", search: "", hash: "" });
  return { sent: vi.fn(async () => undefined) };
});
const thread = {
  id: "t",
  anchor: null,
  quote: "",
  resolvedAt: null,
  comments: [{ id: "c", authorId: "me", authorName: "Me", body: "First", createdAt: "2026-12-30T10:00:00Z" }],
} as unknown as CommentThread;
const listed = vi.hoisted(() => ({ threads: [] as object[] }));
vi.mock("../src/comments/queries", () => ({ useComments: () => ({ data: listed.threads, isSuccess: true }), useThreadUpdate: () => sent }));
vi.mock("../src/lib/session", async (original) => ({ ...(await original<object>()), useSession: () => ({ user: { id: "me" } }) }));
vi.mock("../src/lib/queries", async (original) => ({ ...(await original<object>()), useUserDirectory: () => ({ data: [] }) }));
vi.mock("../src/lib/branding", () => ({}));

let root: Root;
let shown: TinyNode;
let drafts: CommentDrafts;
beforeEach(() => {
  drafts = new Map();
  listed.threads = [thread];
  shown = document.createElement("div") as unknown as TinyNode;
  root = createRoot(shown as unknown as Element);
});
afterEach(() => act(() => root.unmount()));
const draw = (open: boolean, canDeleteAll = false) =>
  act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <CommentDraftsContext.Provider value={drafts}>
          {open && <CommentsPanel inline pageId="p" canComment canDeleteAll={canDeleteAll} active="t" onActive={() => {}} draft={null} onDraftDone={() => {}} onPassage={() => {}} />}
        </CommentDraftsContext.Provider>
      </QueryClientProvider>,
    ),
  );
const propsOf = (node: TinyNode) => (node as unknown as Record<string, any>)[Object.keys(node).find((key) => key.startsWith("__reactProps$"))!];
/** The reply to the open thread, and the comment on the page. */
const fields = () => shown.having("data-comment-input").map(propsOf);
const values = () => fields().map(({ value }) => value);
const write = (at: number, value: string) => act(async () => fields()[at].onChange({ target: { value, selectionStart: value.length } }));

it("keeps a reply and a comment that aren't sent, each in its field, and forgets one that is", async () => {
  await draw(true);
  await write(0, "Half a reply");
  await write(1, "Half a comment");
  await draw(false);
  expect(fields()).toEqual([]);
  await draw(true);
  expect(values()).toEqual(["Half a reply", "Half a comment"]);
  await act(async () => fields()[0].onKeyDown({ key: "Enter", preventDefault() {} }));
  expect(sent).toHaveBeenCalledTimes(1);
  await draw(false);
  await draw(true);
  expect(values()).toEqual(["", "Half a comment"]);
});

it("keeps resolved comments off the paper, also while they are shown", async () => {
  const resolved = { ...thread, id: "r", resolvedAt: "2026-12-30T11:00:00Z" };
  const offPaper = (attribute: string) => shown.having(attribute).map(({ attributes }) => attributes["class"]!.split(" ").includes("print:hidden"));
  // "t" is the thread that is picked, which shows it although it is resolved.
  listed.threads = [thread, { ...resolved, id: "other" }];
  await draw(true);
  expect([offPaper("data-comments-section"), offPaper("data-thread")]).toEqual([[false], [false]]);
  listed.threads = [
    { ...thread, id: "open" },
    { ...resolved, id: "t" },
  ];
  await draw(true);
  expect([offPaper("data-comments-section"), offPaper("data-thread")]).toEqual([[false], [false, true]]);
  // Nothing but resolved ones: not the heading either.
  listed.threads = [{ ...resolved, id: "t" }];
  await draw(true);
  expect([offPaper("data-comments-section"), offPaper("data-thread")]).toEqual([[true], [true]]);
});

it("offers to delete the comment of somebody else only with full access to the page", async () => {
  const menus = () => shown.having("aria-label").filter(({ attributes }) => attributes["aria-label"] === t("comments.options")).length;
  await draw(true);
  expect(menus()).toBe(1);
  listed.threads = [{ ...thread, comments: [{ ...thread.comments[0]!, authorId: "other" }] }];
  await draw(true);
  expect(menus()).toBe(0);
  await draw(true, true);
  expect(menus()).toBe(1);
});
