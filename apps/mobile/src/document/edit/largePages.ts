import { ConnectionError } from "../../connection/errors";
import { DocumentSender, type DocumentUpdateWire } from "./send";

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

  override attach(...[context, timers]: Parameters<DocumentSender["attach"]>) {
    // In place: the sender reads the caller's own object at every pass, and a copy would miss what changes in it.
    context.wire = this.watched(context.wire);
    return super.attach(context, timers);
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
          // without it too, so it says nothing about them.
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
