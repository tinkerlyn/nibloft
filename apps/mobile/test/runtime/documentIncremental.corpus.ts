import * as Y from "yjs";
import { bindDocument, type Block, type BlockLocation, type DocumentProjection, type ProjectionChanges } from "../../src/reuse/document";
import {
  body,
  check,
  close,
  editCases,
  editTypes,
  element,
  equalBytes,
  flatten,
  fresh,
  listItem,
  load,
  paragraph,
  readOnly,
  ref,
  remember,
  run,
  text,
  xml,
} from "./documentFixtures";
import { defineCorpus } from "./suite";

function random(seed: number) {
  let state = seed + 1;
  return (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 8) % limit;
  };
}

function marked(partial: boolean) {
  const y = run("unknown");
  y.format(partial ? 1 : 0, partial ? 3 : 7, { futureMark: { value: "kept" } });
  return y;
}

function attributed(node: Y.XmlElement) {
  node.setAttribute("futureAttribute", "preserve");
  return node;
}

function randomDocument(pick: ReturnType<typeof random>) {
  const doc = fresh(17);
  const opaque = xml("futureBlock", paragraph("opaque child"));
  const atom = xml("futureInline");
  atom.setAttribute("payload", "keep 🖋");
  const wholeMark = marked(false);
  const partialMark = marked(true);
  const protectedParagraph = attributed(paragraph("protected paragraph"));
  const protectedItem = attributed(listItem("protected item"));
  const protectedList = attributed(xml("orderedList", listItem("protected list")));
  const protectedQuote = attributed(xml("blockquote", paragraph("protected quote")));
  const editable = xml("paragraph", run("ab"), xml("mathInline"), run("cd"));
  const remoteScratch = xml("blockquote", paragraph("remote"), xml("bulletList", listItem("kept"), listItem("nested")));
  remoteScratch.setAttribute("blockId", "remote-scratch");
  const roots = [
    opaque,
    xml("paragraph", run("before"), atom, run("after")),
    xml("paragraph", wholeMark),
    xml("paragraph", run("left"), partialMark, run("right")),
    protectedParagraph,
    xml("bulletList", listItem("known"), protectedItem),
    protectedList,
    protectedQuote,
    remoteScratch,
  ];
  roots.splice(pick(roots.length + 1), 0, pick(2) ? editable : xml("blockquote", editable, paragraph("tail")));
  const list = xml("bulletList", listItem("one"), xml("listItem", paragraph("two"), xml("bulletList", listItem("nested target"))), listItem("three"));
  roots.splice(pick(roots.length + 1), 0, pick(2) ? list : xml("blockquote", list));
  for (let i = 0, count = 2 + pick(5); i < count; i++) roots.splice(pick(roots.length + 1), 0, paragraph(`known ${i} 🖋e\u0301`));
  body(doc).insert(0, roots);
  const verify = [opaque, atom, wholeMark, partialMark, protectedParagraph, protectedItem, protectedList, protectedQuote].map(remember);
  return { doc, remoteRef: ref(remoteScratch), verify };
}

function listLocations(projection: DocumentProjection) {
  const result = new Map<string, { location: BlockLocation; block: Block }>();
  const walk = (blocks: readonly Block[], parent: string | null) =>
    blocks.forEach((block, index) => {
      result.set(block.ref, { location: { ref: block.ref, parent, index }, block });
      if (block.kind === "block") walk(block.children, block.ref);
    });
  walk(projection.blocks, null);
  return result;
}

function same(a: unknown, b: unknown, message: string) {
  check(JSON.stringify(a) === JSON.stringify(b), message);
}

