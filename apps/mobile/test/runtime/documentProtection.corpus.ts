import * as Y from "yjs";
import { bindDocument, type Block, type EditIntent } from "../../src/reuse/document";
import {
  body,
  check,
  close,
  codeEdits,
  editCases,
  editTypes,
  element,
  equalBytes,
  fixture,
  flatten,
  fresh,
  listItem,
  load,
  paragraph,
  permutations,
  range,
  readOnly,
  ref,
  remember,
  rememberItems,
  run,
  snapshot,
  text,
  visible,
  xml,
} from "./documentFixtures";
import { defineCorpus, toHex } from "./suite";

const inlineKinds = [
  "mark",
  "mark before",
  "mark after",
  "mark elsewhere",
  "attribute",
  "inline start",
  "inline middle before",
  "inline middle after",
  "inline end",
] as const;
const placements = ["previous sibling", "next sibling", "parent", "child"] as const;
const contexts = ["list item", "quote", "callout", "nested list"] as const;
type InlineKind = (typeof inlineKinds)[number];

function unknownBlock() {
  const block = xml("futureBlock", paragraph("opaque child"));
  block.setAttribute("payload", "keep 🖋");
  return block;
}

function inlineSample(kind: InlineKind, protectedContent = true): { target: Y.XmlElement; opaque: Y.XmlElement | Y.XmlText; offset: number } {
  if (kind === "mark" || kind === "mark before" || kind === "mark after" || kind === "mark elsewhere") {
    const marked = new Y.XmlText();
    marked.insert(0, "cd", protectedContent ? { futureMark: { value: "kept", payload: { levels: [1, 2] } } } : {});
    if (kind === "mark") return { target: xml("paragraph", marked), opaque: marked, offset: 1 };
    const offset = kind === "mark before" ? 2 : kind === "mark after" ? 4 : 1;
    return { target: xml("paragraph", run("ab"), marked, run("ef")), opaque: marked, offset };
  }
  if (kind === "attribute") {
    const target = paragraph("abcd");
    if (protectedContent) target.setAttribute("futureAttribute", "keep e\u0301");
    return { target, opaque: target, offset: 2 };
  }
  const opaque = xml(protectedContent ? "futureInline" : "hardBreak");
  if (protectedContent) opaque.setAttribute("payload", "opaque 🖋");
  if (kind === "inline start") return { target: xml("paragraph", opaque, run("abcd")), opaque, offset: 1 };
  if (kind === "inline end") return { target: xml("paragraph", run("abcd"), opaque), opaque, offset: 4 };
  return { target: xml("paragraph", run("ab"), opaque, run("cd")), opaque, offset: kind === "inline middle before" ? 2 : 3 };
}

const scenarios = [
  ...inlineKinds.map((inline) => ({ name: inline, inline })),
  ...contexts.flatMap((context) => placements.map((placement) => ({ name: `${context}, ${placement}`, context, placement }))),
];
type Scenario = (typeof scenarios)[number];

