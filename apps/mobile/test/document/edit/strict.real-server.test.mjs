import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import fixtures from "../../../../../packages/document-model/test/fixtures/strict-updates.json";
import { removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { CONTENT_FIELD, encodeContent } from "../../../../server/src/collab.ts";
import { Client, makeApp, setupAdmin } from "../../../../server/test/helpers.ts";
import { bearer, signInDevice } from "../../../../server/test/mobile-session-helpers.ts";
import { hiddenContent, namingUpdate } from "../../../src/document/edit/strict";

/**
 * The iPad's copy of the server's strict check (strict.ts, `hiddenContent`) against the real server's device route:
 * the shared fixtures, then a seeded run of generated batches. Each batch is predicted first and then sent with
 * `"strict": true`; the prediction must match the answer in both directions: refused with the same row and reason, or
 * taken, and then the server's text is the predicted text. A disagreement fails the test with the seed, the case and
 * both answers. NIBLOFT_STRICT_AGREEMENT_SEED and NIBLOFT_STRICT_AGREEMENT_CASES change the run (default seed 1, 300
 * cases).
 */

const DOCS = "/api/mobile/v1/documents";
const SEED = Number(process.env.NIBLOFT_STRICT_AGREEMENT_SEED ?? 1);
const CASES = Number(process.env.NIBLOFT_STRICT_AGREEMENT_CASES ?? 300);

const disposers = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of disposers.splice(0).reverse()) await close();
});

const b64 = (bytes) => Buffer.from(bytes).toString("base64url");
const fromBase64 = (text) => Uint8Array.from(Buffer.from(text, "base64"));

function uuidv7(now = Date.now()) {
  const time = now.toString(16).padStart(12, "0");
  const random = randomBytes(9).toString("hex");
  return `${time.slice(0, 8)}-${time.slice(8)}-7${random.slice(0, 3)}-8${random.slice(3, 6)}-${random.slice(6)}`;
}

/** The text of every block that holds text, depth first. */
function blocks(doc) {
  const out = [];
  const visit = (node) => {
    const children = node.toArray();
    if (node instanceof Y.XmlElement && (!children.length || children.some((child) => child instanceof Y.XmlText)))
      out.push(children.map((child) => (child instanceof Y.XmlText ? child.toString() : "")).join(""));
    else for (const child of children) if (child instanceof Y.XmlElement) visit(child);
  };
  visit(doc.getXmlFragment(CONTENT_FIELD));
  return out;
}

/** A server, an owner, a page and a device session; `send` posts a batch to the device route. */
async function server() {
  const wall = Date.now.bind(Date);
  let offset = 0;
  vi.spyOn(Date, "now").mockImplementation(() => wall() + offset);
  const app = await makeApp();
  disposers.push(async () => {
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(app.config.dataDir);
  });
  const owner = await setupAdmin(app);
  const anon = new Client(app);
  const space = await owner.personalWorkspace();
  const page = await owner.createPage(space, "Strict agreement");
  const incarnation = app.db.$client.prepare("SELECT incarnation FROM sync_instance WHERE id = 1").pluck().get();
  let access = bearer((await signInDevice(anon, owner)).access_token);
  let requests = 0;
  return {
    /** Stores `doc` as the page's body, as a save with no editor connected does. */
    seed(doc) {
      const { state, json, text } = encodeContent(doc);
      app.db.$client.prepare("UPDATE pages SET content_state = ?, content_json = ?, content_text = ? WHERE id = ?").run(state, JSON.stringify(json), text, page);
    },
    stored() {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, app.db.$client.prepare("SELECT content_state FROM pages WHERE id = ?").pluck().get(page));
      const text = blocks(doc);
      doc.destroy();
      return text;
    },
    async send(updates) {
      // The route takes 30 requests and 64 write units a minute: a new minute, and a new device session, every 20.
      if (++requests % 20 === 0) {
        offset += 61_000;
        access = bearer((await signInDevice(anon, owner)).access_token);
      }
      const rows = updates.map((update) => ({ id: uuidv7(), update: b64(update) }));
      const response = await anon.post(`${DOCS}/updates`, { id: page, incarnation, strict: true, updates: rows }, access);
      return { rows, status: response.statusCode, body: response.json() };
    },
  };
}

