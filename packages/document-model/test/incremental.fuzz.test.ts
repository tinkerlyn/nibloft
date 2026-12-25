// Run: pnpm exec vitest run test/incremental.fuzz.test.ts
import { expect, test, vi } from "vitest";
import * as Y from "yjs";

const hook = vi.hoisted(() => ({
  verify: null as null | ((args: unknown[], result: unknown, original: (...a: unknown[]) => unknown) => void),
  calls: { reuse: 0, fresh: 0 },
}));

vi.mock("../src/projection", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/projection")>();
  return {
    ...original,
    inspect: (...args: Parameters<typeof original.inspect>) => {
      const result = original.inspect(...args);
      if (args[2]) hook.calls.reuse++;
      else hook.calls.fresh++;
      if (args[2] && hook.verify) hook.verify(args, result, original.inspect as never);
      return result;
    },
  };
});

import { bindDocument, DOCUMENT_EDIT_ORIGIN, type Block, type DocumentProjection, type EditIntent } from "../src/index";
import { inspect, refFor, type Inspection } from "../src/projection";
import { randomDocument, randomOp, walk, type OpName } from "./incremental-gen";
import { applyChanges, canonInspection, flat, frozenProblems, identityProblems, random, type Rng } from "./incremental-shared";

const { env } = (globalThis as typeof globalThis & { process: { env: Record<string, string | undefined> } }).process;
const SEEDS = Number(env.FUZZ_SEEDS ?? 10);
const STEPS = Number(env.FUZZ_STEPS ?? 80);
const SEED0 = Number(env.FUZZ_SEED0 ?? 1);
type ObserverWrite = { kind: OpName; seed: number };

interface Failure {
  seed: number;
  step: number;
  where: string;
  detail: string;
}
const failures: Failure[] = [];
const applyOutcomes: Record<string, number> = {};
const context = { seed: 0, step: 0, action: "" };
const fail = (where: string, detail: string) => {
  if (failures.filter((f) => f.seed === context.seed).length < 5)
    failures.push({ seed: context.seed, step: context.step, where: `${context.action}/${where}`, detail: detail.slice(0, 600) });
};

function firstDiff(a: string, b: string) {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return `@${i}: incremental …${a.slice(Math.max(0, i - 120), i + 160)}\n fresh …${b.slice(Math.max(0, i - 120), i + 160)}`;
}

hook.verify = (args, result, original) => {
  const [fragment, revision] = args as [Y.XmlFragment, number];
  const fresh = original(fragment, revision) as Inspection;
  const a = canonInspection(result as Inspection);
  const b = canonInspection(fresh);
  if (a !== b) fail("inspect(reuse) != inspect(fresh)", firstDiff(a, b));
  const ids = identityProblems(result as Inspection);
  if (ids.length) fail("identity", ids.slice(0, 3).join("; "));
};

const freshBlocks = (fragment: Y.XmlFragment) => JSON.stringify(inspect(fragment, 0).projection.blocks);

function verifyProjection(where: string, projection: DocumentProjection, fragment: Y.XmlFragment) {
  const a = JSON.stringify(projection.blocks);
  const b = freshBlocks(fragment);
  if (a !== b) fail(where, firstDiff(a, b));
  const frozen = frozenProblems(projection.blocks);
  if (frozen.length) fail(`${where}/frozen`, frozen.slice(0, 3).join("; "));
}

function flatBlocks(blocks: readonly Block[], parent: Block | null = null, out: { block: Block; parent: Block | null; index: number }[] = []) {
  blocks.forEach((block, index) => {
    out.push({ block, parent, index });
    if (block.kind === "block") flatBlocks(block.children, block, out);
  });
  return out;
}

