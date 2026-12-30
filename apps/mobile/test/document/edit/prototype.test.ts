import { afterEach, expect, test } from "vitest";
import { longDocument, longDocumentLast, longDocumentMiddle } from "../../../src/document/input/longDocument";
import { PrototypeDocument } from "../../../src/document/input/prototypeDocument";
import { sampleDocument } from "../../../src/document/input/sampleDocument";
import { applyPatch, blockText, type Delivery, type Snapshot } from "../../../src/document/input/protocol";
import { normalizeBlock } from "../../../src/document/edit/adapter";

const open: PrototypeDocument[] = [];
afterEach(() => {
  for (const document of open.splice(0)) document.destroy();
});

function prototype(body = sampleDocument) {
  const deliveries: Delivery[] = [];
  const document = new PrototypeDocument(body, (delivery) => deliveries.push(delivery));
  open.push(document);
  let replica: Snapshot = document.controller.snapshot();
  const sync = () => {
    for (const delivery of deliveries.splice(0)) {
      if (delivery.type === "remote") replica = applyPatch(replica, delivery.patch);
      if (delivery.type === "acks") for (const ack of delivery.acks) if (ack.status === "applied" && ack.patch) replica = applyPatch(replica, ack.patch);
    }
    expect(replica.blocks.map(normalizeBlock)).toEqual(document.project().blocks.map(normalizeBlock));
  };
  return { document, deliveries, sync, replica: () => replica };
}

test("the sample Document shows every family the checks name, and names survive a block being recreated", () => {
  const { document, sync } = prototype();
  expect(document.block("intro")).toMatchObject({ kind: "paragraph" });
  expect(document.block("bullet-more")).toMatchObject({ kind: "paragraph", continuation: true, depth: 0 });
  expect(document.block("nested")).toMatchObject({ kind: "bullet", depth: 1 });
  expect(document.block("task")).toMatchObject({ kind: "task", checked: true });
  expect(document.block("quote")).toMatchObject({ quote: 2 });
  expect(document.block("archive")).toMatchObject({ kind: "card", label: "Database" });
  expect(document.block("code")).toMatchObject({ kind: "codeBlock", label: "js", runs: [{ text: "const depth = gauge.read();\u2028log(depth);" }] });
  const mentions = document.block("mentions")!;
  expect(mentions.runs.filter((run) => run.atom).map((run) => run.atom)).toEqual([
    { kind: "known", label: "@Ada Lovelace" },
    { kind: "known", label: expect.stringMatching(/^@/) },
    { kind: "known", label: "…", href: "/page/page-trail-map", page: true },
    { kind: "opaque", label: "Plugin content" },
  ]);
  const before = document.ref("intro")!;
  document.controller.receive({
    type: "edits",
    revision: document.controller.revision,
    edits: [{ sequence: 1, edit: { type: "setBlockType", at: { block: before, offset: 0 }, blockType: "heading2" } }],
  });
  sync();
  expect(document.ref("intro")).not.toBe(before);
  expect(document.block("intro")).toMatchObject({ kind: "heading2" });
  expect(document.ref(document.ref("intro")!)).toBe(document.ref("intro"));
});

test("a collaborator's edit arrives as a remote patch; a prepared one waits until it is delivered", () => {
  const { document, deliveries, sync } = prototype();
  expect(document.remoteText("intro", { from: 0, to: 0 }, "R ")).toBe(true);
  expect(deliveries.some((delivery) => delivery.type === "remote")).toBe(true);
  sync();
  expect(blockText(document.block("intro")!)).toMatch(/^R A place for/);
  const deliver = document.prepareRemote("intro", { from: 0, to: 0 }, "P ");
  expect(deliveries).toEqual([]);
  expect(blockText(document.block("intro")!)).toMatch(/^R A/);
  deliver();
  sync();
  expect(blockText(document.block("intro")!)).toMatch(/^P R A/);
  // Protected content refuses the collaborator's model too.
  expect(document.remoteText("mentions", { from: 30, to: 31 }, "")).toBe(false);
  expect(document.scriptedRemote(undefined, "after")).toBe(true);
  sync();
});

test("the long Document has 5,000 items in lists of 1,000 with nested to-dos, cards and quotes", () => {
  const { document } = prototype(longDocument());
  const { blocks } = document.project();
  expect(blocks.length).toBe(6_015);
  expect(document.block(longDocumentMiddle)).toMatchObject({ kind: "ordered", marker: "2500.", depth: 0 });
  expect(document.block(longDocumentLast)).toMatchObject({ kind: "ordered", marker: "5000." });
  expect(document.block("todo-2500")).toMatchObject({ kind: "task", depth: 1, checked: true });
  expect(blocks.filter((block) => block.kind === "card")).toHaveLength(4);
  expect(document.block("quote-inner-1000")).toMatchObject({ quote: 2 });
});
