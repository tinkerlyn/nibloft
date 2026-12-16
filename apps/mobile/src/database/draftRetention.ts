import type { Replica } from "../storage";

export type DraftTarget = { databaseId: string; rowId: string };
export type DraftSnapshot = { pages: ReadonlySet<string>; editing: ReadonlySet<string>; unresolved: boolean };

function addTarget(pages: Set<string>, target: DraftTarget) {
  pages.add(target.databaseId);
  if (target.rowId !== "schema") pages.add(target.rowId);
}

// Cell checkpoints are synchronous files, outside SQLite. Keep only their targets
// in memory, scoped to this open replica. Snapshot identity also fences a change
// through the guarded commit of an eviction.
class DraftRetention {
  private scanning = false;
  private checkpointRevision = 0;
  private targets = new Map<string, DraftTarget | null>();
  private editors = new Set<DraftTarget>();
  private listeners = new Set<() => void>();
  current: DraftSnapshot = { pages: new Set(), editing: new Set(), unresolved: false };

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publish() {
    const pages = new Set<string>();
    let unresolved = this.scanning;
    for (const target of this.targets.values()) {
      if (!target) unresolved = true;
      else addTarget(pages, target);
    }
    const editing = new Set<string>();
    for (const editor of this.editors) addTarget(editing, editor);
    this.current = { pages, editing, unresolved };
    for (const listener of this.listeners) listener();
  }

  // Mounted editors can overlap. A disk scan must never replace their leases.
  retainEditor(databaseId: string, rowId: string) {
    const editor = { databaseId, rowId };
    this.editors.add(editor);
    this.publish();
    return () => {
      if (this.editors.delete(editor)) this.publish();
    };
  }

  async restore(scan: () => Promise<Map<string, DraftTarget | null>>) {
    this.scanning = true;
    this.publish();
    // Rescan for file changes only. Opening and closing editors must not
    // restart the listing or keep the whole database cache protected.
    for (;;) {
      const before = this.checkpointRevision;
      const targets = await scan();
      if (before !== this.checkpointRevision) continue;
      this.targets = targets;
      this.scanning = false;
      this.publish();
      return;
    }
  }

  update(key: string, target?: DraftTarget) {
    const old = this.targets.get(key);
    if (target && old?.databaseId === target.databaseId && old.rowId === target.rowId) return;
    if (target) this.targets.set(key, target);
    else if (!this.targets.delete(key) && !this.scanning) return;
    this.checkpointRevision++;
    this.publish();
  }
}

const drafts = new WeakMap<Replica, DraftRetention>();
export function cellDraftRetention(replica: Replica) {
  let state = drafts.get(replica);
  if (!state) {
    state = new DraftRetention();
    drafts.set(replica, state);
  }
  return state;
}
