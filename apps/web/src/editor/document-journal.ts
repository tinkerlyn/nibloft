import { IndexeddbPersistence, PREFERRED_TRIM_SIZE, storeState } from "y-indexeddb";
import * as Y from "yjs";

const toText = (bytes: Uint8Array) => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
const toBytes = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

function recordsOf(prefix: string) {
  try {
    return Object.keys(localStorage).filter((key) => key.startsWith(prefix));
  } catch {
    return [];
  }
}

/**
 * This device's copy of a page's text, which also holds the last keys typed before the page is closed.
 *
 * A browser drops the writes to IndexedDB that wait when a page goes away, and what its socket hasn't sent: each key is a
 * write, so closing a page at once lost the last ones for good. What was typed here and isn't confirmed yet is therefore
 * put in `localStorage`, which takes it at once, when the page is hidden or closed and when this copy is closed. It is
 * merged the next time the page is opened, and goes to the server from there.
 */
export class DocumentJournal extends IndexeddbPersistence {
  /** Typed here, and not known to be in the database. */
  private waiting = new Set<Uint8Array>();
  private readonly records: string;
  private readonly record: string;
  private kept = false;

  constructor(name: string, doc: Y.Doc) {
    super(name, doc);
    this.records = `nibloft-last-keys:${name}:`;
    // Each open copy of the page has its own: another tab, or the other pane.
    this.record = this.records + doc.clientID;
    doc.off("update", this._storeUpdate);
    this._storeUpdate = this.storeUpdate;
    doc.on("update", this._storeUpdate);
    this.on("synced", this.takeRecords);
    // `visibilitychange` comes up from the document. A phone may end a hidden page without another word.
    window.addEventListener("pagehide", this.keepWaiting);
    window.addEventListener("visibilitychange", this.keepWaiting);
  }

  /** As y-indexeddb does it, but it knows when the write is done. */
  private storeUpdate = (update: Uint8Array, origin: unknown, _doc?: Y.Doc, transaction?: Y.Transaction) => {
    if (origin === this) return;
    const typed = !!transaction?.local;
    if (typed) this.waiting.add(update);
    const stored = () => {
      if (!typed) return;
      this.waiting.delete(update);
      if (!this.waiting.size) this.forgetKept();
    };
    if (this.db) this.write(update, stored);
    // The database takes what is in the document as it opens, but says nothing when that is done. Twice does no harm.
    else if (typed) void this.whenSynced.then(() => !this._destroyed && this.write(update, stored));
  };

  private write(update: Uint8Array, stored: () => void) {
    const transaction = this.db!.transaction("updates", "readwrite");
    transaction.oncomplete = stored;
    transaction.objectStore("updates").add(update);
    if (++this._dbsize < PREFERRED_TRIM_SIZE) return;
    clearTimeout(this._storeTimeoutId);
    this._storeTimeoutId = setTimeout(() => {
      this._storeTimeoutId = null;
      void storeState(this, false);
    }, this._storeTimeout);
  }

  private keepWaiting = () => {
    if (!this.waiting.size) return;
    try {
      localStorage.setItem(this.record, toText(Y.mergeUpdates([...this.waiting])));
      this.kept = true;
    } catch {
      // No room, or no storage: the database may still take it.
    }
  };

  private forgetKept() {
    if (!this.kept) return;
    this.kept = false;
    try {
      localStorage.removeItem(this.record);
    } catch {
      // Merging it again changes nothing.
    }
  }

  /** What was typed just before the page was closed the last time. */
  private takeRecords = () => {
    for (const key of recordsOf(this.records)) {
      try {
        const kept = localStorage.getItem(key);
        if (!kept) continue;
        const update = toBytes(kept);
        Y.applyUpdate(this.doc, update, this);
        // Another tab may have put more there meanwhile.
        this.write(update, () => localStorage.getItem(key) === kept && localStorage.removeItem(key));
      } catch (error) {
        console.error("What was typed last could not be read", error);
      }
    }
  };

  override destroy() {
    this.keepWaiting();
    window.removeEventListener("pagehide", this.keepWaiting);
    window.removeEventListener("visibilitychange", this.keepWaiting);
    return super.destroy();
  }
}
