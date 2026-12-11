import { expect, it } from "vitest";
import { commentParts, commentTime, projectDiscussion } from "../../src/discussion/model";
import type { DiscussionCache } from "../../src/sync/personal/discussion";

it("uses the time for today and the short date for previous days", () => {
  const now = new Date(2026, 11, 10, 12).getTime();
  const today = new Date(2026, 11, 10, 11, 4).toISOString();
  const yesterday = new Date(2026, 11, 9, 18, 30).toISOString();
  expect(commentTime(today, "fr", now)).toEqual({ display: "11:04", accessibility: "10 décembre 2026 à 11:04" });
  expect(commentTime(yesterday, "fr", now)).toEqual({ display: "9 déc.", accessibility: "9 décembre 2026 à 18:30" });
});

it("renders known and unknown structured mentions and preserves a typed name", () => {
  expect(commentParts("Hello <@ada> and <@unknown>. @Luca", new Map([["ada", "Ada"]]))).toEqual([
    { text: "Hello ", mention: false },
    { text: "@Ada", mention: true },
    { text: " and ", mention: false },
    { text: "@?", mention: true },
    { text: ". @Luca", mention: false },
  ]);
});

it("projects one comment when a server reply ID already exists and keeps clock-skew work in the held list", () => {
  const id = "018ef472-27f0-7000-8000-000000000001";
  const revision = "0.0." + "a".repeat(64) + "." + "b".repeat(64);
  const target = { id: "thread", revision, fields: { commentId: { revision, value: "received" } } };
  const entry: DiscussionCache["entries"][number] = {
    sequence: 1,
    id,
    generation: "generation",
    session: "session",
    state: "applied",
    reason: null,
    base_values: {},
    review_values: {},
    wire_command: null,
    receipt_visible: 1,
    effect: { personal: { pageId: "page", authorName: "Ada" } },
    command: { type: "comment.reply", id, payload: { id: "thread", body: "Same reply" }, base: {}, dependsOn: [] },
    receipt: { id, outcome: "applied", target },
  };
  const projection = projectDiscussion(
    {
      status: "ready",
      canComment: true,
      entries: [entry, { ...entry, state: "queued", receipt: null, reason: "clock_skew" }],
      threads: [
        {
          id: "thread",
          pageId: "page",
          target: null,
          anchor: null,
          quote: "",
          resolvedAt: null,
          resolvedByName: null,
          comments: [
            { id: "received", body: "Same reply", authorName: "Ada", authorId: "ada", authorAvatarUrl: null, createdAt: "2026-12-10", editedAt: null },
          ],
        },
      ],
    },
    "ada",
  );
  expect(projection.threads[0]!.comments.map(({ id }) => id)).toEqual(["received"]);
  expect(projection.held).toMatchObject([{ id, reason: "clock_skew" }]);
});