function scenarioDoc(scenario: Scenario, protectedContent = true) {
  const doc = fresh(17);
  const inline = "inline" in scenario ? inlineSample(scenario.inline, protectedContent) : null;
  const target = inline?.target ?? paragraph("abcd");
  const listSibling = "placement" in scenario && scenario.context === "nested list" && ["previous sibling", "next sibling"].includes(scenario.placement);
  const opaque = inline?.opaque ?? (protectedContent ? unknownBlock() : xml(listSibling ? "listItem" : "blockquote", paragraph("opaque child")));
  const next = paragraph("next");
  const collaborator = paragraph("remote words");
  let prose = [target, next];

  if ("placement" in scenario) {
    if (scenario.placement === "parent") {
      (opaque as Y.XmlElement).insert(1, [target]);
      prose = [opaque as Y.XmlElement, next];
    } else if ((scenario.placement === "next sibling" || scenario.placement === "child") && scenario.context !== "nested list") {
      prose = [target, opaque as Y.XmlElement, next];
    } else if (scenario.placement === "previous sibling" && scenario.context !== "nested list") {
      prose = [opaque as Y.XmlElement, target, next];
    }
  }

  const context = "context" in scenario ? scenario.context : "list item";
  const quote = context === "quote" || context === "callout" ? xml(context === "quote" ? "blockquote" : context, ...prose) : null;
  const holder = quote
    ? xml("listItem", paragraph("lead"), quote)
    : prose[0] === target
      ? xml("listItem", ...prose)
      : xml("listItem", paragraph("lead"), ...prose);
  const children = [listItem("before"), holder, listItem("after")];
  if ("placement" in scenario && context === "nested list") {
    if (scenario.placement === "previous sibling") children.splice(1, 0, opaque as Y.XmlElement);
    if (scenario.placement === "next sibling") children.splice(2, 0, opaque as Y.XmlElement);
    if (scenario.placement === "child") holder.insert(1, [opaque]);
  }
  const list = xml("bulletList", ...children);
  const root = context === "nested list" ? xml("bulletList", xml("listItem", paragraph("outer"), list)) : list;
  body(doc).insert(0, [collaborator, root]);
  const adjacent = target.toArray().find((node): node is Y.XmlText => node instanceof Y.XmlText && node !== opaque);
  const remoteText = (opaque === target || ("placement" in scenario && scenario.placement === "parent") ? undefined : adjacent) ?? text(collaborator);
  const remoteOffset =
    remoteText === adjacent && "placement" in scenario ? (scenario.placement === "previous sibling" ? 0 : remoteText.length) : remoteText === adjacent ? 1 : 7;
  const remotePosition = Y.createRelativePositionFromTypeIndex(remoteText, remoteOffset);
  return {
    doc,
    opaque,
    container: ref(quote ?? holder),
    remotePosition,
    refs: { first: ref(target), next: ref(next), list: ref(list), item: ref(holder), root: ref(root), offset: inline?.offset ?? 2 },
  };
}

function checkRefusal(doc: Y.Doc, before: Uint8Array, reason: string, context: string) {
  check(["protected-content", "missing-block", "unsupported-structure"].includes(reason), `${context}: unexpected refusal ${reason}`);
  equalBytes(Y.encodeStateAsUpdate(doc), before, `${context}: refused edit changed the state`);
}

