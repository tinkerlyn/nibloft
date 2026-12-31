import { expect, it } from "vitest";
import { commentParts, commentTime, projectDiscussion, shownParts } from "../../src/discussion/model";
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

it("shows a comment with formatting as its text, with the pages it links to by name, and one without as it was written", () => {
  const body = "**See** [@](/page/0b4f1c1e-0000-4000-8000-000000000001) and [the log](https://example.com), <@ada> \\*";
  const shown = (format?: "markdown") =>
    shownParts({ body, format }, new Map([["ada", "Ada"]]), () => "WEB-12 Fix login")
      .map(({ text }) => text)
      .join("");
  expect(shown("markdown")).toBe("See WEB-12 Fix login and the log, @Ada *");
  expect(shown()).toBe(body.replace("<@ada>", "@Ada"));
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

it("counts a person once when the server's answer has the reaction already that is still on its way here", () => {
  const mine = [{ sign: "heart", people: [{ id: "me", name: "Ada" }] }];
  const shown = (reactions: unknown, given: boolean) => {
    const comments = [{ id: "c", authorId: "other", body: "Shall we?", reactions }];
    const command = { type: "comment.react", payload: { id: "c", sign: "heart", given } };
    const entry = { id: "0197a000-0000-7000-8000-000000000000", state: "sent", reason: null, review_values: {}, effect: { personal: { threadId: "t", authorName: "Ada" } }, command };
    const cache = { status: "ready", canComment: true, threads: [{ id: "t", comments }], entries: [entry] } as unknown as DiscussionCache;
    return projectDiscussion(cache, "me").threads[0]!.comments[0]!.reactions;
  };
  expect([shown(undefined, true), shown(mine, true)]).toEqual([mine, mine]);
  expect([shown(undefined, false), shown(mine, false)]).toEqual([undefined, undefined]);
});

it("keeps the threads by age, as the web does, when an answer comes to one of them; the resolved ones are last", () => {
  const comment = (id: string, day: number) => ({ id, body: id, authorName: "Ada", authorId: "ada", authorAvatarUrl: null, createdAt: `2026-12-${day}`, editedAt: null });
  const thread = (id: string, day: number, resolvedAt: string | null = null, ...answers: ReturnType<typeof comment>[]) =>
    ({ id, pageId: "page", target: null, anchor: null, quote: "", resolvedAt, resolvedByName: null, comments: [comment(`${id}-1`, day), ...answers] });
  const shown = (threads: ReturnType<typeof thread>[]) =>
    projectDiscussion({ status: "ready", canComment: true, entries: [], threads }, "me").threads.map(({ id }) => id);
  expect(shown([thread("a", 10, "2026-12-20"), thread("b", 11), thread("c", 12), thread("d", 13)])).toEqual(["b", "c", "d", "a"]);
  expect(shown([thread("a", 10, "2026-12-20"), thread("b", 11), thread("c", 12, null, comment("answer", 21)), thread("d", 13)])).toEqual(["b", "c", "d", "a"]);
});