/** What the iPad predicts for `updates` on `base`: refused (row index and reason), taken (with the text), or invalid. */
function predict(base, updates) {
  let check;
  try {
    check = hiddenContent(base, updates);
  } catch {
    return { status: 400 };
  }
  if (check.refusal) return { status: 409, index: check.refusal.index, reason: check.refusal.reason, check };
  const doc = new Y.Doc();
  Y.applyUpdate(doc, base);
  for (const update of updates) Y.applyUpdate(doc, update);
  const text = blocks(doc);
  doc.destroy();
  return { status: 200, text, check };
}

/** The server's answer compared with the prediction, both ways; returns a description of a disagreement, or undefined. */
function disagreement(predicted, answer, stored) {
  if (predicted.status !== answer.status) return `predicted ${predicted.status}, the server answered ${answer.status} ${JSON.stringify(answer.body)}`;
  if (predicted.status === 409) {
    const expected = { error: "document_update_hides_content", id: answer.rows[predicted.index].id, reason: predicted.reason };
    const { error, id, reason } = answer.body;
    const got = { error, id, reason };
    if (Object.entries(expected).some(([key, value]) => got[key] !== value))
      return `predicted ${JSON.stringify(expected)}, the server answered ${JSON.stringify(got)}`;
  }
  if (predicted.status === 200 && JSON.stringify(stored) !== JSON.stringify(predicted.text))
    return `predicted the text ${JSON.stringify(predicted.text)}, the server stored ${JSON.stringify(stored)}`;
  return undefined;
}

describe("the iPad's prediction and the real server's answer", () => {
  it("agree on every shared fixture, with and without the repair and the naming rows", async () => {
    const s = await server();
    const tried = [];
    for (const [name, fixture] of Object.entries(fixtures)) {
      const batches = [
        ["device", fixture.device],
        ["repaired", [...fixture.device, ...(fixture.repair ?? [])]],
        ["named", [...fixture.device, ...(fixture.repair ?? []), ...(fixture.names ? [fixture.names] : [])]],
        ["names text", [...fixture.device, ...(fixture.repair ?? []), ...(fixture.namesText ? [fixture.namesText] : [])]],
        ["names nodes", [...fixture.device, ...(fixture.repair ?? []), ...(fixture.namesNodes ? [fixture.namesNodes] : [])]],
      ];
      for (const gc of [true, false]) {
        for (const [kind, texts] of batches) {
          const doc = new Y.Doc({ gc });
          Y.applyUpdate(doc, fromBase64(fixture.seed));
          Y.applyUpdate(doc, fromBase64(fixture.browser));
          s.seed(doc);
          const base = Y.encodeStateAsUpdate(doc);
          doc.destroy();
          const updates = texts.map(fromBase64);
          const predicted = predict(base, updates);
          const answer = await s.send(updates);
          const wrong = disagreement(predicted, answer, s.stored());
          if (wrong) expect.fail(`${name}, ${kind}, ${gc ? "collected" : "uncollected"} body: ${wrong}`);
          tried.push(predicted.status === 409 ? predicted.reason : predicted.status === 200 ? "taken" : "invalid");
        }
      }
    }
    // Both answers came up: the run compared refusals of both reasons and batches the server took.
    expect(new Set(tried)).toEqual(new Set(["taken", "arrives_deleted", "deletes_unnamed"]));
  });

  it(`agree on ${CASES} generated batches from seed ${SEED}`, async () => {
    const s = await server();
    const r = random(SEED);
    const tally = { taken: 0, arrives_deleted: 0, deletes_unnamed: 0, invalid: 0, named: 0 };
    for (let n = 0; n < CASES; n++) {
      let scene = generate(r, n);
      // A batch holds at least one row.
      while (!scene.updates.length) {
        scene.server.destroy();
        scene = generate(r, n);
      }
      let updates = scene.updates;
      let predicted = predict(scene.base, updates);
      // Often, a naming row for some or all of what the check found unnamed, as a device that accounted for it sends.
      if (predicted.status === 409 && r.chance(0.5)) {
        const ranges = predicted.check.unnamed.map(({ range }) => range).filter(() => r.chance(0.8));
        if (ranges.length) {
          updates = [...updates, namingUpdate(ranges)];
          predicted = predict(scene.base, updates);
          tally.named++;
        }
      }
      s.seed(scene.server);
      const answer = await s.send(updates);
      const wrong = disagreement(predicted, answer, s.stored());
      scene.server.destroy();
      if (wrong)
        expect.fail(
          `seed ${SEED}, case ${n} (${scene.steps.join(", ")}): ${wrong}\n` +
            `base ${b64(scene.base)}\nupdates ${updates.map(b64).join(" ")}\n` +
            `NIBLOFT_STRICT_AGREEMENT_SEED=${SEED} pnpm --filter @nibloft/mobile exec vitest run test/document/edit/strict.real-server.test.mjs`,
        );
      tally[predicted.status === 409 ? predicted.reason : predicted.status === 200 ? "taken" : "invalid"]++;
    }
    if (process.env.NIBLOFT_STRICT_AGREEMENT_REPORT) console.log(`seed ${SEED}: ${JSON.stringify(tally)}`);
    // The run reached both refusals, batches the server took, and named batches.
    expect(tally.taken).toBeGreaterThan(CASES / 10);
    expect(tally.arrives_deleted).toBeGreaterThan(CASES / 30);
    expect(tally.deletes_unnamed).toBeGreaterThan(CASES / 30);
    expect(tally.named).toBeGreaterThan(CASES / 20);
  }, 300_000);
});

