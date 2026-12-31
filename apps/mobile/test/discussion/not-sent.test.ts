import { expect, it } from "vitest";
import { describeNotSent } from "../../src/sidebar/notSent";
import { indexCatalog, type Translate } from "../../src/sidebar/model";
import type { NotSent, PageFrame } from "../../src/sync/types";

const t: Translate = (key) => key;
const page: PageFrame = {
  type: "page",
  id: "page",
  workspaceId: "space",
  parentId: null,
  title: "Field notes",
  icon: null,
  pageType: null,
  role: "full",
  kind: "page",
  position: 0,
  tree: { section: "space", parentId: null, createdAt: 0, spaceRow: null, sharedGrant: null },
};
const catalog = (page?: PageFrame) =>
  indexCatalog({ spaces: [], favorites: [], recents: [], shared: page ? [{ page, children: [] }] : [], sidebar: undefined });
const reply: NotSent = {
  command: { type: "comment.reply", id: "reply", payload: { id: "thread", body: "The unsent reply" }, base: {}, dependsOn: [] },
  personal: { pageId: "page", authorName: "Ada" },
  reason: "no_permission",
  values: {},
  outcome: null,
};

it.each([
  ["no_permission", "mobileDiscussion.noPermission"],
  ["target_deleted", "mobileDiscussion.threadGone"],
  ["conflicted", "mobileDiscussion.conflict"],
  ["validation", "mobileDiscussion.invalidComment"],
  ["comments_unavailable", "mobileDiscussion.commandsUnavailable"],
  ["unknown", "mobileDiscussion.replyHeld"],
])("describes a %s refusal using the scoped page title and authored reply", (reason, message) => {
  expect(describeNotSent({ ...reply, reason }, catalog(page), t)).toMatchObject({
    title: "Field notes",
    label: "mobileDiscussion.reply",
    intent: "The unsent reply",
    message,
    copyText: "The unsent reply",
    canRetry: reason !== "target_deleted",
  });
});

it("offers the reply text but hides Retry when the page is gone or now read-only", () => {
  expect(describeNotSent(reply, catalog(), t)).toMatchObject({
    title: "mobileDiscussion.unavailablePageTitle",
    canRetry: false,
    copyText: "The unsent reply",
  });
  expect(describeNotSent(reply, catalog({ ...page, role: "viewer" }), t).canRetry).toBe(false);
  expect(describeNotSent({ ...reply, reason: "comment_delivery_unconfirmed" }, catalog(page), t).canRetry).toBe(false);
});

it.each([
  [true, "comments.resolve"],
  [false, "comments.reopen"],
] as const)("labels resolve=%s", (resolved, label) => {
  const command: NotSent["command"] = {
    type: "comment.resolve",
    id: "action",
    payload: { id: "thread", resolved },
    base: { resolved: "revision" },
    dependsOn: [],
  };
  expect(describeNotSent({ ...reply, command }, catalog(page), t)).toMatchObject({ label, intent: undefined, copyText: undefined });
});

it.each([
  ["conflicted", "mobileDiscussion.editConflict", true],
  ["target_deleted", "mobileDiscussion.commentGone", false],
  ["comment_page_gone", "mobileDiscussion.pageGone", false],
  ["comment_not_cached", "mobileDiscussion.noCache", true],
  ["comment_generation_changed", "mobileDiscussion.serverRestored", true],
  ["comment_session_changed", "mobileDiscussion.sessionChanged", true],
  ["dependency_failed", "mobileDiscussion.prerequisiteFailed", true],
  ["validation", "mobileDiscussion.invalidWrite", true],
] as const)("shows a held edit's text, current version, and retry choice for %s", (reason, message, canRetry) => {
  const command: NotSent["command"] = {
    type: "comment.edit",
    id: "edit",
    payload: { id: "comment", body: "My edit" },
    base: {},
    dependsOn: [],
  };
  expect(describeNotSent({ ...reply, command, reason, values: { body: { intent: "My edit", current: "Server edit" } } }, catalog(page), t)).toMatchObject({
    label: "comments.edit",
    message,
    canRetry,
    intent: "My edit",
    copyText: "My edit",
    current: "Server edit",
  });
});

it.each(["delivery_unconfirmed_after_reset", "delivery_unconfirmed_after_expiry"])("keeps a create draft without offering another send after %s", (reason) => {
  const command: NotSent["command"] = {
    type: "comment.create",
    id: "create",
    payload: { id: "thread", commentId: "comment", pageId: "page", body: "New thread" },
    base: {},
    dependsOn: [],
  };
  expect(describeNotSent({ ...reply, command, reason }, catalog(page), t)).toMatchObject({
    label: "mobileDiscussion.startThread",
    copyText: "New thread",
    canRetry: false,
  });
});

it("says that a reaction was not given, with its sign, and offers no second try", () => {
  const reaction: NotSent = {
    command: { type: "comment.react", id: "react", payload: { id: "comment", sign: "thumbs_up", given: true }, base: {}, dependsOn: [] },
    personal: { pageId: "page", authorName: "Ada" },
    reason: "reaction_refused",
    values: {},
    outcome: null,
  };
  expect(describeNotSent(reaction, catalog(page), t)).toMatchObject({
    title: "Field notes",
    label: "comments.react",
    intent: "👍 comments.reaction.thumbs_up",
    message: "mobileDiscussion.reactionRefused",
    canRetry: false,
    copyText: undefined,
  });
  const back: NotSent = { ...reaction, command: { ...reaction.command, payload: { id: "comment", sign: "thumbs_up", given: false } } as NotSent["command"] };
  expect(describeNotSent(back, catalog(page), t).label).toBe("mobileDiscussion.takeBackReaction");
});

it("shows a comment with formatting without its signs, a page by its title only when the iPad has it, and copies the words", () => {
  const linked = "0b4f1c1e-8a55-4d1c-9a0c-0f6b7f4f9a12";
  const command: NotSent["command"] = {
    type: "comment.reply",
    id: "reply",
    payload: { id: "thread", body: `**See** [@](/page/${linked})\n\n- one`, format: "markdown" },
    base: {},
    dependsOn: [],
  };
  const shown = (pages: PageFrame) => describeNotSent({ ...reply, command }, catalog(pages), t);
  expect(shown({ ...page, id: linked, title: "The plan" }).intent).toBe("See The plan\n- one");
  expect(shown(page).intent).not.toMatch(/\*\*|\/page\//);
  expect(shown(page).intent).not.toContain("The plan");
  // A plain one stays as it was typed.
  const plain = { ...command, payload: { id: "thread", body: "2 ** 3 **" } } as NotSent["command"];
  expect(describeNotSent({ ...reply, command: plain }, catalog(page), t).intent).toBe("2 ** 3 **");
});