function randomIntent(r: Rng, projection: DocumentProjection): EditIntent | null {
  const all = flatBlocks(projection.blocks);
  if (!all.length) return { type: "insertBlock", blockType: "paragraph" };
  const texts = all.filter((x) => x.block.kind === "text-block");
  const tb = texts.length ? r.pick(texts) : null;
  const len = tb && tb.block.kind === "text-block" ? tb.block.length : 0;
  const from = r.int(len + 1);
  const to = from + r.int(len - from + 1);
  const any = r.pick(all);
  const kind = r.int(20);
  if (!tb && kind < 12) return { type: "deleteBlock", block: any.block.ref };
  const ref = tb?.block.ref ?? any.block.ref;
  switch (kind) {
    case 0:
    case 1:
    case 2:
      return { type: "replaceText", range: { from: { block: ref, offset: from }, to: { block: ref, offset: to } }, text: r.pick(["x", "", "yz", "🖋"]) };
    case 3:
      return {
        type: "toggleMark",
        range: { from: { block: ref, offset: from }, to: { block: ref, offset: Math.max(to, Math.min(len, from + 1)) } },
        mark: r.pick(["bold", "italic", "strike"] as const),
      };
    case 4:
      return { type: "splitBlock", block: ref, offset: from };
    case 5:
      return { type: "insertHardBreak", block: ref, offset: from };
    case 6: {
      const sibling = tb && (tb.parent ? (tb.parent.kind === "block" ? tb.parent.children : []) : projection.blocks)[tb.index + 1];
      return sibling ? { type: "joinBlocks", block: ref, next: sibling.ref } : { type: "backspaceAtBlockStart", block: ref };
    }
    case 7:
      return { type: "backspaceAtBlockStart", block: ref };
    case 8:
      return { type: r.chance(0.5) ? "indentListItem" : "outdentListItem", block: r.chance(0.7) ? ref : any.block.ref };
    case 9:
      return { type: "setBlockType", block: ref, blockType: r.pick(["paragraph", "heading", "codeBlock"] as const), level: r.pick([1, 2, 3] as const) };
    case 10:
      return { type: "convertToList", block: ref, listType: r.pick(["bulletList", "orderedList", "taskList"] as const) };
    case 11:
      return {
        type: "setBlockAttribute",
        block: any.block.ref,
        key: r.pick(["color", "textAlign", "level", "checked", "futureAttribute"]),
        value: r.pick(["red", 2, true, null]) as never,
      };
    case 12: {
      const lists = all.filter((x) => ["bulletList", "orderedList", "taskList"].includes(x.block.name));
      if (!lists.length) return { type: "insertBlock", blockType: "paragraph" };
      const list = r.pick(lists).block;
      const before = list.kind === "block" && list.children.length && r.chance(0.5) ? r.pick(list.children).ref : undefined;
      return { type: "insertListItem", list: list.ref, before };
    }
    case 13:
      return { type: "deleteBlock", block: any.block.ref };
    case 14:
      return { type: r.chance(0.5) ? "wrapInCallout" : "liftFromCallout", block: ref };
    case 15: {
      const range = { from: { block: ref, offset: from }, to: { block: ref, offset: to } };
      return r.chance(0.2) ? { type: "exitCode", block: ref } : { type: r.pick(["indentCode", "outdentCode"] as const), range };
    }
    case 16: {
      const next = texts[texts.findIndex(({ block }) => block.ref === ref) + 1]?.block;
      if (!next) return { type: "backspaceAtBlockStart", block: ref };
      const end = next.kind === "text-block" ? r.int(next.length + 1) : 0;
      return { type: "replaceAcrossBlocks", from: { block: ref, offset: from }, to: { block: next.ref, offset: end }, text: r.pick(["", "Z"]) };
    }
    case 17:
      return { type: "moveBlock", block: any.block.ref, ...(r.chance(0.2) && { to: r.pick(all).block.ref }), direction: r.pick(["up", "down"] as const) };
    default: {
      const root = projection.blocks.length && r.chance(0.7) ? r.pick(projection.blocks).ref : undefined;
      return { type: "insertBlock", blockType: r.pick(["paragraph", "heading", "blockquote", "bulletList", "horizontalRule"] as const), before: root };
    }
  }
}

function findByRef(fragment: Y.XmlFragment, ref: string) {
  return walk(fragment).elements.find((e) => refFor(e) === ref);
}