function exercise(scenario: Scenario, type: EditIntent["type"], crossing?: readonly [number, number]) {
  const { doc, opaque, container, remotePosition, refs } = scenarioDoc(scenario);
  const tracking =
    "inline" in scenario && scenario.inline === "mark elsewhere" && type === "replaceText" && !crossing
      ? { user: { id: "editor", name: "Fixture editor" }, now: () => 1_700_000_000_000 }
      : undefined;
  const model = bindDocument(body(doc), tracking);
  const protect = remember(opaque);
  const initial = Y.encodeStateAsUpdate(doc);
  const vector = Y.encodeStateVector(doc);
  const peer = load(initial, 31);
  const deletingPeer = load(initial, 4_294_967_290);
  try {
    let transactions = 0;
    doc.on("afterTransaction", () => transactions++);
    const deletesContainer = type === "deleteBlock" && "placement" in scenario && scenario.placement === "child";
    const intent: EditIntent = crossing
      ? { type: "replaceText", range: range(refs.first, ...crossing), text: "" }
      : deletesContainer
        ? { type, block: container }
        : editCases[type](refs);
    const projection = model.project();
    const result = model.apply(intent, projection.revision);
    let cleanControl: string | null = null;
    if (!result.ok && result.reason === "unsupported-structure") {
      const clean = scenarioDoc(scenario, false);
      const control = bindDocument(body(clean.doc));
      try {
        const outcome = control.apply(editCases[type](clean.refs), control.project().revision);
        cleanControl = outcome.ok ? "applied" : outcome.reason;
      } finally {
        control.destroy();
        close(clean.doc);
      }
    }
    if (crossing) check(!result.ok && result.reason === "protected-content", "Deletion across the marked run was allowed");
    if (deletesContainer) check(!result.ok && result.reason === "protected-content", "Deleting a wrapper with an unknown child was allowed");
    if (!result.ok) {
      check(transactions === 0, "A refused intent emitted a transaction");
      checkRefusal(doc, initial, result.reason, `${scenario.name}, ${type}`);
    }
    if ("inline" in scenario) {
      if (
        scenario.inline === "attribute" &&
        ["replaceText", "toggleMark", "setMark", "formatBlocks", "deleteBlock", "splitBlock", "joinBlocks", "insertHardBreak"].includes(type)
      ) {
        check(!result.ok && result.reason === "protected-content", "A paragraph with an unknown attribute was editable");
      }
      const mixedMark = scenario.inline.startsWith("mark ");
      if (mixedMark && ["splitBlock", "joinBlocks"].includes(type)) {
        check(!result.ok && result.reason === "protected-content", "A structural edit of the marked run was allowed");
      }
      if ((scenario.inline.startsWith("inline") || mixedMark) && intent.type === "replaceText" && !crossing) {
        check(result.ok, "Typing beside opaque inline content was refused");
        const before = flatten(projection.blocks).find((block) => block.ref === refs.first);
        const after = flatten(model.project().blocks).find((block) => block.ref === refs.first);
        check(before && after?.kind === "text-block", "The edited paragraph disappeared");
        const textBefore = visible(before);
        const expected = textBefore.slice(0, refs.offset) + intent.text + textBefore.slice(refs.offset);
        check(visible(after) === expected, "Typing landed on the wrong side of protected content");
        if (tracking) check(after.attrs.editedBy === tracking.user.id && after.attrs.editedAt === tracking.now(), "The edit was not tracked");
      }
      if (scenario.inline === "mark" && (type === "replaceText" || type === "toggleMark" || type === "setMark")) {
        check(!result.ok && result.reason === "protected-content", "An unknown-mark text run was editable");
      }
    }
    let protectedItems = protect(doc);
    const collaborator = Y.createAbsolutePositionFromRelativePosition(remotePosition, peer);
    check(collaborator?.type instanceof Y.XmlText, "Concurrent typing lost its target");
    collaborator.type.insert(collaborator.index, "📝");
    text(element(body(deletingPeer), 0)).delete(0, 1);
    const deletion = Y.encodeStateAsUpdate(deletingPeer, vector);
    check(Y.decodeUpdate(deletion).structs.length === 0, "Expected delete-only concurrent update");
    const deltas = [Y.encodeStateAsUpdate(doc, vector), Y.encodeStateAsUpdate(peer, vector), deletion];
    let merged: ReturnType<typeof snapshot> | undefined;
    for (const order of permutations(deltas)) {
      const joined = load(initial, 42);
      try {
        for (const update of order) Y.applyUpdate(joined, update);
        protectedItems += protect(joined);
        const state = snapshot(joined);
        if (merged) check(merged.update === state.update && merged.vector === state.vector, "Merge orders diverged");
        else merged = state;
      } finally {
        close(joined);
      }
    }
    check(merged, "Expected a merged result");
    return {
      result: result.ok ? "applied" : result.reason,
      cleanControl,
      unknownContentCausedRefusal: cleanControl === null ? null : cleanControl === "applied",
      protectedItems,
      deltas: deltas.map(toHex),
      local: snapshot(doc),
      merged,
    };
  } finally {
    model.destroy();
    for (const docToClose of [doc, peer, deletingPeer]) close(docToClose);
  }
}

function exactProtections(blocks: readonly Block[], prefix = ""): string[] {
  return blocks.flatMap((block, index) => {
    const at = `${prefix}${index}`;
    if (block.kind === "opaque-block") return [`${at}:block:${block.name}:${block.reason}`];
    if (block.kind === "block") return exactProtections(block.children, `${at}/`);
    return block.inline.flatMap((part, inline) =>
      part.kind === "opaque-inline"
        ? [`${at}:${inline}:inline:${part.name}:${part.reason}`]
        : part.kind === "text" && part.protected
          ? [`${at}:${inline}:text:${part.protected}`]
          : [],
    );
  });
}

const fixtureProtections = {
  supported: [],
  unknownBlock: ["1:block:futureBlock:unknown-node"],
  unknownInline: ["0:1:inline:futureInline:unknown-node"],
  unknownMark: ["1:0:text:unknown-mark", "1:1:text:unknown-mark"],
  unknownAttribute: ["1:block:paragraph:unknown-attribute"],
  webFamilies: ["table", "columns", "tabsBlock", "syncedBlock", "databaseBlock"].map((name, i) => `${i + 1}:block:${name}:unknown-node`),
  interop: ["1:block:table:unknown-node"],
} as const;

