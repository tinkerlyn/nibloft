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