function runSeed(seed: number) {
  context.seed = seed;
  context.step = 0;
  context.action = "init";
  const r = random(seed);
  const gc = seed % 3 !== 0;
  const main = new Y.Doc({ gc });
  main.clientID = 10_000 + seed;
  const fragment = main.getXmlFragment("default");
  const peers = [new Y.Doc(), new Y.Doc()];
  peers.forEach((p, i) => {
    p.clientID = 20_000 + seed * 10 + i;
    p.getXmlFragment("default");
  });
  const queue: Uint8Array[] = [];
  peers.forEach((p) =>
    p.on("update", (u: Uint8Array, origin: unknown) => {
      if (origin !== "from-main") queue.push(u);
    }),
  );
  if (seed % 5 !== 4) randomDocument(r, fragment, 3 + r.int(8)); // seed%5==4 starts empty

  let second: ReturnType<typeof bindDocument> | null = null;
  let writing = false;
  let deepCalls = 0;
  const observerWrites = new Map<number, ObserverWrite>();
  // Registered before the model: runs first and reads through the pending path.
  fragment.observeDeep(() => {
    const call = deepCalls++;
    if (r.chance(0.5)) verifyProjection("earlier-deep-observer", model.project(), fragment);
    if (second && r.chance(0.3)) verifyProjection("earlier-observer/second-model", second.project(), fragment);
    if (!writing && r.chance(0.04)) {
      writing = true;
      try {
        const kind = r.pick(["elemAttr", "textInsert", "deleteOnly"] as const);
        const seed = r.int(0x7fffffff);
        observerWrites.set(call, { kind, seed });
        const name = randomOp(random(seed), fragment, kind);
        context.action += `[observer-write:${name}]`;
      } finally {
        writing = false;
      }
    }
  });
  main.on("beforeObserverCalls", () => {
    if (r.chance(0.2)) verifyProjection("beforeObserverCalls", model.project(), fragment);
  });
  main.on("afterTransaction", () => {
    if (r.chance(0.3)) verifyProjection("afterTransaction", model.project(), fragment);
  });

  const model = bindDocument(fragment);
  second = r.chance(0.5) ? bindDocument(fragment) : null;
  let previous = model.project();
  const history: { projection: DocumentProjection; json: string }[] = [];
  const remember = (projection: DocumentProjection) => {
    history.push({ projection, json: JSON.stringify(projection) });
    if (history.length > 40) history.shift();
  };
  remember(previous);
  let notifications = 0;
  let overReported = 0;
  model.subscribe((projection, changes) => {
    notifications++;
    verifyProjection("subscriber", projection, fragment);
    if (second && r.chance(0.3)) verifyProjection("subscriber/second-model", second.project(), fragment);
    const { problems, over } = applyChanges(flat(previous), flat(projection), changes, previous, projection);
    overReported += over.length;
    if (problems.length) fail("changes replay", problems.slice(0, 4).join(" | "));
    previous = projection;
    remember(projection);
  });
  const undo = new Y.UndoManager(fragment, { trackedOrigins: new Set([null, "local", DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });

  const syncPeer = (p: Y.Doc) => Y.applyUpdate(p, Y.encodeStateAsUpdate(main, Y.encodeStateVector(p)), "from-main");
  peers.forEach(syncPeer);
  const deliver = (all: boolean) => {
    if (!queue.length) return;
    const batch = queue.splice(0, queue.length);
    for (let i = batch.length - 1; i > 0; i--) {
      const j = r.int(i + 1);
      [batch[i], batch[j]] = [batch[j], batch[i]];
    }
    const keep = all ? 0 : r.int(Math.min(3, batch.length));
    queue.push(...batch.splice(0, keep)); // hold some back -> pending structs later
    if (r.chance(0.3) && batch.length > 1) Y.applyUpdate(main, Y.mergeUpdates(batch), "remote");
    else for (const u of batch) Y.applyUpdate(main, u, "remote");
  };

  for (let step = 1; step <= STEPS; step++) {
    context.step = step;
    const a = r.int(100);
    if (a < 22) {
      const n = r.chance(0.3) ? 2 + r.int(5) : 1;
      const names: string[] = [];
      main.transact(
        () => {
          for (let i = 0; i < n; i++) {
            names.push(randomOp(r, fragment));
            if (r.chance(0.4)) verifyProjection("mid-transaction", model.project(), fragment);
          }
        },
        r.pick([null, "local"]),
      );
      context.action = `local:${names.join("+")}`;
    } else if (a < 40) {
      const projection = model.project();
      const intent = randomIntent(r, projection);
      context.action = `apply:${intent?.type}`;
      if (intent) {
        deepCalls = 0;
        observerWrites.clear();
        applyBoth(r, main, fragment, model, intent, observerWrites);
      }
    } else if (a < 60) {
      const p = r.pick(peers);
      if (r.chance(0.6)) syncPeer(p);
      const names: string[] = [];
      p.transact(() => {
        for (let i = 0, n = r.chance(0.3) ? 2 + r.int(6) : 1; i < n; i++) names.push(randomOp(r, p.getXmlFragment("default")));
      });
      context.action = `peer:${names.join("+")}`;
    } else if (a < 72) {
      context.action = "deliver";
      deliver(false);
    } else if (a < 78) {
      context.action = "undo";
      undo.undo();
    } else if (a < 82) {
      context.action = "redo";
      undo.redo();
    } else if (a < 88) {
      const names: string[] = [];
      context.action = "several-transactions";
      for (let i = 0, n = 2 + r.int(4); i < n; i++) main.transact(() => names.push(randomOp(r, fragment)), "local");
      context.action = `several-transactions:${names.join("+")}`;
    } else if (a < 92) {
      context.action = "rebind-second";
      second?.destroy();
      second = r.chance(0.7) ? bindDocument(fragment) : null;
    } else {
      context.action = "flush";
      deliver(true);
      peers.forEach(syncPeer);
    }
    const projection = model.project();
    verifyProjection("after-step", projection, fragment);
    if (second) verifyProjection("after-step/second-model", second.project(), fragment);
    if (projection !== previous && JSON.stringify(projection.blocks) !== JSON.stringify(previous.blocks))
      fail("subscriber-missed", `project() rev ${projection.revision} differs from last published rev ${previous.revision}`);
    if (step % 10 === 0) for (const h of history) if (JSON.stringify(h.projection) !== h.json) fail("old-projection-mutated", `rev ${h.projection.revision}`);
  }
  context.action = "final-flush";
  deliver(true);
  verifyProjection("final", model.project(), fragment);
  model.destroy();
  second?.destroy();
  undo.destroy();
  main.destroy();
  peers.forEach((peer) => peer.destroy());
  return { notifications, overReported };
}

function applyBoth(
  r: Rng,
  main: Y.Doc,
  fragment: Y.XmlFragment,
  model: ReturnType<typeof bindDocument>,
  intent: EditIntent,
  observerWrites: ReadonlyMap<number, ObserverWrite>,
) {
  // Same intent on a clone whose model starts from a fresh full projection.
  const clone = new Y.Doc({ gc: main.gc });
  clone.getXmlFragment("default");
  Y.applyUpdate(clone, Y.encodeStateAsUpdate(main));
  clone.clientID = main.clientID; // after the update: Yjs reassigns an ID it sees in remote content
  const cloneFragment = clone.getXmlFragment("default");
  let deepCalls = 0;
  // Both edits must receive the same external writes during cleanup. The
  // original records the writes for the freshly bound clone to replay.
  cloneFragment.observeDeep(() => {
    const write = observerWrites.get(deepCalls++);
    if (write) randomOp(random(write.seed), cloneFragment, write.kind);
  });
  const cloneModel = bindDocument(cloneFragment);
  if (JSON.stringify(cloneModel.project().blocks) !== JSON.stringify(model.project().blocks)) fail("clone", "clone projection differs before apply");

  // Sometimes a transaction-start listener annotates an ancestor or writes elsewhere.
  const late = r.int(6);
  const ref = "block" in intent ? intent.block : "range" in intent ? intent.range.from.block : null;
  const installs: (() => void)[] = [];
  if (late < 2 && ref) {
    for (const [doc, frag] of [
      [main, fragment],
      [clone, cloneFragment],
    ] as const) {
      const listener = (transaction: Y.Transaction) => {
        if (transaction.origin !== DOCUMENT_EDIT_ORIGIN) return;
        doc.off("beforeTransaction", listener);
        const target = findByRef(frag, ref);
        const ancestor = target?.parent instanceof Y.XmlElement ? target.parent : null;
        if (late === 0 && ancestor) ancestor.setAttribute("futureLate", "x");
        else if (late === 1 && target) target.setAttribute("color", "late");
      };
      doc.on("beforeTransaction", listener);
      installs.push(() => doc.off("beforeTransaction", listener));
    }
  }
  const a = model.apply(intent, model.project().revision);
  const b = cloneModel.apply(intent, cloneModel.project().revision);
  installs.forEach((f) => f());
  const key = `${a.ok ? "ok" : a.reason}${late < 2 ? "+late" + late : ""}`;
  applyOutcomes[key] = (applyOutcomes[key] ?? 0) + 1;
  if (JSON.stringify(a) !== JSON.stringify(b))
    fail("apply-result", `${JSON.stringify(intent)}\n incremental ${JSON.stringify(a)}\n fresh ${JSON.stringify(b)}`);
  // The UndoManager keeps deleted items from GC on main, so compare content and state vectors, not bytes.
  const same =
    JSON.stringify(fragment.toJSON()) === JSON.stringify(cloneFragment.toJSON()) &&
    Y.encodeStateVector(main).toString() === Y.encodeStateVector(clone).toString() &&
    JSON.stringify(model.project().blocks) === JSON.stringify(cloneModel.project().blocks);
  if (!same) fail("apply-document", `${JSON.stringify(intent)} produced different documents`);
  cloneModel.destroy();
  clone.destroy();
  return a;
}

test(`incremental projection equals a fresh one (${SEEDS} seeds × ${STEPS} steps)`, () => {
  let notifications = 0;
  let over = 0;
  for (let seed = SEED0; seed < SEED0 + SEEDS; seed++) {
    const out = runSeed(seed);
    notifications += out.notifications;
    over += out.overReported;
  }
  console.log(
    JSON.stringify({
      seeds: SEEDS,
      steps: STEPS,
      notifications,
      overReportedChanged: over,
      inspectCalls: hook.calls,
      applyOutcomes,
      failures: failures.length,
    }),
  );
  for (const f of failures.slice(0, 20)) console.log(`seed ${f.seed} step ${f.step} [${f.where}]\n${f.detail}\n`);
  expect(failures).toEqual([]);
}, 600_000);
