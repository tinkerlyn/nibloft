import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { page } from "../../downloads/fixtures";
import { refuse } from "./fake-server";
import { author, world, type Launch, type World } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (b: Uint8Array) => (b.set(randomBytes(b.length)), b) }));
vi.setConfig({ testTimeout: 60_000 });
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const LOST = "qzxlosttext";
const startOf = (texts: string[]) => {
  const doc = new Y.Doc();
  writeContent(doc.getXmlFragment(DOCUMENT_FIELD), texts.map((text) => content.paragraph(null, text)) as ContentNode[]);
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
};
async function run(w: World, d: Launch, probes = 4) {
  w.fault.send = undefined;
  d.drafts.sender.resume();
  for (let probe = 0; probe < probes; probe++) {
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    await d.send();
  }
}
const probe = async (w: World, d: Launch, times = 1) => {
  for (let i = 0; i < times; i++) {
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
  }
};
/** Another person's change on the server, as a browser makes it. */
const webAppend = (w: World, text: string, id = "p") => {
  const browser = author();
  browser.receive(w.server.snapshot(id).update);
  w.server.web(id, browser.append(text));
  browser.destroy();
};

/**
 * What it costs that Discard takes the page's stored copy (`dropStoredPage`): each of these stayed on the iPad while it
 * did not. They record the price of a Discard that is final, not faults to undo (the README, "Not yet supported").
 */
const loss = async (then: (w: World, d: Launch, before: Uint8Array) => Promise<void> = async () => undefined) => {
  const w = await world(cleanup, [page("p")]);
  const before = startOf(["alpha"]);
  w.server.restore("p", before);
  const d = await w.launch({ realQueue: true });
  const pane = d.open();
  await d.settle();
  webAppend(w, LOST);
  await probe(w, d);
  w.fault.send = () => refuse(500, "internal");
  w.server.restore("p", before);
  await probe(w, d);
  expect(await d.rows()).toMatchObject([{ typed: "", server: true }]);
  await then(w, d, before);
  return { w, d, pane, before };
};
const discardAndRun = async (w: World, d: Launch) => {
  await d.drafts.discardEdits("p");
  d.sessions.session("p")!.retry();
  await d.settle();
  await run(w, d);
};

describe("still on the iPad after a Discard that takes the stored copy", () => {
  it.fails("someone else's three paragraphs that the server lost since the last read", async () => {
    const { w, d, pane, before } = await loss(async (w, d) => {
      for (let i = 0; i < 3; i++) webAppend(w, `colleague ${i}`);
      await probe(w, d);
    });
    w.server.restore("p", before);
    await discardAndRun(w, d);
    for (let i = 0; i < 3; i++) expect(pane.text()).toContain(`colleague ${i}`);
  });

  it.fails("300 KB of someone else's text that the server lost, too large for a row that gives it back", async () => {
    const { w, d, pane, before } = await loss(async (w, d) => {
      for (let i = 0; i < 5; i++) webAppend(w, `colleague ${i} ${"x".repeat(60_000)}`);
      await probe(w, d);
    });
    w.server.restore("p", before);
    await probe(w, d);
    expect(await d.rows()).toHaveLength(1);
    await discardAndRun(w, d);
    expect(pane.text().filter((text) => text.startsWith("colleague"))).toHaveLength(5);
  });

  it.fails("the page itself, when the server cannot send it whole", async () => {
    const { w, d } = await loss();
    // Over 4 MiB, the snapshot route answers `413 document_too_large` to a request for the whole page.
    w.server.snapshot = () => {
      throw refuse(413, "document_too_large");
    };
    await discardAndRun(w, d);
    expect(d.sessions.session("p")!.state).toMatchObject({ status: "open" });
  });
});