function openAndReceive(update: Uint8Array, expected?: readonly string[]) {
  const remote = load(update, 617);
  const receiving = fresh(618);
  const model = bindDocument(body(receiving));
  try {
    const projection = readOnly(remote, () => {
      const opened = bindDocument(body(remote));
      try {
        return opened.project().blocks;
      } finally {
        opened.destroy();
      }
    });
    if (expected)
      check(
        JSON.stringify(exactProtections(projection)) === JSON.stringify(expected),
        `Unexpected projections: ${JSON.stringify(exactProtections(projection))}`,
      );
    const projections: unknown[] = [];
    body(receiving).observeDeep(() => projections.push(readOnly(receiving, () => model.project().blocks)));
    Y.applyUpdate(receiving, update);
    readOnly(receiving, () => {
      check(projections.length === 1 && model.project().revision === 1, "Expected one projection during remote apply");
      check(JSON.stringify(projections[0]) === JSON.stringify(projection), "Projection inside remote apply differed");
      check(JSON.stringify(model.project().blocks) === JSON.stringify(projection), "Projection after remote apply differed");
    });
    equalBytes(Y.encodeStateAsUpdate(receiving), Y.encodeStateAsUpdate(remote), "Remote fixture round trip changed bytes");
    return { ...snapshot(receiving), projection: JSON.stringify(projection) };
  } finally {
    model.destroy();
    close(remote);
    close(receiving);
  }
}

function refusalFixtures() {
  const doc = load(fixture("unknownBlock"), 617);
  const model = bindDocument(body(doc));
  const {
    blocks: [before, opaque, after],
    revision,
  } = model.project();
  const protect = remember(element(body(doc), 1));
  const bytes = Y.encodeStateAsUpdate(doc);
  try {
    const intents: EditIntent[] = [
      { type: "replaceText", range: { from: { block: before.ref, offset: 2 }, to: { block: after.ref, offset: 2 } }, text: "paste" },
      { type: "joinBlocks", block: before.ref, next: opaque.ref },
      { type: "setBlockType", block: opaque.ref, blockType: "heading" },
      { type: "deleteBlock", block: opaque.ref },
    ];
    let transactions = 0;
    doc.on("afterTransaction", () => transactions++);
    for (const intent of intents) {
      const result = model.apply(intent, revision);
      check(!result.ok && result.reason === "protected-content", `Expected atomic refusal from ${intent.type}`);
      equalBytes(Y.encodeStateAsUpdate(doc), bytes, "Refusal changed the state");
    }
    check(transactions === 0, "Refusal emitted a transaction");
    text(element(body(doc), 0)).insert(0, "remote");
    const intent = { type: "replaceText", range: range(before.ref, 0), text: "native" } as const;
    const stale = model.apply(intent, revision);
    check(!stale.ok && stale.reason === "stale-projection", "A stale revision was accepted");
    doc.transact(() => {
      const active = model.apply(intent, model.project().revision);
      check(!active.ok && active.reason === "active-transaction", "An enclosing transaction was accepted");
    });
    check(visible(model.project().blocks[0]) === "remotebefore", "A refused stale or enclosed edit changed text");
    return { protectedItems: protect(doc), ...snapshot(doc) };
  } finally {
    model.destroy();
    close(doc);
  }
}

function unknownInlineRefusals() {
  const doc = load(fixture("unknownInline"), 617);
  const model = bindDocument(body(doc));
  const {
    blocks: [block],
    revision,
  } = model.project();
  const verify = remember(element(element(body(doc), 0), 1));
  try {
    const before = Y.encodeStateAsUpdate(doc);
    const crossed = range(block.ref, 3, 6);
    for (const intent of [
      { type: "replaceText", range: crossed, text: "paste" },
      { type: "toggleMark", range: crossed, mark: "bold" },
      { type: "splitBlock", block: block.ref, offset: 2 },
    ] as const) {
      const result = model.apply(intent, revision);
      check(!result.ok && result.reason === "protected-content", `Expected a protected-content refusal from ${intent.type}`);
      equalBytes(Y.encodeStateAsUpdate(doc), before, "Refusal changed the state");
    }
    check(model.apply({ type: "replaceText", range: range(block.ref, 4), text: "!" }, revision).ok, "Adjacent typing was refused");
    check(model.apply({ type: "toggleMark", range: range(block.ref, 6, 11), mark: "italic" }, model.project().revision).ok, "Adjacent format was refused");
    check(visible(model.project().blocks[0]) === "left!\ufffcright", "Adjacent edit changed opaque position");
    return { protectedItems: verify(doc), ...snapshot(doc) };
  } finally {
    model.destroy();
    close(doc);
  }
}

