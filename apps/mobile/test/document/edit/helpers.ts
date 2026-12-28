import * as Y from "yjs";
import { expect } from "vitest";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { base64ToBytes } from "../../../src/reuse/surface";
import { DisplayAdapter, normalizeBlock } from "../../../src/document/edit/adapter";
import { createEditingContext, type ContextOptions, type EditingContext } from "../../../src/document/edit/context";
import { DocumentController, PASTE_LINE_LIMIT, pasteFits, type PasteSize } from "../../../src/document/edit/controller";
import { copyRules } from "../../../src/document/edit/copying";
import { documentDescriber } from "../../../src/document/edit/describe";
import { writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { applyPatch, type Acknowledgment, type Delivery, type Edit, type Patch, type Selection, type Snapshot } from "../../../src/document/input/protocol";
import webUpdates from "../../../../../packages/document-model/test/fixtures/web-updates.json";
import editorFamilies from "../fixtures/editor-families.json";

export { editorFamilies, webUpdates };

/** Card dates are relative to this moment, so the snapshots do not change with the day they run. */
export const NOW = new Date("2026-03-08T12:00:00Z");
export const describeOptions = { now: () => NOW, locale: "en" as const, dateOrder: "mdy" as const };

export const bytes = (base64: string) => base64ToBytes(base64)!;

/** A document as this device loads it: a fresh client ID, the body type first, then the web's update. */
export function loadDocument(update: Uint8Array, clientID: number) {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  doc.getXmlFragment(DOCUMENT_FIELD);
  Y.applyUpdate(doc, update);
  return doc;
}

/** A document written by the web peer stand-in, loaded by this device as an update. */
export function contentDocument(body: readonly ContentNode[], clientID = 7, peerID = 1) {
  const peer = new Y.Doc();
  peer.clientID = peerID;
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), body);
  const doc = loadDocument(Y.encodeStateAsUpdate(peer), clientID);
  peer.destroy();
  return doc;
}

/** The display a fresh adapter shows for the document now, with these toggles open: what every replica must equal. */
export function freshDisplay(
  doc: Y.Doc,
  binding: { project(): Parameters<DisplayAdapter["update"]>[0] },
  open: ReadonlySet<string> = new Set(),
  account: { pageTitle?: (pageId: string) => string | undefined } = {},
) {
  const describe = documentDescriber(doc, { ...describeOptions, ...account });
  return new DisplayAdapter(binding.project(), { describe, open: new Set(open) }).snapshot().blocks;
}

/**
 * A describer for golden files: date mentions show their stored date rather than a label relative to today, so a
 * golden does not record anything that depends on the day it was written.
 */
export function goldenDescriber(doc: Y.Doc) {
  const describe = documentDescriber(doc, { ...describeOptions, pageTitle: () => "Page" });
  return {
    ...describe,
    atom: (inline: Parameters<typeof describe.atom>[0]) => {
      if (inline.name !== "dateMention") return describe.atom(inline);
      const date = typeof inline.attrs.date === "string" ? inline.attrs.date : "";
      return (typeof inline.attrs.reminder === "number" ? "" : "@") + `date(${date})`;
    },
  };
}

/**
 * A controller over a document, with a replica of the view that changes only through the patches the controller
 * sends, and the deliveries it sent. Cards are described again only by `refreshCards`, not after a time.
 */
export function editing(doc: Y.Doc, options: ContextOptions = {}, account: { issuer?: string; pageTitle?: (pageId: string) => string | undefined } = {}) {
  const context = createEditingContext(doc.getXmlFragment(DOCUMENT_FIELD), options);
  const deliveries: Delivery[] = [];
  let replica: Snapshot;
  let sequence = 0;
  let due: (() => void) | undefined;
  const openToggles = new Set<string>();
  const take = (patch: Patch | undefined) => {
    if (patch) replica = applyPatch(replica, patch);
  };
  // The context can replace the editing document (a refused undo step): read the current one.
  const describe = documentDescriber(() => context.doc, { ...describeOptions, ...account });
  const controller = new DocumentController(context, {
    describe,
    copying: copyRules(describe, account),
    openToggles,
    schedule(run) {
      due = run;
      return () => (due = undefined);
    },
    send(delivery) {
      deliveries.push(delivery);
      if (delivery.type === "remote") take(delivery.patch);
      else if (delivery.type === "snapshot") replica = delivery.snapshot;
      else if (delivery.type === "acks") {
        for (const ack of delivery.acks) if (ack.status === "applied") take(ack.patch);
      }
    },
  });
  replica = controller.snapshot();
  const session = {
    /** The editing document: the context's current one, which a refused undo step replaces. */
    get doc() {
      return context.doc;
    },
    context,
    controller,
    deliveries,
    get replica() {
      return replica;
    },
    /** One edit as its own batch against the replica's revision. */
    edit(edit: Edit): Acknowledgment {
      return session.batch([edit])[0];
    },
    /** What a copy adds to the text on the pasteboard, as the view asks for it. */
    copied(range: Selection, revision = replica.revision) {
      controller.receive({ type: "copy", id: 1, revision, range });
      return deliveries.at(-1) as Extract<Delivery, { type: "copied" }>;
    },
    batch(edits: readonly Edit[], revision = replica.revision): Acknowledgment[] {
      return controller.applyBatch({ revision, edits: edits.map((edit) => ({ sequence: ++sequence, edit })) });
    },
    /** Opens or closes the toggle whose title is at a position, as its arrow does. */
    disclose(index: number, open = true) {
      controller.receive({ type: "disclose", block: session.ref(index), open });
    },
    /** Runs the cards' refresh that is due; whether one was. */
    refreshCards() {
      const run = due;
      due = undefined;
      run?.();
      return !!run;
    },
    /** The replica equals a fresh flattening of the model, at the controller's revision. Runs compare merged. */
    verify() {
      expect(replica.revision).toBe(controller.revision);
      expect(replica.blocks.map(normalizeBlock)).toEqual(freshDisplay(context.doc, context.binding, openToggles, account).map(normalizeBlock));
      // Every text change was placed by its splices, never by a whole-text replacement.
      expect(controller.unplacedTextChanges).toBe(0);
    },
    /** A display ref by position. */
    ref(index: number) {
      const block = replica.blocks.at(index);
      if (!block) throw new Error(`No display block at ${index}`);
      return block.ref;
    },
    text(index: number) {
      return replica.blocks
        .at(index)!
        .runs.map((run) => run.text)
        .join("");
    },
    /** A display block in canonical form. */
    block(index: number) {
      return normalizeBlock(replica.blocks.at(index)!);
    },
    texts() {
      return replica.blocks.map((block) =>
        block.kind === "card" ? `[${block.label}]` : block.kind === "divider" ? "---" : block.runs.map((run) => run.text).join(""),
      );
    },
    destroy() {
      controller.destroy();
      context.destroy();
    },
  };
  return session;
}