function random(seed) {
  let state = seed >>> 0 || 1;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { below: (n) => Math.floor(next() * n), chance: (p) => next() < p, pick: (list) => list[Math.floor(next() * list.length)] };
}

const WORDS = ["alpha", "beta", "gamma", "delta", "kappa", "omega", "sigma", "zeta"];

function paragraphNode(text) {
  const node = new Y.XmlElement("paragraph");
  if (text) node.insert(0, [new Y.XmlText(text)]);
  return node;
}

/** The top-level paragraphs that hold a text node, and the list items' paragraphs, with their text nodes. */
function places(doc) {
  const out = [];
  const fragment = doc.getXmlFragment(CONTENT_FIELD);
  fragment.toArray().forEach((node, index) => {
    if (!(node instanceof Y.XmlElement)) return;
    if (node.nodeName === "paragraph" && node.get(0) instanceof Y.XmlText) out.push({ top: index, node, text: node.get(0) });
    if (node.nodeName === "bulletList")
      for (const item of node.toArray()) {
        const paragraph = item.get(0);
        if (paragraph instanceof Y.XmlElement && paragraph.get(0) instanceof Y.XmlText) out.push({ top: index, item, list: node, node: paragraph, text: paragraph.get(0) });
      }
  });
  return out;
}

/** One random edit, in one transaction; returns its name, or undefined when it found nothing to do. */
function change(doc, r, kinds) {
  const fragment = doc.getXmlFragment(CONTENT_FIELD);
  const all = places(doc);
  const tops = all.filter((place) => !place.item);
  const kind = r.pick(kinds);
  let done;
  doc.transact(() => {
    if (kind === "type" && all.length) {
      const { text } = r.pick(all);
      text.insert(r.below(text.length + 1), ` ${r.pick(WORDS)}`);
      done = kind;
    } else if (kind === "deleteText" && all.length) {
      const { text } = r.pick(all);
      if (text.length < 2) return;
      const from = r.below(text.length - 1);
      text.delete(from, 1 + r.below(Math.min(6, text.length - from)));
      done = kind;
    } else if (kind === "deleteNode" && fragment.length > 1) {
      fragment.delete(r.below(fragment.length), 1);
      done = kind;
    } else if (kind === "deleteItem") {
      const items = all.filter((place) => place.item && place.list.length > 1);
      if (!items.length) return;
      const { item, list } = r.pick(items);
      list.delete(list.toArray().indexOf(item), 1);
      done = kind;
    } else if (kind === "join" && tops.length > 1) {
      // Backspace at the start of a paragraph, as the model writes it: the text is copied into the paragraph before it.
      const at = r.below(tops.length - 1) + 1;
      const [before, after] = [tops[at - 1], tops[at]];
      if (after.top !== before.top + 1) return;
      before.text.insert(before.text.length, after.text.toString());
      fragment.delete(after.top, 1);
      done = kind;
    } else if (kind === "split" && tops.length) {
      // Enter in a paragraph: the tail is copied into a new paragraph after it and deleted where it was.
      const { top, text } = r.pick(tops);
      if (text.length < 2) return;
      const at = 1 + r.below(text.length - 1);
      const tail = text.toString().slice(at);
      text.delete(at, text.length - at);
      fragment.insert(top + 1, [paragraphNode(tail)]);
      done = kind;
    } else if (kind === "paragraph") {
      fragment.insert(r.below(fragment.length + 1), [paragraphNode(r.pick(WORDS))]);
      done = kind;
    } else if (kind === "listItem") {
      const lists = fragment.toArray().filter((node) => node instanceof Y.XmlElement && node.nodeName === "bulletList");
      if (!lists.length) return;
      const item = new Y.XmlElement("listItem");
      item.insert(0, [paragraphNode(r.pick(WORDS))]);
      const list = r.pick(lists);
      list.insert(r.below(list.length + 1), [item]);
      done = kind;
    } else if (kind === "bold" && all.length) {
      const { text } = r.pick(all);
      if (text.length < 2) return;
      const from = r.below(text.length - 1);
      text.format(from, 1 + r.below(text.length - from - 1), { bold: true });
      done = kind;
    }
  });
  return done;
}

