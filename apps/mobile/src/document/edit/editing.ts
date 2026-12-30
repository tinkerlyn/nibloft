import type * as Y from "yjs";
import { t as translate } from "../../reuse/i18n";
import type { DocumentDrafts } from "../drafts";
import type { Delivery } from "../input/protocol";
import { copyRules } from "./copying";
import { cardName, documentDescriber, readCard, type DescribeOptions } from "./describe";
import { LiveRooms, type LiveOptions, type LivePane } from "../live/rooms";
import { displayRefs, locate, type Place } from "../places";
import type { MentionAccount } from "./MentionList";
import type { AskedPage } from "./remote";
import { DocumentSessions, type DocumentPane, type SessionOptions } from "./session";

/** What the editor screen's labels follow: the account's language, date order, catalog titles and plugins. */
export type EditorLabels = Pick<DescribeOptions, "t" | "locale" | "dateOrder" | "pageTitle" | "pageItem" | "pluginName">;

/**
 * The editing sessions of one account slot, for the editor screen: a pane per page on screen, the card sheet's reading
 * of the editing document, and the labels its describer uses. The slot destroys it when the account closes.
 */
export class DocumentEditing {
  readonly sessions: DocumentSessions;
  readonly drafts: DocumentDrafts;
  /** The live rooms of the pages on screen, in the editor or the read view, where the account has them. */
  readonly live?: LiveRooms;
  /** What the "@" list needs of the account; undefined where nobody can be mentioned. */
  readonly mentions?: MentionAccount;
  /** The editing document of each open session, for `card`; a session that leaves `open` is forgotten (`open`). */
  private readonly documents = new Map<string, () => Y.Doc>();
  private labels: EditorLabels = {};
  private labelVersion = 0;
  private readonly stopRestore: () => void;
  private readonly destroyedListeners = new Set<() => void>();
  private destroyed = false;

  constructor(
    options: Omit<SessionOptions, "controller" | "drafts"> & { drafts: DocumentDrafts; people?: MentionAccount["people"]; items?: MentionAccount["items"] },
    /** The account's issuer, for the read view's reading of a card (links and images). */
    private readonly issuer?: string,
    live?: LiveOptions,
  ) {
    this.drafts = options.drafts;
    const { people, items, tracking, newId } = options;
    if (people && tracking) this.mentions = { userId: tracking.user.id, newId, people, items };
    const labels = () => this.labels;
    const describe: DescribeOptions = {
      t: (key) => (labels().t ?? translate)(key),
      get locale() {
        return labels().locale;
      },
      get dateOrder() {
        return labels().dateOrder;
      },
      pageTitle: (pageId) => labels().pageTitle?.(pageId),
      pageItem: (pageId) => labels().pageItem?.(pageId),
      pluginName: (name) => labels().pluginName?.(name),
      version: () => this.labelVersion,
    };
    this.sessions = new DocumentSessions({
      ...options,
      controller: (doc, pageId) => {
        this.documents.set(pageId, doc);
        const describer = documentDescriber(doc, describe);
        return { describe: describer, copying: copyRules(describer, { issuer, pageTitle: describe.pageTitle }) };
      },
    });
    if (live) this.live = new LiveRooms(options.replica, live);
    // A replica restored from a device backup keeps its sessions read-only (`restored`) and they do not reopen by
    // themselves when sync acknowledges the restore: reopen them then.
    const { replica } = options;
    this.stopRestore = replica.subscribe(({ changes }) => {
      if (replica.restoredFromBackup || !changes.some(({ table }) => table === "replica_metadata")) return;
      for (const pageId of [...this.documents.keys()]) {
        const session = this.sessions.session(pageId);
        if (session?.state.status === "open" && session.state.readOnly === "restored") session.retry();
      }
    });
  }

