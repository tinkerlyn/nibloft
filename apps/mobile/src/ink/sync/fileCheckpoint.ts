import type { ReadTransaction, Replica } from "../../storage";

export type FileRead = { incarnation: string; cursor: string | null; file_id: string; file_sha256: string };
export type FileCheckpoint = { read: FileRead | undefined; revisions: { id: string; revision: number }[] };

export function* fileRead(tx: ReadTransaction, pageId: string) {
  const [read] = yield* tx.all<FileRead>("SELECT incarnation,cursor,file_id,file_sha256 FROM file_ink_reads WHERE page_id = ?", [pageId]);
  return read;
}

// The foreground cursor is opaque. An acknowledgement can also change the
// projection without moving that cursor, so compare revisions in the writer.
export function* fileCheckpoint(tx: ReadTransaction, pageId: string) {
  const read = yield* fileRead(tx, pageId);
  const revisions = yield* tx.all<{ id: string; revision: number }>("SELECT id,revision FROM file_ink_annotations WHERE page_id = ? ORDER BY id", [pageId]);
  return { read, revisions };
}

// Closing a pane does not retire its FileInkSync or drain detached
// gestures. Keep identity evidence for the lifetime of that replica,
// including across queue restarts. This never grants access or pins bytes.
const displayedPdfs = new WeakMap<Replica, Map<string, { id: string; hash: string; generation: string }>>();

export function canDisplayPdf(replica: Replica, pageId: string, generation: string, id: string, hash: string) {
  const displayed = displayedPdfs.get(replica)?.get(pageId);
  return !displayed || (displayed.generation === generation && displayed.id === id && displayed.hash === hash);
}

export function rememberPdf(replica: Replica, pageId: string, generation: string, id: string, hash: string) {
  let displayed = displayedPdfs.get(replica);
  if (!displayed) displayedPdfs.set(replica, (displayed = new Map()));
  displayed.set(pageId, { id, hash, generation });
}

export function forgetPdf(replica: Replica, pageId: string) {
  displayedPdfs.get(replica)?.delete(pageId);
}

// A download queue can be replaced while a detached native view is still
// flushing. Keep these passive retention roots on the open replica. Snapshot
// identity fences a concurrent eviction, just like a mounted draft editor.
class PdfCanvases {
  private views = new Set<{ pageId: string }>();
  private listeners = new Set<() => void>();
  current: ReadonlySet<string> = new Set();

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publish() {
    this.current = new Set(Array.from(this.views, (view) => view.pageId));
    for (const listener of this.listeners) listener();
  }

  retain(pageId: string) {
    const view = { pageId };
    this.views.add(view);
    this.publish();
    return () => {
      if (this.views.delete(view)) this.publish();
    };
  }
}

const canvases = new WeakMap<Replica, PdfCanvases>();
export function pdfCanvases(replica: Replica) {
  let state = canvases.get(replica);
  if (!state) canvases.set(replica, (state = new PdfCanvases()));
  return state;
}
