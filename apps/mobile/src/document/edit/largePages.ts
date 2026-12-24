import { ConnectionError } from "../../connection/errors";
import type { Replica } from "../../storage";
import { readCatalogState } from "../../sync/catalog";
import { DocumentSender, type DocumentUpdateWire, type MoveRepair } from "./send";

/**
 * The account's sender, which also tells the editor screen whose edits wait because their page is too large. Some edits
 * can leave only after the sender has read their page whole, and the server does not answer a page over 4 MiB whole
 * (`413 document_too_large`). The sender tries again as after any failed read, so the edits leave by themselves once the
 * page is smaller. Until then nothing else says why they do not (the README, "The screen").
 */
export class AccountSender extends DocumentSender {
  /** The pages whose last read as a whole the server refused for their size. */
  private readonly tooLarge = new Set<string>();
  private readonly listeners = new Set<(pageId: string) => void>();

  constructor(
    private readonly store: Replica,
    options: ConstructorParameters<typeof DocumentSender>[1],
  ) {
    super(store, options);
  }

  override attach(...[context, timers]: Parameters<DocumentSender["attach"]>) {
    // In place: the sender reads the caller's own object at every pass, and a copy would miss what changes in it.
    context.wire = this.watched(context.wire);
    return super.attach(context, timers);
  }

  override setMoveRepair(pageId: string, repair: MoveRepair | undefined, unstored?: () => boolean) {
    super.setMoveRepair(pageId, repair && this.asking(repair), unstored);
  }

  /**
   * After a strict refusal the open editor reads the server's state for the round (`full`). While it has no text, was
   * found too large itself or holds a change that has no place, it asks for nothing, and the third refusal would send
   * typing plain into a paragraph someone deleted, which loses it. So the sender asks then, as with the page closed, and
   * the rows of a page the server does not answer whole wait. Once it does, they wait on for the editor to take the
   * answer (its text arrives, the change gets its place) or to close, which plans the round without it.
   */
  private asking(repair: MoveRepair): MoveRepair {
    let waits = false;
    return async (pageId, read, options) => {
      let asked = false;
      const reply = await repair(
        pageId,
        (...request) => {
          asked = true;
          return read(...request);
        },
        options,
      );
      if (asked || !options?.full) return reply;
      const catalog = await this.store.readSnapshot(readCatalogState);
      if (!catalog) return;
      waits ||= this.tooLarge.has(pageId);
      // `watched` notes a refusal for the page's size. After any other failure the round goes on as it did.
      await read(catalog.watermark.incarnation).catch(() => undefined);
      waits ||= this.tooLarge.has(pageId);
      // Any transient error: the round stays due, and the sender tries again as after any failed read.
      if (waits) throw new ConnectionError("api_error");
      return;
    };
  }

  /** Whether the page's edits, if it has any, wait until the server can answer the page whole. */
  waitsForSmallerPage(pageId: string) {
    return this.tooLarge.has(pageId);
  }

  /** Calls `listener` when a read changes `waitsForSmallerPage` for a page. Returns an unsubscribe function. */
  subscribeWaiting(listener: (pageId: string) => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** The page holds nothing unsent any more, however it went: what is typed next is not said to wait before it does. */
  forget(pageId: string) {
    this.tooLarge.delete(pageId);
  }

  private watched(wire: DocumentUpdateWire): DocumentUpdateWire {
    return {
      send: (...request) => wire.send(...request),
      snapshot:
        wire.snapshot &&
        (async (...request) => {
          // The read before a send for moves passes a third argument, a state vector or `undefined`. The edits leave
          // without it too, but for a page whose repair is not stored (`setMoveRepair`), so it says nothing about them.
          const whole = request.length === 2;
          try {
            const reply = await wire.snapshot!(...request);
            if (whole) this.note(request[0], false);
            return reply;
          } catch (error) {
            if (whole && error instanceof ConnectionError && error.details.serverCode === "document_too_large") this.note(request[0], true);
            throw error;
          }
        }),
    };
  }

  private note(pageId: string, refused: boolean) {
    if (this.tooLarge.has(pageId) === refused) return;
    if (refused) this.tooLarge.add(pageId);
    else this.tooLarge.delete(pageId);
    for (const listener of [...this.listeners]) listener(pageId);
  }
}
