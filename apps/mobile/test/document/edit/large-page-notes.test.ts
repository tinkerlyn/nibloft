import { randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { prependDocumentEdit } from "../../../src/document/edit/journal";
import { emptyRecord } from "../../../src/document/edit/record";
import { refuse } from "./fake-server";
import { deleteFirst, LIMIT, opened, rowWaits } from "./large-page-fixture";
import { author } from "./session-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

/** Edges of the note that a page's edits wait for a smaller page (`large-page.test.ts` has the rest). */
vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const HOUR = 3_600_000;

/** The page's rows wait for a read of the whole page, which the server or something before it refuses. */
async function refused(refuseRead?: () => ReturnType<typeof refuse>) {
  const page = await rowWaits(cleanup);
  deleteFirst(page, cleanup);
  if (refuseRead) page.w.fault.snapshot = page.w.fault.senderSnapshot = refuseRead;
  else page.w.server.replyLimit = LIMIT;
  const pane = await opened(page.d);
  cleanup.push(async () => pane.close());
  await page.w.time.advance(HOUR);
  return page;
}
const told = async ({ d }: Awaited<ReturnType<typeof refused>>) => (await d.drafts.editorBlock("p"))?.unsentTooLarge ?? false;

it("says nothing of a 413 that does not name the page's size, as a proxy's", async () => {
  const page = await refused(() => refuse(413, "payload_too_large"));
  expect((await page.d.rows()).length).toBeGreaterThan(0);
  expect(await told(page)).toBe(false);
});

it("counts one edit of the person's beside text the server lost", async () => {
  const page = await refused();
  const { w, d } = page;
  const writer = author();
  await d.replica.write(function* (tx) {
    const update = writer.append("the server lost this");
    const target = { pageId: "p", session: w.catalog.session, generation: w.catalog.generation };
    yield* prependDocumentEdit(tx, { ...target, operationId: w.newId(), update, typed: "the server lost this", record: emptyRecord("server") });
  });
  writer.destroy();
  expect((await d.rows()).map(({ server }) => Boolean(server))).toEqual([true, false]);
  expect(await told(page)).toBe(true);
});

it("tells every pane that shows the page and no other, until it stops listening", async () => {
  const page = await refused();
  const { w, d } = page;
  const [one, two, other] = [vi.fn(), vi.fn(), vi.fn()];
  const stopOne = d.drafts.subscribeEditor("p", one);
  const stops = [d.drafts.subscribeEditor("p", two), d.drafts.subscribeEditor("other", other)];
  cleanup.push(async () => stops.forEach((stop) => stop()));
  const reset = () => [one, two, other].forEach((read) => read.mockClear());
  const touch = () =>
    d.replica.write(function* (tx) {
      yield* tx.run({ table: "document_edits", key: "p" }, "UPDATE document_edits SET server = server WHERE page_id = 'p'", []);
    });
  await touch();
  expect([one, two, other].map((read) => read.mock.calls.length)).toEqual([1, 1, 0]);

  reset();
  stopOne();
  await touch();
  expect([one, two, other].map((read) => read.mock.calls.length)).toEqual([0, 1, 0]);

  reset();
  w.server.replyLimit = 4 * 1024 * 1024;
  await w.time.advance(HOUR);
  expect(await told(page)).toBe(false);
  expect(one).not.toHaveBeenCalled();
  expect(two).toHaveBeenCalled();
  expect(other).not.toHaveBeenCalled();
});
