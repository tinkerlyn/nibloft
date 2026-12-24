import { randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { page } from "../../downloads/fixtures";
import { refuse } from "./fake-server";
import { scanReplica } from "./replica-scan";
import { author, paragraphs, world } from "./session-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));
vi.setConfig({ testTimeout: 60_000 });

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const LOST = "qzxlosttext";

it("Discard is final when a body the server sent before its loss arrives after it", async () => {
  const w = await world(cleanup, [page("p")]);
  const browser = author();
  w.server.web("p", browser.append("alpha"));
  const before = browser.state();
  const d = await w.launch({ realQueue: true });
  await d.replica.write((tx) => tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind, id) VALUES ('page', 'p')"));
  const pane = d.open();
  await d.settle();
  w.server.web("p", browser.append(LOST));
  const after = browser.state();
  const sequence = w.server.sequence("p");
  browser.destroy();
  const probes = async (count: number) => {
    for (let probe = 0; probe < count; probe++) {
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      await d.send();
    }
  };
  await probes(1);
  w.fault.send = () => refuse(500, "internal");
  w.server.restore("p", before);
  await probes(1);
  expect(await d.rows()).toMatchObject([{ typed: "", server: true }]);
  // The queue's request for the body was answered before the loss, and Discard commits before the answer is stored.
  const snapshot = w.server.snapshot.bind(w.server);
  const position = w.server.sequence.bind(w.server);
  let discarding: Promise<void> | undefined;
  w.server.sequence = () => sequence;
  w.server.snapshot = () => {
    w.server.snapshot = snapshot;
    w.server.sequence = position;
    discarding = d.drafts.discardEdits("p");
    const doc = new Y.Doc();
    Y.applyUpdate(doc, after);
    const reply = { update: Y.encodeStateAsUpdate(doc), stateVector: Y.encodeStateVector(doc) };
    doc.destroy();
    return reply;
  };
  pane.close();
  d.queue!.wake();
  for (let wait = 0; wait < 6 && !discarding; wait++) {
    await w.time.advance(1_000);
    await d.settle();
  }
  expect(discarding).toBeDefined();
  await discarding;
  await d.settle();
  expect(await scanReplica(d.replica, [LOST])).toEqual([]);
  w.fault.send = undefined;
  d.drafts.sender.resume();
  const again = d.open();
  await d.settle();
  await probes(4);
  expect(paragraphs(w.server.doc("p"))).toEqual(["alpha"]);
  expect(again.text()).toEqual(["alpha"]);
});