function checkChanges(before: DocumentProjection, after: DocumentProjection, changes: ProjectionChanges) {
  const previous = listLocations(before);
  const next = listLocations(after);
  const added = [];
  const removed = [];
  const changed = [];
  const moved: { from: BlockLocation; to: BlockLocation }[] = [];
  for (const [ref, entry] of next) {
    const old = previous.get(ref);
    if (!old) added.push(entry.location);
    else {
      if (JSON.stringify(old.block) !== JSON.stringify(entry.block)) {
        check(old.block !== entry.block, "A changed block reused its old object");
        changed.push(entry.location);
      } else {
        check(old.block === entry.block, "An unchanged block lost its object identity");
      }
      if (old.location.index !== entry.location.index || old.location.parent !== entry.location.parent) moved.push({ from: old.location, to: entry.location });
    }
  }
  for (const [ref, entry] of previous) if (!next.has(ref)) removed.push(entry.location);
  const oldSiblings = new Map<string | null, BlockLocation[]>();
  for (const { location } of previous.values()) {
    const siblings = oldSiblings.get(location.parent) ?? [];
    siblings[location.index] = location;
    oldSiblings.set(location.parent, siblings);
  }
  const reportedMoves = changes.moved.flatMap(({ parent, fromIndex, count, delta }) => {
    const siblings = oldSiblings.get(parent) ?? [];
    return Array.from({ length: count }, (_, offset) => {
      const from = siblings[fromIndex + offset];
      check(from && delta !== 0, "Invalid sibling range");
      return { from, to: { ...from, index: from.index + delta } };
    });
  });
  const order = (a: (typeof moved)[number], b: (typeof moved)[number]) => (a.from.ref < b.from.ref ? -1 : Number(a.from.ref > b.from.ref));
  same(reportedMoves.sort(order), moved.sort(order), "The move ranges did not report the new sibling positions");
  same(
    [changes.fromRevision, changes.toRevision, changes.inserted, changes.removed, changes.changed],
    [before.revision, after.revision, added, removed, changed],
    "The list change set did not describe the projection",
  );
}

function remoteStep(doc: Y.Doc, pick: ReturnType<typeof random>) {
  const root = body(doc);
  const scratch = root.toArray().find((node) => node instanceof Y.XmlElement && node.getAttribute("blockId") === "remote-scratch");
  check(scratch instanceof Y.XmlElement, "Local editing touched the reserved peer scratch block");
  const prose = element(scratch, 0);
  const list = element(scratch, 1);
  const item = element(list, 0);
  const line = text(prose);
  switch (pick(7)) {
    case 0:
      line.insert(pick(line.length + 1), "x");
      break;
    case 1:
      if (line.length) line.delete(pick(line.length), 1);
      break;
    case 2: {
      const owner = [prose, item, list, scratch][pick(4)];
      if (owner.getAttribute("futureRemote") === undefined) owner.setAttribute("futureRemote", "opaque");
      else owner.removeAttribute("futureRemote");
      break;
    }
    case 3:
      if (line.length) line.format(pick(line.length), 1, { bold: pick(2) ? {} : null });
      break;
    case 4:
      if (scratch.length === 2) scratch.push([xml("futureRemoteBlock", paragraph("future"))]);
      else scratch.delete(2, 1);
      break;
    case 5: {
      const node = paragraph("remote inserted");
      node.setAttribute("blockId", "remote-inserted");
      root.insert(pick(root.length + 1), [node]);
      break;
    }
    case 6: {
      const index = root.toArray().findIndex((node) => node instanceof Y.XmlElement && node.getAttribute("blockId") === "remote-inserted");
      if (index >= 0) root.delete(index, 1);
      break;
    }
  }
}