/** Each transaction's update, as the iPad journals one row per edit. */
function rows(doc, r, kinds, count) {
  const updates = [];
  const steps = [];
  for (let i = 0; i < count; i++) {
    const captured = [];
    const listener = (update) => captured.push(update);
    doc.on("update", listener);
    const done = change(doc, r, kinds);
    doc.off("update", listener);
    if (done && captured.length) {
      updates.push(Y.mergeUpdates(captured));
      steps.push(done);
    }
  }
  return { updates, steps };
}

/**
 * A page of paragraphs and maybe a list by client 1; a browser's concurrent edits stored on the server (collected or
 * not); the iPad's rows made from the page as it was, keeping deleted content as the iPad does.
 */
function generate(r, n) {
  const seedDoc = new Y.Doc();
  seedDoc.clientID = 1;
  const fragment = seedDoc.getXmlFragment(CONTENT_FIELD);
  const paragraphs = 2 + r.below(3);
  for (let i = 0; i < paragraphs; i++) fragment.insert(fragment.length, [paragraphNode(`${r.pick(WORDS)} ${r.pick(WORDS)} line`)]);
  if (r.chance(0.5)) {
    const list = new Y.XmlElement("bulletList");
    const items = 1 + r.below(3);
    for (let i = 0; i < items; i++) {
      const item = new Y.XmlElement("listItem");
      item.insert(0, [paragraphNode(r.pick(WORDS))]);
      list.insert(i, [item]);
    }
    fragment.insert(r.below(fragment.length + 1), [list]);
  }
  const seed = Y.encodeStateAsUpdate(seedDoc);
  seedDoc.destroy();

  const serverDoc = new Y.Doc({ gc: r.chance(0.5) });
  serverDoc.clientID = 2;
  Y.applyUpdate(serverDoc, seed);
  // Mostly deletes and joins, which hide the iPad's typing, and typing, which the iPad's deletes hide.
  const browser = rows(serverDoc, r, ["type", "type", "deleteText", "deleteNode", "deleteNode", "deleteItem", "join", "join", "split"], 1 + r.below(2));

  const ipad = new Y.Doc({ gc: false });
  ipad.clientID = 900 + n;
  Y.applyUpdate(ipad, seed);
  const device = rows(ipad, r, ["type", "type", "type", "deleteText", "deleteNode", "deleteNode", "deleteItem", "join", "join", "split", "paragraph", "listItem", "bold"], 1 + r.below(4));
  ipad.destroy();
  return {
    base: Y.encodeStateAsUpdate(serverDoc),
    server: serverDoc,
    updates: device.updates,
    steps: [...browser.steps.map((step) => `browser ${step}`), ...device.steps.map((step) => `iPad ${step}`)],
  };
}
