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
 * taken, and then the server's text is the predicted text, or refused by the projection after the check (an embed in
 * live text), then also without `strict`. A disagreement fails the test with the seed, the case and
 * both answers. NIBLOFT_STRICT_AGREEMENT_SEED and NIBLOFT_STRICT_AGREEMENT_CASES change the run (default seed 1, 300
 * cases). Whether the run reached both refusals, taken batches and named batches is asserted on the default run only:
 * another seed may reach fewer of one kind by chance, which is no disagreement; it prints its tally instead.
 */

const DOCS = "/api/mobile/v1/documents";
const SEED = Number(process.env.NIBLOFT_STRICT_AGREEMENT_SEED ?? 1);
const CASES = Number(process.env.NIBLOFT_STRICT_AGREEMENT_CASES ?? 300);
const DEFAULT_RUN = SEED === 1 && CASES === 300;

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
    /** `strict: false` sends the batch as a device without strict updates does. */
    async send(updates, strict = true) {
      // The route takes 30 requests and 64 write units a minute: a new minute, and a new device session, every 20.
      if (++requests % 20 === 0) {
        offset += 61_000;
        access = bearer((await signInDevice(anon, owner)).access_token);
      }
      const rows = updates.map((update) => ({ id: uuidv7(), update: b64(update) }));
      const body = strict ? { id: page, incarnation, strict: true, updates: rows } : { id: page, incarnation, updates: rows };
      const response = await anon.post(`${DOCS}/updates`, body, access);
      return { rows, status: response.statusCode, body: response.json() };
    },
  };
}

/** Whether every live text in the body holds only strings: the server's projection refuses an embed (its README, "Order of refusals"). */
function projectable(doc) {
  const visit = (node) =>
    node.toArray().every((child) => (child instanceof Y.XmlText ? child.toDelta().every(({ insert }) => typeof insert === "string") : !(child instanceof Y.XmlElement) || visit(child)));
  return visit(doc.getXmlFragment(CONTENT_FIELD));
}

/**
 * What the iPad predicts for `updates` on `base`: refused (row index and reason), taken (with the text), or invalid.
 * A batch the check takes can still be refused by the projection that follows it, as an embed in live text is.
 */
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
  const projects = projectable(doc);
  doc.destroy();
  return projects ? { status: 200, text, check } : { status: 400, projection: true, check };
}

/**
 * The server's answer compared with the prediction, both ways; returns a description of a disagreement, or undefined.
 * A refusal by the projection must be `invalid_document_update`, and `plain`, the same batch sent again without
 * `strict` on the same body, must get the same answer: the projection refuses it whatever the mode, so a failure of the
 * strict check itself, answered the same way, cannot pass for it.
 */
