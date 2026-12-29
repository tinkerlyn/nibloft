import { expect, it } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { Gathering, LaneClosed, Lanes } from "../../src/downloads/lanes";
import { MOBILE_ASSET_DOWNLOADS_PER_MINUTE, MOBILE_DOCUMENT_CHANGES_PER_MINUTE, MOBILE_DOCUMENT_SNAPSHOTS_PER_MINUTE } from "../../src/reuse/contracts";

function lanes() {
  const clock = { now: 1_000_000 };
  return { clock, lanes: new Lanes(() => clock.now) };
}
const throttled = (retryAfterMs?: number) => new ConnectionError("throttled", { status: 429, retryAfterMs });
const broken = () => new ConnectionError("server_error", { status: 503 });

it("keeps the background to the pace the server accepts, and says when the next request may go", () => {
  const { clock, lanes: all } = lanes();
  for (let i = 0; i < MOBILE_DOCUMENT_SNAPSHOTS_PER_MINUTE; i++) {
    expect(all.next("texts")).toBe(0);
    all.take("texts");
    clock.now += 1_000;
  }
  // The first of them leaves the minute a second after it, for the time it took to arrive.
  expect(all.next("texts")).toBe(1_000_000 + 61_000);
  // The others have counts of their own, and an open page doesn't wait for the background's pace.
  expect(all.next("lists")).toBe(0);
  for (let i = 0; i < 100; i++) all.take("text");
  expect(all.next("text")).toBe(0);
  clock.now = 1_061_000;
  expect(all.next("texts")).toBe(0);
  all.take("texts");
  expect(all.next("texts")).toBe(1_062_000);
});

it("leaves an open page a part of what it shares with the background", () => {
  const { lanes: all } = lanes();
  let files = 0;
  for (; !all.next("files"); files++) all.take("files");
  let checks = 0;
  for (; !all.next("checks"); checks++) all.take("checks");
  expect(files).toBeLessThan(MOBILE_ASSET_DOWNLOADS_PER_MINUTE);
  expect(checks).toBeLessThan(MOBILE_DOCUMENT_CHANGES_PER_MINUTE);
  expect(all.next("files", false)).toBe(0);
  expect(all.next("checks", false)).toBe(0);
});

it("waits after a refusal for as long as the server says, whoever asks, and does not call it a problem", () => {
  const { clock, lanes: all } = lanes();
  all.failed("texts", throttled(42_000));
  expect(all.next("texts")).toBe(clock.now + 42_000);
  expect(all.next("texts", false)).toBe(clock.now + 42_000);
  expect(all.next("lists")).toBe(0);
  // The connection came back, or somebody tapped "Try again": the server still counts.
  all.reopen();
  expect(all.next("texts")).toBe(clock.now + 42_000);
  for (let i = 0; i < 5; i++) all.failed("texts", throttled(1_000));
  expect(all.troubled).toBe(false);
});

it("waits longer after each failure, a minute at most, says so after three, and starts afresh with the connection", () => {
  const { clock, lanes: all } = lanes();
  const waits = Array.from({ length: 8 }, () => {
    all.failed("lists", broken());
    return all.next("lists") - clock.now;
  });
  expect(waits).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]);
  expect(all.troubled).toBe(true);
  all.reopen();
  expect(all.next("lists")).toBe(0);
  expect(all.troubled).toBe(false);
  all.failed("lists", broken());
  all.failed("lists", broken());
  expect(all.troubled).toBe(false);
  all.failed("lists", broken());
  expect(all.troubled).toBe(true);
  all.answered("lists");
  expect(all.troubled).toBe(false);
});

it("does not stay closed when the clock is put back", () => {
  const { clock, lanes: all } = lanes();
  clock.now = 1_000_000_000;
  for (let i = 0; i < MOBILE_DOCUMENT_SNAPSHOTS_PER_MINUTE; i++) all.take("texts");
  clock.now -= 86_400_000;
  expect(all.next("texts")).toBe(0);
  // Nor after a refusal: what the server said counts from the new time, at most.
  all.failed("texts", throttled(30_000));
  clock.now -= 3_600_000;
  expect(all.next("texts")).toBe(clock.now + 30_000);
  clock.now += 29_000;
  expect(all.next("texts")).toBe(clock.now + 1_000);
  clock.now += 1_000;
  expect(all.next("texts")).toBe(0);
});

it("sends one request for all pages once each has asked or left, and gives each its own answer", async () => {
  const sent: string[][] = [];
  const own = new Error("this page only");
  const gathering = new Gathering<{ pageId: string }, string>(4, async (requests) => {
    sent.push(requests.map(({ pageId }) => pageId));
    return new Map<string, string | Error>([
      ["a", "text a"],
      ["b", own],
    ]);
  });
  const answers = ["a", "b", "later"].map((pageId) => gathering.ask({ pageId }));
  const settled = Promise.allSettled(answers);
  await Promise.resolve();
  expect(sent).toEqual([]);
  gathering.leave();
  const [a, b, later] = await settled;
  expect(sent).toEqual([["a", "b", "later"]]);
  expect(a).toEqual({ status: "fulfilled", value: "text a" });
  expect(b).toEqual({ status: "rejected", reason: own });
  expect(later).toMatchObject({ status: "rejected", reason: expect.any(LaneClosed) });
  // Nobody needed anything: no request.
  const none = new Gathering<{ pageId: string }, string>(1, async () => expect.unreachable());
  none.leave();
});