function guardPlainLookingText(name: "unknownMark" | "unknownAttribute") {
  const doc = load(fixture(name), 617);
  const model = bindDocument(body(doc));
  try {
    const { blocks, revision } = model.project();
    const target = element(body(doc), 1);
    const verify = remember(name === "unknownMark" ? text(target) : target);
    const before = Y.encodeStateAsUpdate(doc);
    let protectedItems = 0;
    for (const [from, to] of [
      [6, 7],
      [0, 0],
    ]) {
      const result = model.apply({ type: "replaceText", range: range(blocks[1].ref, from, to), text: "x" }, revision);
      check(!result.ok && result.reason === "protected-content", "Plain-looking text inside a protected type was editable");
      equalBytes(Y.encodeStateAsUpdate(doc), before, "Refused typing changed bytes");
      protectedItems += verify(doc);
    }
    return { protectedItems, ...snapshot(doc) };
  } finally {
    model.destroy();
    close(doc);
  }
}

function malformedValues() {
  const doc = fresh(17);
  try {
    const heading = new Y.XmlElement<Record<string, string>>("heading");
    heading.setAttribute("level", "3");
    const hidden = xml("paragraph");
    hidden.setAttribute("__proto__", "future");
    const embedded = xml("paragraph", new Y.XmlText());
    body(doc).insert(0, [xml("listItem"), heading, hidden, xml("bulletList", xml("horizontalRule")), embedded]);
    text(embedded).insertEmbed(0, { future: true });
    return openAndReceive(Y.encodeStateAsUpdate(doc), [
      "0:block:listItem:invalid-content",
      "1:block:heading:invalid-attribute",
      "2:block:paragraph:unknown-attribute",
      "3:block:bulletList:invalid-content",
      "4:0:inline:XmlText embed:invalid-content",
    ]);
  } finally {
    close(doc);
  }
}

function foreignValues() {
  const doc = fresh(17);
  const model = bindDocument(body(doc));
  try {
    const foreign = new Y.Map();
    foreign.set("payload", { nested: ["keep", 42] });
    const prose = xml("paragraph");
    const item = xml("listItem", prose);
    const list = xml("bulletList", item);
    (body(doc) as unknown as Y.Array<unknown>).insert(0, ["a", "b", list, foreign, new Y.Text()]);
    (list as unknown as Y.Array<unknown>).insert(1, [42, { payload: true }]);
    (prose as unknown as Y.Array<unknown>).insert(0, [false, null]);
    const before = Y.encodeStateAsUpdate(doc);
    const opened = openAndReceive(before, [
      "0:block:string:unknown-node",
      "1:block:string:unknown-node",
      "2/0/0:0:inline:boolean:unknown-node",
      "2/0/0:1:inline:null:unknown-node",
      "2/1:block:number:unknown-node",
      "2/2:block:object:unknown-node",
      "3:block:Y.Map:unknown-node",
      "4:block:Y.Text:unknown-node",
    ]);
    const strays: Y.Item[] = [];
    for (let item = body(doc)._start; item; item = item.right) if (!item.deleted) strays.push(item);
    const verifyStrays = rememberItems(strays);
    const verifyList = remember(list);
    const { blocks, revision } = model.project();
    for (const target of [blocks[0], blocks[2]]) {
      const result = model.apply({ type: "deleteBlock", block: target.ref }, revision);
      check(!result.ok && result.reason === "protected-content", "Deleting a foreign value or its list was allowed");
      equalBytes(Y.encodeStateAsUpdate(doc), before, "Refused foreign delete changed bytes");
    }
    check(
      model.apply({ type: "insertBlock", before: blocks[0].ref, blockType: "horizontalRule" }, revision).ok,
      "Insertion next to foreign values was refused",
    );
    return { opened, edited: snapshot(doc), protectedItems: verifyStrays(doc) + verifyList(doc) };
  } finally {
    model.destroy();
    close(doc);
  }
}

function deepTree() {
  const doc = fresh(17);
  try {
    let parent = body(doc);
    for (let depth = 0; depth < 256; depth++) {
      const quote = xml("blockquote");
      parent.push([quote]);
      parent = quote;
    }
    const prefix = "0/".repeat(128);
    return openAndReceive(Y.encodeStateAsUpdate(doc), [`${prefix}0:block:blockquote:invalid-content`]);
  } finally {
    close(doc);
  }
}

function mix(hash: number, bytes: Uint8Array) {
  for (let index = 0; index < bytes.length; index++) hash = Math.imul(hash ^ bytes[index], 0x01000193);
  return hash;
}