function disagreement(predicted, answer, stored, plain) {
  if (predicted.status !== answer.status) return `predicted ${predicted.status}, the server answered ${answer.status} ${JSON.stringify(answer.body)}`;
  if (predicted.projection) {
    if (answer.body.error !== "invalid_document_update") return `predicted a refusal by the projection, the server answered ${JSON.stringify(answer.body)}`;
    if (plain?.status !== answer.status || JSON.stringify(plain.body) !== JSON.stringify(answer.body))
      return `predicted a refusal by the projection in either mode; strict, the server answered ${JSON.stringify(answer.body)}, without strict ${plain?.status} ${JSON.stringify(plain?.body)}`;
  }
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
    const tally = { taken: 0, arrives_deleted: 0, deletes_unnamed: 0, projection: 0, invalid: 0, named: 0 };
    const kinds = { attribute: 0, typeAttribute: 0, hardBreak: 0, embed: 0, splice: 0 };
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
      const stored = s.stored();
      // A batch the projection refuses goes again without `strict`, on the same body.
      let plain;
      if (predicted.projection) {
        s.seed(scene.server);
        plain = await s.send(updates, false);
      }
      const wrong = disagreement(predicted, answer, stored, plain);
      scene.server.destroy();
      if (wrong)
        expect.fail(
          `seed ${SEED}, case ${n} (${scene.steps.join(", ")}): ${wrong}\n` +
            `base ${b64(scene.base)}\nupdates ${updates.map(b64).join(" ")}\n` +
            `NIBLOFT_STRICT_AGREEMENT_SEED=${SEED} pnpm --filter @nibloft/mobile exec vitest run test/document/edit/strict.real-server.test.mjs`,
        );
      tally[predicted.status === 409 ? predicted.reason : predicted.status === 200 ? "taken" : predicted.projection ? "projection" : "invalid"]++;
      for (const kind of Object.keys(kinds)) if (scene.steps.includes(`iPad ${kind}`)) kinds[kind]++;
    }
    if (process.env.NIBLOFT_STRICT_AGREEMENT_REPORT || !DEFAULT_RUN) console.log(`seed ${SEED}: ${JSON.stringify({ ...tally, kinds })}`);
    if (!DEFAULT_RUN) return;
    // The default run reached both refusals, batches the server took, named batches, and each kind of edit below.
    expect(tally.taken).toBeGreaterThan(CASES / 10);
    expect(tally.arrives_deleted).toBeGreaterThan(CASES / 30);
    expect(tally.deletes_unnamed).toBeGreaterThan(CASES / 30);
    expect(tally.named).toBeGreaterThan(CASES / 20);
    for (const [kind, count] of Object.entries(kinds)) expect(count, kind).toBeGreaterThan(CASES / 30);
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
    } else if (kind === "attribute" && all.length) {
      const { node } = r.pick(all);
      node.setAttribute("textAlign", r.pick(["center", "right", "left"]));
      done = kind;
    } else if (kind === "typeAttribute" && all.length) {
      // A map entry whose value is a Yjs type, as no editor writes: the server's check reads it as a map entry, also
      // where it lands as a collected struct under a paragraph the server deleted and collected.
      const { node } = r.pick(all);
      node.setAttribute("note", new Y.XmlElement("note"));
      done = kind;
    } else if (kind === "hardBreak" && all.length) {
      const { node } = r.pick(all);
      node.insert(node.length, [new Y.XmlElement("hardBreak"), new Y.XmlText(` ${r.pick(WORDS)}`)]);
      done = kind;
    } else if (kind === "embed" && all.length) {
      const { text } = r.pick(all);
      text.insertEmbed(r.below(text.length + 1), { image: r.pick(WORDS) });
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

/** The update of one transaction on `doc`. */
function capture(doc, change) {
  const updates = [];
  const listener = (update) => updates.push(update);
  doc.on("update", listener);
  try {
    doc.transact(change);
  } finally {
    doc.off("update", listener);
  }
  return updates.length ? Y.mergeUpdates(updates) : undefined;
}

/**
 * Typing and italics made from the same state of `ipad`, under its client ID, spliced into one update that lists the
 * client twice, in a random order. Each part lists one client and no deletions (`[1, structs, 0]`), or there is no
 * splice. `ipad` keeps the typing, so the splice is the batch's last row. Half the time the text is one the server
 * deleted (`gone`): typing first, Yjs takes only the italics, whose marks arrive deleted but are no content; italics
 * first, the typing arrives deleted.
 */
function splice(ipad, r, gone) {
  const targets = places(ipad);
  const deleted = targets.flatMap((place, index) => (gone(place.text) ? [index] : []));
  if (!targets.length) return undefined;
  const index = deleted.length && r.chance(0.5) ? r.pick(deleted) : r.below(targets.length);
  const clone = new Y.Doc({ gc: false });
  Y.applyUpdate(clone, Y.encodeStateAsUpdate(ipad));
  // After the rows: a document that receives structs under its own client ID takes a new one.
  clone.clientID = ipad.clientID;
  try {
    const cloneText = places(clone)[index].text;
    if (!cloneText.length) return undefined;
    const bold = capture(clone, () => cloneText.format(0, cloneText.length, { italic: true }));
    const { text } = targets[index];
    const typing = capture(ipad, () => text.insert(r.below(text.length + 1), ` ${r.pick(WORDS)}`));
    const parts = r.chance(0.5) ? [typing, bold] : [bold, typing];
    const alone = (part) => {
      const { structs, ds } = Y.decodeUpdate(part);
      return part[0] === 1 && part.at(-1) === 0 && !ds.clients.size && structs.every((struct) => struct.id.client === ipad.clientID);
    };
    if (!parts.every((part) => part && alone(part))) return undefined;
    return Uint8Array.from([2, ...parts[0].subarray(1, -1), ...parts[1].subarray(1, -1), 0]);
  } finally {
    clone.destroy();
  }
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
  const device = rows(
    ipad,
    r,
    ["type", "type", "type", "deleteText", "deleteNode", "deleteNode", "deleteItem", "join", "join", "split", "paragraph", "listItem", "bold", "attribute", "typeAttribute", "hardBreak", "embed"],
    1 + r.below(4),
  );
  // Sometimes a last row that lists the iPad's client twice, as only a hand-made encoder writes: Yjs integrates the
  // last group alone, and so does the server's check. One group types, the other formats, from the same state.
  if (r.chance(0.3)) {
    const stored = Y.createDeleteSetFromStructStore(serverDoc.store);
    const spliced = splice(ipad, r, (type) => type._item !== null && Y.isDeleted(stored, type._item.id));
    if (spliced) {
      device.updates.push(spliced);
      device.steps.push("splice");
    }
  }
  ipad.destroy();
  return {
    base: Y.encodeStateAsUpdate(serverDoc),
    server: serverDoc,
    updates: device.updates,
    steps: [...browser.steps.map((step) => `browser ${step}`), ...device.steps.map((step) => `iPad ${step}`)],
  };
}