function randomSequence(seed: number) {
  const pick = random(seed * 17681);
  const { doc, verify, remoteRef } = randomDocument(pick);
  const model = bindDocument(body(doc), seed % 4 === 0 ? { user: { id: "editor", name: "Fixture editor" }, now: () => 123 } : undefined);
  let published = model.project();
  let changesCount = 0;
  const unsubscribe = model.subscribe((projection, changes) => {
    checkChanges(published, projection, changes);
    published = projection;
    changesCount++;
  });
  let protectedItems = 0;
  let applied = 0;
  let remoteSteps = 0;
  try {
    for (let step = 0; step < 60; step++) {
      const bytes = Y.encodeStateAsUpdate(doc);
      const vector = Y.encodeStateVector(doc);
      if (pick(3) === 0) {
        const peer = load(bytes, 100 + seed * 60 + step);
        try {
          remoteStep(peer, pick);
          Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, vector));
          remoteSteps++;
        } finally {
          close(peer);
        }
      } else {
        const projection = model.project();
        const blocks = flatten(projection.blocks.filter((block) => block.ref !== remoteRef));
        const textBlocks = blocks.filter((block) => block.kind === "text-block");
        const target = (pick(4) ? textBlocks[pick(textBlocks.length)] : blocks[pick(blocks.length)]) ?? blocks[0];
        const item = blocks.filter((block) => block.kind === "block" && block.name === "listItem").at(-1);
        const list = blocks.find((block) => block.kind === "block" && block.name === "bulletList");
        const offset = target.kind === "text-block" ? pick(target.length + 1) : 0;
        // The peer's scratch block has to stay: an edit from the text before it to the text after it would remove it.
        const order = flatten(projection.blocks).map((block) => block.ref);
        const following = textBlocks[textBlocks.indexOf(target as (typeof textBlocks)[number]) + 1]?.ref ?? target.ref;
        const scratch = order.indexOf(remoteRef);
        const overScratch = order.indexOf(target.ref) < scratch && scratch < order.indexOf(following);
        const type = editTypes[pick(editTypes.length)];
        const result = model.apply(
          editCases[type]({
            first: target.ref,
            next: overScratch ? target.ref : following,
            list: list?.ref ?? "",
            item: item?.ref ?? "",
            root: projection.blocks[0].ref,
            offset,
          }),
          projection.revision,
        );
        if (result.ok) applied++;
        else equalBytes(Y.encodeStateAsUpdate(doc), bytes, "Refused incremental edit wrote bytes");
      }
      for (const verifyItem of verify) protectedItems += verifyItem(doc);
      readOnly(doc, () => {
        const projected = model.project();
        const full = bindDocument(body(doc));
        try {
          same(projected.blocks, full.project().blocks, `Incremental and full projections differ at seed ${seed}, step ${step}`);
          check(projected === published && model.project() === projected, "A stable revision did not return its published projection");
        } finally {
          full.destroy();
        }
      });
    }
    check(applied > 0 && remoteSteps > 0 && changesCount > 0, "The sequence did not exercise local and remote projection updates");
    const seen = changesCount;
    unsubscribe();
    remoteStep(doc, () => 0);
    check(changesCount === seen, "An unsubscribed listener was called");
    return { protectedItems, applied, remoteSteps, changesCount };
  } finally {
    unsubscribe();
    model.destroy();
    close(doc);
  }
}

function observesOnlyChangedBlocks() {
  const doc = fresh(17);
  const keep = paragraph("keep");
  const target = paragraph("target");
  const protectedNode = xml("futureBlock", paragraph("keep opaque"));
  body(doc).insert(0, [keep, xml("blockquote", target), protectedNode]);
  // Register before the binding so a projection is read before the binding publishes it.
  const early: DocumentProjection[] = [];
  body(doc).observeDeep(() => early.push(model.project()));
  const model = bindDocument(body(doc));
  try {
    const view = model.project();
    const untouched = text(keep);
    const readDelta = untouched.toDelta.bind(untouched);
    let rereads = 0;
    untouched.toDelta = () => {
      rereads++;
      return readDelta();
    };
    const verify = remember(protectedNode);
    const peer = load(Y.encodeStateAsUpdate(doc), 31);
    try {
      text(element(element(body(peer), 1), 0)).insert(0, "new ");
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)));
    } finally {
      close(peer);
    }
    const projected = model.project();
    check(rereads === 0, "An untouched block was re-projected");
    check(projected.blocks[0] === view.blocks[0] && projected.blocks[2] === view.blocks[2], "Untouched block identity changed");
    check(early.length === 1, "Expected a projection in the earlier observer");
    same(early[0].blocks, projected.blocks, "An earlier observer received stale projection data");
    check(projected.revision === view.revision + 1, "Remote transaction did not advance the revision");
    return { protectedItems: verify(doc), rereads };
  } finally {
    model.destroy();
    close(doc);
  }
}