const seedsPerSample = 10;
const stepsPerSeed = 200;

function layoutOf(root: Y.XmlFragment): string {
  return root
    .toArray()
    .map((node) => {
      if (node instanceof Y.XmlText) {
        const parts = node.toDelta() as { attributes?: Record<string, unknown> }[];
        return parts.some(({ attributes }) => attributes?.futureMark) ? "marked text" : "text";
      }
      if (!(node instanceof Y.XmlElement)) return "opaque value";
      const keys = Object.keys(node.getAttributes()).sort();
      return `${node.nodeName}[${keys.join(",")}](${layoutOf(node)})`;
    })
    .join(",");
}

function scaledFixture(pick: (limit: number) => number) {
  const doc = fresh(17);
  const sample = inlineSample(inlineKinds[pick(inlineKinds.length)]);
  const listDepth = pick(3);
  const quoteDepth = pick(3);
  const neighborPosition = pick(5);
  const withAttribute = pick(3) === 0;
  const neighbor = neighborPosition === 0 ? null : unknownBlock();
  const inside = [sample.target, paragraph("scratch")];
  if (neighbor && neighborPosition >= 3) inside.splice(neighborPosition - 3, 0, neighbor);
  let roots = inside;
  const ancestors: Y.XmlElement[] = [];
  for (let depth = 0; depth < listDepth; depth++) {
    const item = xml("listItem", paragraph("lead"), ...roots);
    const list = xml("bulletList", listItem("prior"), item);
    ancestors.push(item, list);
    roots = [list];
  }
  for (let depth = 0; depth < quoteDepth; depth++) {
    const quote = xml("blockquote", ...roots);
    ancestors.push(quote);
    roots = [quote];
  }
  const host = withAttribute && ancestors.length ? ancestors[pick(ancestors.length)] : undefined;
  if (host) {
    host.setAttribute("futureAttribute", "keep ancestor metadata");
    roots.push(paragraph("outside"));
  }
  if (neighbor && neighborPosition === 1) roots.unshift(neighbor);
  if (neighbor && neighborPosition === 2) roots.push(neighbor);
  body(doc).insert(0, roots);
  const verify = [remember(sample.opaque), ...(neighbor ? [remember(neighbor)] : [])];
  if (host) {
    const attribute = host._map.get("futureAttribute");
    check(host._item && attribute, "Expected the integrated ancestor and attribute items");
    verify.push(rememberItems([host._item, attribute]));
  }
  return { doc, sample, verify, layout: layoutOf(body(doc)) };
}

/** The edits the seeds below were made with. The edits added since have a run of their own. */
const added = new Set<string>([
  "insertFragment",
  "wrapInQuote",
  "liftFromQuote",
  "wrapInCallout",
  "liftFromCallout",
  "wrapInToggle",
  "unwrapToggle",
  ...codeEdits,
]);
const seededTypes = editTypes.filter((type) => !added.has(type));

/**
 * The state as a Document opened from it holds it. Two replicas in the same state can keep neighbouring deleted ranges
 * as one record or as two, because Yjs does not join every range it cleans up: a block whose colour was set twice and
 * that is then deleted is enough. Loading a state joins them.
 */
function settled(state: Uint8Array) {
  const doc = load(state, 1);
  try {
    return Y.encodeStateAsUpdate(doc);
  } finally {
    close(doc);
  }
}