/** The model blocks of the Document, and of the root block holding `ref`, as the paste budget counts them. */
export function pasteSize(context: EditingContext, ref?: string): PasteSize {
  type Block = ReturnType<EditingContext["binding"]["project"]>["blocks"][number];
  const count = (block: Block): number => 1 + (block.kind === "block" ? block.children.reduce((total, child) => total + count(child), 0) : 0);
  const holds = (block: Block): boolean => block.ref === ref || (block.kind === "block" && block.children.some(holds));
  const roots = context.binding.project().blocks;
  const root = ref === undefined ? undefined : roots.find(holds);
  return {
    blocks: roots.reduce((total, block) => total + count(block), 0),
    rootBlocks: root ? count(root) : 0,
    topLevel: root?.ref === ref ? roots.length : 0,
  };
}

/** The most lines one paste may hold (see `pasteFits`). */
export function mostLines(size: PasteSize) {
  let count = 2;
  while (count < PASTE_LINE_LIMIT && pasteFits(size, new Array<number>(count + 1).fill(0), 1)) count++;
  return count;
}

/** The most hard breaks one line pasted into a block of `parts` inline parts may hold. */
export function mostBreaks(size: PasteSize, parts = 1) {
  let count = 1;
  while (pasteFits(size, [count + 1], parts)) count++;
  return count;
}

export const point = (block: string, offset: number) => ({ block, offset });
export const range = (block: string, from: number, to = from, end = block) => ({ from: point(block, from), to: point(end, to) });

/**
 * A document's state in a canonical encoding: loaded into a fresh replica and encoded again, so that two documents with
 * the same items, deletions and order compare equal even where Yjs split or merged items differently.
 */
export function canonicalState(doc: Y.Doc) {
  const copy = new Y.Doc();
  copy.getXmlFragment(DOCUMENT_FIELD);
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  const state = Y.encodeStateAsUpdate(copy);
  copy.destroy();
  return state;
}

/** A replica of the body decoded from an update, as another device would load it. */
export function decoded(update: Uint8Array) {
  const copy = new Y.Doc();
  copy.getXmlFragment(DOCUMENT_FIELD);
  Y.applyUpdate(copy, update);
  const json = copy.getXmlFragment(DOCUMENT_FIELD).toJSON();
  copy.destroy();
  return json;
}

/**
 * A peer that receives only what the context releases, update by update, as the journal and the server would; and
 * checks that the live document, a replica decoded from its encoded state and this peer all hold the same body.
 */
export function releasedPeer(context: EditingContext) {
  const peer = new Y.Doc();
  peer.getXmlFragment(DOCUMENT_FIELD);
  Y.applyUpdate(peer, context.encodeReleased());
  let updates = 0;
  const stop = context.onUpdate((update) => {
    updates++;
    Y.applyUpdate(peer, update, "device");
  });
  return {
    peer,
    get updates() {
      return updates;
    },
    /** The live document equals its own encoded state and the peer fed the update stream. */
    check() {
      const live = context.doc.getXmlFragment(DOCUMENT_FIELD).toJSON();
      expect(decoded(Y.encodeStateAsUpdate(context.doc))).toBe(live);
      expect(peer.getXmlFragment(DOCUMENT_FIELD).toJSON()).toBe(live);
      expect(decoded(context.encodeReleased())).toBe(live);
    },
    destroy() {
      stop();
      peer.destroy();
    },
  };
}

/**
 * Runs `check` for one seed of a random test; when it fails, its message starts with the command that runs that seed
 * alone.
 */
export async function rerunnable(seed: number, command: string, check: () => Promise<void>) {
  try {
    await check();
  } catch (error) {
    if (error instanceof Error) error.message = `seed ${seed} failed; run it alone with: ${command}\n${error.message}`;
    throw error;
  }
}
