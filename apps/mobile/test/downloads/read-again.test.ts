import { expect, it, onTestFinished, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { catalog, fixture, page, space } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

it("fetches the open page's body again under the version it has, and names it anew", async () => {
  const root = makeTestTempDir("nibloft-read-again-");
  const f = await fixture(root);
  onTestFinished(async () => {
    await f.close();
    await removeTestTempDir(root);
  });
  await catalog(f.replica, [space(), page("note"), page("closed")]);
  // Nothing is fetched for a page nobody has open.
  await f.queue.readAgain("note");
  await f.queue.settled();
  expect(f.calls.bodies).toEqual([]);
  const close = f.queue.viewPage("note");
  await f.queue.settled();
  const first = await f.queue.readDocument("note");
  expect(first).toMatchObject({ version: "1", shown: "1" });

  // The room says that the text changed: the server has not saved it, so the version is the same. No probe is made.
  await f.queue.readAgain("note");
  await f.queue.settled();
  expect(f.calls.bodies).toEqual(["note", "note"]);
  expect(f.calls.changes).toEqual([]);
  const again = await f.queue.readDocument("note");
  expect(again).toMatchObject({ version: "1" });
  expect(again!.shown).not.toBe(first!.shown);
  expect((await f.queue.readDocument("note"))!.shown).toBe(again!.shown);
  // The page stays readable while the body is on its way.
  expect(f.queue.getSnapshot().pages.get("note")?.readiness).toMatchObject({ status: "ready" });

  // A newer version is stored as always.
  f.setVersion("2");
  await f.queue.readAgain("note");
  await f.queue.settled();
  expect(await f.queue.readDocument("note")).toMatchObject({ version: "2" });
  expect(f.calls.bodies).toHaveLength(3);

  // A page an editing session holds is the session's to read, and a closed one is not read.
  const release = f.queue.holdForEditing("note");
  await f.queue.readAgain("note");
  release();
  close();
  await f.queue.readAgain("note");
  await f.queue.settled();
  expect(f.calls.bodies).toHaveLength(3);

  // Offline it waits for the connection.
  const reopen = f.queue.viewPage("note");
  await f.queue.settled();
  const before = f.calls.bodies.length;
  f.network("offline");
  await f.queue.readAgain("note");
  await f.queue.settled();
  expect(await f.queue.readDocument("note")).toMatchObject({ version: "2" });
  expect(f.calls.bodies).toHaveLength(before);
  f.network("online");
  await f.queue.settled();
  expect(f.calls.bodies).toHaveLength(before + 1);
  reopen();
});
