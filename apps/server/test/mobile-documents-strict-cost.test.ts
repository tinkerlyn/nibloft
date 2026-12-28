import { randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CONTENT_FIELD, encodeContent, prosemirrorToText } from "../src/collab.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/**
 * What strict mode costs on the update route (src/mobile/documents/README.md, "Strict updates", "Cost"): the same
 * accepted batch sent plain and strict, each to a fresh page holding the same large stored body, in alternating order.
 */

function uuidv7(now = Date.now()) {
  const time = now.toString(16).padStart(12, "0");
  const random = randomBytes(9).toString("hex");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${random.slice(0, 3)}-8${random.slice(3, 6)}-${random.slice(6)}`;
}

const body = (doc: Y.Doc) => doc.getXmlFragment(CONTENT_FIELD);

function large(paragraphs: number) {
  const doc = new Y.Doc();
  doc.clientID = 1;
  const nodes = Array.from({ length: paragraphs }, (_, index) => {
    const paragraph = new Y.XmlElement("paragraph");
    paragraph.insert(0, [new Y.XmlText(`Paragraph ${index} ${"lorem ipsum ".repeat(8)}`)]);
    return paragraph;
  });
  body(doc).insert(0, nodes);
  return doc;
}

function edit(doc: Y.Doc, change: () => void) {
  const updates: Uint8Array[] = [];
  const listener = (update: Uint8Array) => updates.push(update);
  doc.on("update", listener);
  try {
    doc.transact(change);
    return Y.mergeUpdates(updates);
  } finally {
    doc.off("update", listener);
  }
}

const batches = {
  /** Sixteen updates, each typing a word into another paragraph. */
  typing16: (device: Y.Doc, paragraphs: number) =>
    Array.from({ length: 16 }, (_, i) =>
      edit(device, () => ((body(device).get(Math.floor(((i + 1) * paragraphs) / 17)) as Y.XmlElement).get(0) as Y.XmlText).insert(3, " ipad")),
    ),
  /** One update deleting 500 whole paragraphs, which its delete set names with everything in them. */
  delete500: (device: Y.Doc, paragraphs: number) => [edit(device, () => body(device).delete(Math.floor(paragraphs / 2) - 250, 500))],
  /** One update deleting every other paragraph of the first half: many units and many ranges for the check to walk. */
  deleteScattered: (device: Y.Doc, paragraphs: number) => [
    edit(device, () => {
      for (let index = Math.floor(paragraphs / 2) - 1; index >= 0; index -= 2) body(device).delete(index, 1);
    }),
  ],
};

it.each([
  [3_000, "typing16"],
  [3_000, "delete500"],
  [30_000, "typing16"],
  [30_000, "delete500"],
  [30_000, "deleteScattered"],
] as const)(
  "costs little more strict than plain on a Document of %i paragraphs, for %s",
  async (paragraphs, batch) => {
    let shift = 0;
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + shift);
    const app = await makeApp();
    try {
      const owner = await setupAdmin(app);
      const anon = new Client(app);
      const access = bearer((await signInDevice(anon, owner)).access_token);
      const space = await owner.personalWorkspace();
      const seed = large(paragraphs);
      const { state, json } = encodeContent(seed);
      const text = prosemirrorToText(json).trim();
      const device = new Y.Doc({ gc: false });
      device.clientID = 900;
      Y.applyUpdate(device, state);
      const updates = batches[batch](device, paragraphs);
      const incarnation = app.db.$client.prepare("SELECT incarnation FROM sync_instance WHERE id = 1").pluck().get() as string;
      const write = app.db.$client.prepare("UPDATE pages SET content_state = ?, content_json = ?, content_text = ? WHERE id = ?");

      async function measure(strict: boolean) {
        const page = await owner.createPage(space, strict ? "Strict" : "Plain");
        write.run(state, JSON.stringify(json), text, page);
        const payload = {
          id: page,
          incarnation,
          ...(strict ? { strict: true } : {}),
          updates: updates.map((bytes) => ({ id: uuidv7(), update: Buffer.from(bytes).toString("base64url") })),
        };
        const start = performance.now();
        const response = await anon.post("/api/mobile/v1/documents/updates", payload, access);
        const elapsed = performance.now() - start;
        expect(response.statusCode, response.body).toBe(200);
        return elapsed;
      }

      async function pair(index: number) {
        // A fresh budget window for each pair: a 3.5 MB Document costs seven units of the session's 32 a request.
        shift += 61_000;
        if (index % 2 === 0) {
          const plain = await measure(false);
          return { plain, strict: await measure(true) };
        }
        const strict = await measure(true);
        return { plain: await measure(false), strict };
      }

      await pair(0);
      const samples = [];
      for (let index = 0; index < 7; index++) samples.push(await pair(index));
      const median = (values: number[]) => values.sort((a, b) => a - b)[3]!;
      const plain = median(samples.map((sample) => sample.plain));
      const strict = median(samples.map((sample) => sample.strict));
      const ratio = median(samples.map((sample) => sample.strict / sample.plain));
      const batchBytes = updates.reduce((sum, bytes) => sum + bytes.length, 0);
      console.log(
        `STRICT-SAVE-COST stateBytes=${state.length} paragraphs=${paragraphs} batch=${batch} batchBytes=${batchBytes} plain=${plain.toFixed(2)}ms strict=${strict.toFixed(2)}ms pairedRatio=${ratio.toFixed(2)}`,
      );
      // Loose on purpose: a run beside other test files once measured 1.87 for the scattered delete, and 0.99 alone.
      expect(ratio).toBeLessThanOrEqual(3);
    } finally {
      await app.close();
      app.db.$client.close();
      clock.mockRestore();
    }
  },
  180_000,
);