/** With `holders`, the edits also put quotes and callouts around lines and take lines out of them, make toggles of lines and lines of toggles, and the replicas' states are compared settled. */
function scaledLossless(firstSeed: number, holders = false) {
  const types = holders ? editTypes : seededTypes;
  let digest = 0x811c9dc5;
  let protectedItems = 0;
  let protectedTargets = 0;
  const layouts: string[] = [];
  for (let seed = firstSeed; seed < firstSeed + seedsPerSample; seed++) {
    let state = seed * 7919 + 3;
    const pick = (limit: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state >>> 8) % limit;
    };
    const { doc: local, sample, verify, layout } = scaledFixture(pick);
    layouts.push(layout);
    const protectedRef = ref(sample.target);
    const remote = load(Y.encodeStateAsUpdate(local), 42);
    const model = bindDocument(body(local));
    try {
      let vector = Y.encodeStateVector(local);
      let projection = model.project();
      for (let step = 0; step < stepsPerSeed; step++) {
        const blocks = flatten(projection.blocks);
        const prose = blocks.filter((block) => block.kind === "text-block");
        const selected = blocks.find((block) => block.ref === protectedRef);
        const target = (pick(2) === 0 && selected ? selected : prose[pick(prose.length)]) ?? projection.blocks[0];
        if (target.ref === protectedRef) protectedTargets++;
        const offset = target.kind === "text-block" ? Math.min(sample.offset, target.length) : 0;
        const list = blocks.find((block) => block.kind === "block" && block.name === "bulletList");
        const item = blocks.filter((block) => block.kind === "block" && block.name === "listItem").at(-1);
        const next = prose[prose.indexOf(target as (typeof prose)[number]) + 1]?.ref ?? target.ref;
        const picked = types[pick(types.length)];
        const type = blocks.length < 12 ? picked : picked === "insertBlock" || picked === "insertListItem" || picked === "splitBlock" ? "replaceText" : picked;
        const intent = editCases[type]({ first: target.ref, next, list: list?.ref ?? "", item: item?.ref ?? "", root: projection.blocks[0].ref, offset });
        const result = model.apply(intent, projection.revision);
        if (result.ok) projection = model.project();
        for (const checkItem of verify) protectedItems += checkItem(local);
        if (step % 10 === 9) {
          const delta = Y.encodeStateAsUpdate(local, vector);
          Y.applyUpdate(remote, delta);
          if (holders)
            equalBytes(settled(Y.encodeStateAsUpdate(remote)), settled(Y.encodeStateAsUpdate(local)), `Seed ${seed}, step ${step}: replicas diverged`);
          else equalBytes(Y.encodeStateAsUpdate(remote, vector), delta, `Seed ${seed}, step ${step}: replicas diverged`);
          digest = mix(digest, delta);
          for (const checkItem of verify) protectedItems += checkItem(remote);
          vector = Y.encodeStateVector(local);
        }
      }
      const merged = Y.encodeStateAsUpdate(local);
      if (!holders) equalBytes(merged, Y.encodeStateAsUpdate(remote), `Seed ${seed}: full state diverged`);
      digest = mix(digest, merged);
    } finally {
      model.destroy();
      close(local);
      close(remote);
    }
  }
  check(protectedTargets > 0, "Scaled edits never targeted opaque content");
  return { seeds: seedsPerSample, stepsPerSeed, layouts, protectedItems, protectedTargets, updateDigest: (digest >>> 0).toString(16).padStart(8, "0") };
}

export const documentProtectionCases = defineCorpus("Document model", (test) => {
  for (const [name, expected] of Object.entries(fixtureProtections)) {
    test(`opening and remote delivery of ${name} never writes`, () => openAndReceive(fixture(name as keyof typeof fixtureProtections), expected));
  }
  test("foreign values at root, list and inline depth survive remote opening", foreignValues);
  test("deep remote tree stops at a protected placeholder", deepTree);
  test("opaque crossings, stale revisions and enclosing transactions refuse atomically", refusalFixtures);
  test("opaque inline ranges refuse and adjacent text and marks preserve the atom", unknownInlineRefusals);
  for (const name of ["unknownMark", "unknownAttribute"] as const) {
    test(`plain-looking text refuses edits with ${name}`, () => guardPlainLookingText(name));
  }
  test("malformed blocks, hidden attributes and text embeds survive remote opening", malformedValues);
  for (const scenario of scenarios) {
    for (const type of editTypes) test(`${scenario.name} / ${type} preserves opaque items in all merge orders`, () => exercise(scenario, type));
    if ("inline" in scenario && (scenario.inline === "mark before" || scenario.inline === "mark after")) {
      const boundary = scenario.inline === "mark before" ? 2 : 4;
      test(`${scenario.name} / delete across the boundary refuses in all merge orders`, () => exercise(scenario, "replaceText", [boundary - 1, boundary + 1]));
    }
  }
  for (let firstSeed = 0; firstSeed < 300; firstSeed += seedsPerSample) {
    const seed = firstSeed;
    test(`scaled losslessness, seeds ${seed + 1}–${seed + seedsPerSample}`, () => scaledLossless(seed));
  }
  for (let firstSeed = 0; firstSeed < 100; firstSeed += seedsPerSample) {
    const seed = firstSeed;
    test(`scaled losslessness with quotes and callouts put around lines, seeds ${seed + 1}–${seed + seedsPerSample}`, () => scaledLossless(seed, true));
  }
});