  /**
   * A pane for a page on screen; closing the last pane closes the session. An ended session lasts as long as its pane
   * is on screen, and a destroyed `Y.Doc` still holds its text: once the session is no longer open its document is
   * forgotten here. When the session opens again, the document it builds registers itself (`controller`, above).
   */
  open(pageId: string, send: (delivery: Delivery) => void): DocumentPane {
    const pane = this.sessions.open(pageId, send);
    const stop = pane.session.subscribe(({ status }) => {
      if (status !== "open") this.documents.delete(pageId);
    });
    return {
      session: pane.session,
      receive: (event) => pane.receive(event),
      snapshot: () => pane.snapshot(),
      reveal: (refs) => pane.reveal(refs),
      close: () => {
        pane.close();
        stop();
      },
    };
  }

  /**
   * The live room of a page this pane edits: it asks the session for its reads, and shows the person's caret to others
   * while the session takes edits. Close it before the pane.
   */
  joinEditor(pageId: string, { session }: DocumentPane): LivePane | undefined {
    const pane = this.live?.open(pageId, {
      shows: () => session.state.status === "open",
      edits: () => session.state.status === "open" && session.state.readOnly === null,
      doc: () => this.documents.get(pageId)?.(),
      read: (lacks) => session.readSoon(lacks),
    });
    const stop = pane && session.subscribe(() => pane.update());
    return pane && closing(pane, () => stop?.());
  }

  /**
   * The live room of a page in the read view, once its text shows: the download queue reads it again, in turn with the
   * reads of the sessions and in their share of the account's requests. Nothing but the person's name goes to others.
   */
  joinReader(pageId: string, readAgain: () => Promise<unknown>): LivePane | undefined {
    const { poller, requests } = this.sessions;
    const page: AskedPage = {
      pageId,
      changed: async () => {
        await poller.acquire();
        requests.count();
        await readAgain();
      },
    };
    const pane = this.live?.open(pageId, { shows: () => true, read: () => poller.ask(page) });
    return pane && closing(pane, () => poller.forget(page));
  }

  /**
   * The read view's block for a card of an open page, located by its ref in the editing document, and its name. Nothing
   * is read from a destroyed document: a session that builds its document again destroys the old one first.
   */
  card(pageId: string, ref: string) {
    const doc = this.documents.get(pageId)?.();
    const block = doc && !doc.isDestroyed ? readCard(doc, ref, this.issuer) : undefined;
    if (!block) return;
    const t = this.labels.t ?? translate;
    return { block, ...cardName(block, (key) => t(key), this.labels.pluginName) };
  }

  /**
   * The refs a place in an open page can show under, the best first, for the view's `show`; undefined when the page
   * does not hold the place, or has no document open.
   */
  place(pageId: string, place: Place): string[] | undefined {
    const doc = this.documents.get(pageId)?.();
    const element = doc && !doc.isDestroyed ? locate(doc, place, this.labels.pageTitle) : undefined;
    return element && displayRefs(element);
  }

  /** New labels: open pages show their mentions, dates and links with them at once. */
  setLabels(labels: EditorLabels) {
    const current = this.labels;
    if (
      current.t === labels.t &&
      current.locale === labels.locale &&
      current.dateOrder === labels.dateOrder &&
      current.pageTitle === labels.pageTitle &&
      current.pageItem === labels.pageItem &&
      current.pluginName === labels.pluginName
    )
      return;
    this.labels = labels;
    this.labelVersion++;
    for (const pageId of this.documents.keys()) this.sessions.session(pageId)?.refreshLabels();
  }

  /**
   * Calls `listener` once the account's slot destroys these sessions (recovery, sign-out, another download queue), so a
   * screen still showing a page asks for the account's editing again instead of keeping a closed session. Calls it at
   * once when they are already destroyed.
   */
  onDestroyed(listener: () => void): () => void {
    if (this.destroyed) {
      listener();
      return () => undefined;
    }
    this.destroyedListeners.add(listener);
    return () => void this.destroyedListeners.delete(listener);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.stopRestore();
    this.live?.destroy();
    this.sessions.destroy();
    this.documents.clear();
    for (const listener of [...this.destroyedListeners]) listener();
    this.destroyedListeners.clear();
  }
}

/** The pane, with something more to end when it closes. */
function closing(pane: LivePane, stop: () => void): LivePane {
  const close = pane.close.bind(pane);
  pane.close = () => {
    stop();
    close();
  };
  return pane;
}