function reportsListPositions() {
  const doc = fresh(17);
  const opaque = xml("futureBlock", paragraph("opaque child"));
  const target = paragraph("target");
  body(doc).insert(0, [opaque, target]);
  const model = bindDocument(body(doc));
  const notifications: ProjectionChanges[] = [];
  const unsubscribe = model.subscribe((_, changes) => notifications.push(changes));
  try {
    const verify = remember(opaque);
    const initial = model.project();
    const block = initial.blocks[1];
    check(model.apply({ type: "insertBlock", before: block.ref, blockType: "horizontalRule" }, initial.revision).ok, "Insert was refused");
    const inserted = model.project();
    const added = inserted.blocks[1];
    check(inserted.blocks[2] === block, "A position change re-created a block object");
    same(
      notifications[0],
      {
        fromRevision: 0,
        toRevision: 1,
        inserted: [{ ref: added.ref, parent: null, index: 1 }],
        removed: [],
        changed: [],
        moved: [{ parent: null, fromIndex: 1, count: 1, delta: 1 }],
        text: [],
      },
      "Insertion did not report its neighboring block's new position",
    );
    const peer = load(Y.encodeStateAsUpdate(doc), 31);
    try {
      const vector = Y.encodeStateVector(doc);
      body(peer).delete(1, 1);
      const removed = Y.encodeStateAsUpdate(peer, vector);
      check(Y.decodeUpdate(removed).structs.length === 0, "Expected a delete-only update");
      Y.applyUpdate(doc, removed);
    } finally {
      close(peer);
    }
    check(model.project().blocks[1] === block, "Removing a neighbor re-created a block object");
    same(notifications[1].removed, [{ ref: added.ref, parent: null, index: 1 }], "Remote removal did not report the old position");
    same(notifications[1].moved, [{ parent: null, fromIndex: 2, count: 1, delta: -1 }], "Remote removal did not report the new position");
    target.setAttribute("color", "red");
    const colored = model.project().blocks[1];
    target.setAttribute("color", "red");
    check(model.project().blocks[1] === colored, "A semantically identical write re-created a block view");
    check(notifications.length === 4 && notifications[3].changed.length === 0, "A semantically identical write reported a changed view");
    return { protectedItems: verify(doc), notifications: JSON.stringify(notifications) };
  } finally {
    unsubscribe();
    model.destroy();
    close(doc);
  }
}

function compareLive(model: ReturnType<typeof bindDocument>, doc: Y.Doc) {
  const fresh = bindDocument(body(doc));
  try {
    same(model.project().blocks, fresh.project().blocks, "The binding did not match a live projection");
  } finally {
    fresh.destroy();
  }
}

function publishesQueuedWrites() {
  const { doc, verify } = randomDocument(random(17));
  const fragment = body(doc);
  const first = paragraph("first");
  const second = paragraph("second");
  fragment.insert(0, [first, second]);
  const write = () => {
    fragment.unobserveDeep(write);
    attributed(second);
  };
  fragment.observeDeep(write);
  const model = bindDocument(fragment);
  let published = 0;
  const unsubscribe = model.subscribe((projection) => {
    published++;
    check(projection.blocks[1].kind === "opaque-block", "A published revision missed a queued write");
    compareLive(model, doc);
  });
  try {
    text(first).insert(0, "x");
    check(published > 0, "Expected a published revision");
    return { protectedItems: verify.reduce((total, checkItem) => total + checkItem(doc), 0), published };
  } finally {
    unsubscribe();
    model.destroy();
    close(doc);
  }
}

function refusesStalePlan() {
  const { doc, verify } = randomDocument(random(17));
  const left = paragraph("first");
  const right = paragraph("a🖋b");
  body(doc).insert(0, [left, right]);
  const model = bindDocument(body(doc));
  const before = model.project();
  let updates = 0;
  doc.on("update", () => updates++);
  const write = () => {
    doc.off("beforeTransaction", write);
    text(right).format(2, 1, { bold: null });
  };
  doc.on("beforeTransaction", write);
  try {
    const result = model.apply({ type: "joinBlocks", block: ref(left), next: ref(right) }, before.revision);
    same(result, { ok: false, reason: "stale-projection" }, "A structural edit used stale text");
    check(updates === 0 && text(right).toString() === "a��b", "The model wrote bytes after the stale-projection refusal");
    compareLive(model, doc);
    return { protectedItems: verify.reduce((total, checkItem) => total + checkItem(doc), 0), updates };
  } finally {
    model.destroy();
    close(doc);
  }
}

