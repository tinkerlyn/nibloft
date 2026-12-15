import type { InkCommit, InkEdit, InkItem, InkUpdate } from "./store";

/**
 * Applies edits again on top of items that may already contain them: an edit whose target is gone is skipped and an
 * item already present is not added twice. The same rule as `rebaseInkEdits` in the native module (InkModel.swift).
 *
 * Linear in the items and edits: each item sits in a slot (its position), found by ID; a replaced item's slot takes
 * its replacements, and items added at the end get slots of their own. A large erase among many strokes would
 * otherwise search and copy the whole list once per stroke.
 */
export function rebaseInkEdits(items: readonly InkItem[], edits: readonly InkEdit[]): InkItem[] {
  if (!edits.length) return [...items];
  const slots: InkItem[][] = items.map((item) => [item]);
  const slotOf = new Map<string, number>();
  for (const [index, item] of items.entries()) if (!slotOf.has(item.id)) slotOf.set(item.id, index);
  for (const edit of edits) {
    const fresh = edit.items.filter((item) => !slotOf.has(item.id) || item.id === edit.replace);
    if (edit.replace === undefined) {
      if (!fresh.length) continue;
      slots.push(fresh);
      for (const item of fresh) if (!slotOf.has(item.id)) slotOf.set(item.id, slots.length - 1);
      continue;
    }
    const index = slotOf.get(edit.replace);
    if (index === undefined) continue;
    const slot = slots[index]!;
    const at = slot.findIndex(({ id }) => id === edit.replace);
    slot.splice(at, 1, ...fresh);
    slotOf.delete(edit.replace);
    for (const item of fresh) if (!slotOf.has(item.id)) slotOf.set(item.id, index);
  }
  return slots.flat();
}

const contentKeys = new WeakMap<object, string>();

/** A cheap identity for an item's content: the packed bytes and transform, or the File anchor. */
function contentKey(item: InkItem): string {
  const value: object = "payload" in item ? item.payload : item.anchor;
  let key = contentKeys.get(value);
  if (key === undefined) {
    key = "payload" in item ? `${item.payload.data}|${JSON.stringify(item.payload.transform ?? null)}` : JSON.stringify(item.anchor);
    contentKeys.set(value, key);
  }
  return "anchor" in item ? `${item.color}|${key}` : key;
}

export function sameItems(a: readonly InkItem[], b: readonly InkItem[]) {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    const left = a[index]!;
    const right = b[index]!;
    if (left === right) continue;
    if (left.id !== right.id || contentKey(left) !== contentKey(right)) return false;
  }
  return true;
}

/** Updates are numbered across every feed of this JavaScript runtime, so a view never applies one twice. */
let lastSeq = 0;

/**
 * What the native ink view is told about the engine's items.
 *
 * The native view shows its own strokes the moment the Pencil lifts and reports each one as a commit. The engine
 * journals commits one at a time, so for a moment its items lack strokes the view already shows. Commits the engine
 * has not yet journalled are applied on top of every snapshot before comparing, and each update names the last commit
 * it accounts for (`seen`) so the native view re-applies any commit that crossed it on the bridge.
 *
 * The feed reads the engine's items itself (`source`), when the engine publishes and when a commit settles: a value
 * from the last React render can lag behind the engine and would drop a stroke the engine just journalled.
 *
 * Every settled commit is acknowledged (`settled` or `refused`, with `seen`), even when the items did not change, so
 * the view can forget the commits it keeps for rebasing and knows which of its undo steps are safe.
 */
export class NativeFeed {
  private shown: readonly InkItem[] = [];
  private local: InkCommit[] = [];
  private lastSeen: string | undefined;
  private sent = false;

  constructor(
    private readonly newId: () => string,
    private readonly source: () => readonly InkItem[],
  ) {}

  /** The native view made and already shows this commit. */
  committed(commit: InkCommit) {
    this.local.push(commit);
    this.lastSeen = commit.id;
    this.shown = rebaseInkEdits(this.shown, commit.edits);
  }

  /** Commits the engine has not journalled yet. */
  get inFlight(): readonly InkCommit[] {
    return this.local;
  }

  /** The update for the engine's current items, or undefined when the view already shows them. */
  refresh(): InkUpdate | undefined {
    return this.snapshot(false);
  }

  /**
   * The engine journalled the commit (its items now include it) or refused it (they never will): a snapshot when
   * the view must change, otherwise an acknowledgement without edits.
   */
  settle(commitId: string, refused: boolean): InkUpdate {
    this.local = this.local.filter(({ id }) => id !== commitId);
    const outcome = refused ? { refused: [commitId] } : { settled: [commitId] };
    const update = this.snapshot(refused);
    if (update) return { ...update, ...outcome };
    return { id: this.newId(), seq: ++lastSeq, edits: [], ...(this.lastSeen ? { seen: this.lastSeen } : {}), ...outcome };
  }

  private snapshot(force: boolean): InkUpdate | undefined {
    const expected = this.local.reduce<readonly InkItem[]>((current, commit) => rebaseInkEdits(current, commit.edits), this.source());
    if (this.sent && !force && sameItems(expected, this.shown)) return undefined;
    this.shown = expected;
    this.sent = true;
    return { id: this.newId(), seq: ++lastSeq, clear: true, edits: [{ items: expected }], ...(this.lastSeen ? { seen: this.lastSeen } : {}) };
  }
}

/**
 * Updates waiting to reach the native view, in order. React delivers only the latest prop value, so the prop carries
 * every update not yet rendered; the view skips those it already applied (`seq`).
 */
export class InkUpdateQueue {
  private queue: InkUpdate[] = [];

  push(update: InkUpdate): readonly InkUpdate[] {
    this.queue.push(update);
    return [...this.queue];
  }

  /** The view received these: drop them. */
  delivered(updates: readonly InkUpdate[]) {
    const last = updates.at(-1)?.seq;
    if (last !== undefined) this.queue = this.queue.filter(({ seq }) => seq === undefined || seq > last);
  }

  get pending(): readonly InkUpdate[] {
    return this.queue;
  }
}