function repairsUnjournaledText() {
  const { doc, verify } = randomDocument(random(17));
  const target = paragraph("a🖋b");
  body(doc).insert(0, [target]);
  const model = bindDocument(body(doc));
  try {
    const revision = model.project().revision;
    text(target).format(2, 1, { bold: null });
    const projection = model.project();
    check(projection.revision > revision && projection.blocks[0].kind === "text-block", "An unjournaled text change did not invalidate its block");
    same(
      projection.blocks[0].inline.map((part) => (part.kind === "text" ? part.text : "")),
      ["a��b"],
      "The projection reused the old text",
    );
    compareLive(model, doc);
    return { protectedItems: verify.reduce((total, checkItem) => total + checkItem(doc), 0) };
  } finally {
    model.destroy();
    close(doc);
  }
}

function refreshesTextProtection() {
  const { doc, verify } = randomDocument(random(17));
  const target = paragraph("unchanged text");
  body(doc).insert(0, [target]);
  const model = bindDocument(body(doc));
  try {
    const before = model.project().blocks[0];
    text(target).setAttribute("futureAttribute", "preserve");
    verify.push(remember(text(target)));
    const after = model.project().blocks[0];
    check(after !== before && after.kind === "text-block", "Changing text protection reused the old block");
    const [part] = after.inline;
    check(part.kind === "text" && part.text === "unchanged text" && part.protected === "unknown-attribute", "Text protection did not refresh");
    compareLive(model, doc);
    return { protectedItems: verify.reduce((total, checkItem) => total + checkItem(doc), 0) };
  } finally {
    model.destroy();
    close(doc);
  }
}

function refreshesSiblingPermissions() {
  const { doc, verify } = randomDocument(random(17));
  const nested = xml("bulletList", listItem("nested"));
  const item = xml("listItem", nested, paragraph("second"));
  body(doc).insert(0, [xml("bulletList", item)]);
  const model = bindDocument(body(doc));
  try {
    const block = () => flatten(model.project().blocks).find((block) => block.ref === ref(nested));
    check(block()?.kind === "opaque-block", "Expected a misplaced nested list");
    item.insert(0, [paragraph("first")]);
    check(block()?.kind === "block", "A sibling insertion did not refresh the nested list's permission");
    compareLive(model, doc);
    return { protectedItems: verify.reduce((total, checkItem) => total + checkItem(doc), 0) };
  } finally {
    model.destroy();
    close(doc);
  }
}

function deliversAfterSubscriberError() {
  const { doc, verify } = randomDocument(random(17));
  const target = paragraph("editable");
  body(doc).insert(0, [target]);
  const model = bindDocument(body(doc));
  const error = new Error("subscriber error");
  const start = model.project().revision;
  let received = -1;
  model.subscribe(() => {
    throw error;
  });
  model.subscribe((projection, changes) => {
    check(changes.fromRevision === start, "The later subscriber missed a revision");
    received = projection.revision;
  });
  let afterTransaction = false;
  doc.on("afterTransaction", () => (afterTransaction = true));
  try {
    let thrown: unknown;
    try {
      text(target).insert(0, "x");
    } catch (failure) {
      thrown = failure;
    }
    check(thrown === error && afterTransaction && received === model.project().revision, "A subscriber error stopped delivery or was lost");
    compareLive(model, doc);
    return { protectedItems: verify.reduce((total, checkItem) => total + checkItem(doc), 0), received };
  } finally {
    model.destroy();
    close(doc);
  }
}

export const documentIncrementalCases = defineCorpus("Document model", (test) => {
  test("incremental projection skips untouched blocks and is current inside earlier observers", observesOnlyChangedBlocks);
  test("incremental projection reports shifted sibling positions without replacing their views", reportsListPositions);
  test("incremental projection publishes all live writes queued by an earlier observer", publishesQueuedWrites);
  test("incremental projection refuses a stale structural plan without writing an update", refusesStalePlan);
  test("incremental projection refreshes text changed by an unjournaled surrogate split", repairsUnjournaledText);
  test("incremental projection refreshes protection when the visible text stays the same", refreshesTextProtection);
  test("incremental projection refreshes a child's permission after sibling insertion", refreshesSiblingPermissions);
  test("incremental projection delivers to later subscribers after an exception", deliversAfterSubscriberError);
  for (let seed = 0; seed < 24; seed++) {
    const current = seed;
    test(`incremental projection equals fresh projection after local and remote edits, seed ${current + 1}`, () => randomSequence(current));
  }
});
