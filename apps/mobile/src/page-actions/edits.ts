import type { SyncEngine } from "../sync";
import { coverPickInput, type CoverSource } from "../reuse/covers";
import type { CoverImage } from "../connection/assets";
import { ConnectionError } from "../connection/errors";
import { canEditPageTitle } from "../reuse/sidebar";
import type { CommandDraft, PageFrame } from "../sync/types";
import { withServerLimit, type CoverDraft, type StagedCover } from "./covers";
import type { MobileCatalogTrashedPage } from "../reuse/contracts";
import { assertTrashDocumentSaved, UnsentTrashDocument } from "./trashGuard";
import { moveFavorite } from "./model";

export type LifecycleResult = "queued" | "unchanged" | "needsRevision" | "refreshTrash" | "unsentDocument" | "needsAppearance";

type Engine = Pick<
  SyncEngine,
  | "enqueue"
  | "readPendingPageCommands"
  | "lifecycleRevision"
  | "readPageTree"
  | "readSidebarRevision"
  | "revisions"
  | "enqueueCover"
  | "stageCoverImage"
  | "discardCoverStage"
  | "cancelPermanentDelete"
>;
const instances = new WeakMap<Engine, PageActions>();

export class PageActions {
  static for(engine: Engine) {
    let actions = instances.get(engine);
    if (!actions) {
      actions = new PageActions(engine);
      instances.set(engine, actions);
    }
    return actions;
  }

  private editing: Promise<unknown> = Promise.resolve();

  private constructor(private readonly engine: Engine) {}

  private serial<T>(edit: () => Promise<T>) {
    const result = this.editing.then(edit);
    this.editing = result.catch(() => undefined);
    return result;
  }

  favorite(id: string, add: boolean) {
    return this.serial(async () => {
      const tree = await this.engine.readPageTree();
      if (tree.favorites.some((page) => page.id === id) === add) return;
      const pending = await this.engine.readPendingPageCommands();
      const last = pending.findLast((entry) => entry.target === id && (entry.type === "favorite.add" || entry.type === "favorite.remove"));
      const source = pending.findLast((entry) => entry.type === "page.create" && entry.target === id);
      return this.engine.enqueue({
        type: add ? "favorite.add" : "favorite.remove",
        payload: { id },
        base: {},
        dependsOn: [last, source].flatMap((entry) => (entry ? [entry.id] : [])),
      });
    });
  }

  reorder(id: string, offset: -1 | 1) {
    return this.serial(async () => {
      const tree = await this.engine.readPageTree();
      const pageIds = moveFavorite(
        tree.favorites.map((page) => page.id),
        id,
        offset,
      );
      if (!pageIds) return;
      const pending = await this.engine.readPendingPageCommands();
      const listed = new Set(pageIds);
      const latest = new Map<string, string>();
      for (const entry of pending) {
        if (listed.has(entry.target) && (entry.type === "favorite.add" || entry.type === "favorite.remove")) latest.set(entry.target, entry.id);
      }
      return this.engine.enqueue({ type: "favorites.reorder", payload: { pageIds }, base: {}, dependsOn: [...latest.values()] });
    });
  }

  duplicate(id: string, copyId: string) {
    return this.serial(async () => {
      const pending = await this.engine.readPendingPageCommands();
      const source = pending.findLast((entry) => entry.type === "page.create" && entry.target === id);
      return this.engine.enqueue({ type: "page.duplicate", payload: { id, copyId }, base: {}, dependsOn: source ? [source.id] : [] });
    });
  }

  duplicateRow(id: string, databaseId: string, copyId: string, title?: string) {
    return this.serial(() =>
      this.engine.enqueue({ type: "row.duplicate", payload: { id, databaseId, copyId }, base: {}, dependsOn: [] }, { rowCopyTitle: title ?? "" }),
    );
  }

  setIcon(page: PageFrame, icon: string | null, online: boolean) {
    return this.appearance(page, { type: "page.setIcon", payload: { id: page.id, icon } }, online);
  }

  setCover(page: PageFrame, cover: string | null, online: boolean) {
    return this.appearance(page, { type: "page.setCover", payload: { id: page.id, cover, coverPosition: 50, coverCredit: null } }, online);
  }

  /** `serverMaxBytes` is the server's cover upload limit from discovery, also known offline; an older server has none. */
  async pickCover(page: PageFrame, online: boolean, pick: (path: string, limit: number) => Promise<CoverImage | null>, serverMaxBytes?: number) {
    if (!canEditPageTitle(page)) return "unchanged";
    const file = await this.engine.stageCoverImage(page.id, withServerLimit(pick, serverMaxBytes));
    if (!file) return;
    return this.uploadCover(page, file, online);
  }

  async uploadCover(page: PageFrame, file: StagedCover, online: boolean) {
    const { stageId, ...image } = file;
    let queued = false;
    try {
      const result = await this.appearance(
        page,
        { type: "page.setCover", payload: { id: page.id, cover: null, coverPosition: 50, coverCredit: null } },
        online,
        { kind: "file", ...image },
        file,
      );
      queued = result === "queued";
      return result;
    } finally {
      if (!queued) await this.engine.discardCoverStage(stageId);
    }
  }

  galleryCover(page: PageFrame, source: CoverSource, id: string, online: boolean, thumb?: string) {
    return this.appearance(page, { type: "page.setCover", payload: { id: page.id, cover: null, coverPosition: 50, coverCredit: null } }, online, {
      kind: "photo",
      ...coverPickInput.parse({ source, id }),
      ...(thumb && /^https:\/\/[^\s]+$/.test(thumb) && { thumb }),
    });
  }

  private appearance(
    page: PageFrame,
    draft:
      | Omit<Extract<CommandDraft, { type: "page.setIcon" }>, "base" | "dependsOn">
      | Omit<Extract<CommandDraft, { type: "page.setCover" }>, "base" | "dependsOn">,
    online: boolean,
    coverDraft?: CoverDraft,
    file?: StagedCover,
  ) {
    return this.serial(async (): Promise<LifecycleResult> => {
      if (!canEditPageTitle(page)) return "unchanged";
      const field = draft.type === "page.setIcon" ? "icon" : "cover";
      const pending = await this.engine.readPendingPageCommands();
      const last = pending.findLast((entry) => entry.target === page.id && entry.type === draft.type);
      let observation = last ? undefined : await this.engine.readSidebarRevision(page.id);
      if (!last && !observation?.target.fields[field] && online) {
        try {
          observation = await this.engine.revisions(page.id, field);
        } catch (error) {
          if (!(error instanceof ConnectionError) || !["offline", "timeout", "server_error", "throttled"].includes(error.code)) throw error;
        }
      }
      const revision = last ? { commandId: last.id } : observation?.target.fields[field]?.revision;
      if (!revision) return "needsAppearance";
      const base = { [field]: revision };
      const dependsOn = last ? [last.id] : [];
      if (draft.type === "page.setIcon") {
        await this.engine.enqueue({ ...draft, base, dependsOn }, { fields: { icon: draft.payload.icon } }, observation);
      } else {
        const fields = coverDraft ? undefined : { cover: { cover: draft.payload.cover ?? null, coverPosition: 50, coverCredit: null } };
        await this.engine.enqueueCover({ ...draft, base, dependsOn }, { coverDraft, fields }, observation, file);
      }
      return "queued";
    });
  }

  deletePermanently(page: MobileCatalogTrashedPage, online: boolean) {
    return this.lifecycle(page.id, Date.parse(page.deletedAt), online, page);
  }

  cancelPermanentDelete(id: string) {
    return this.serial(() => this.engine.cancelPermanentDelete(id));
  }

  trash(id: string, online: boolean) {
    return this.lifecycle(id, null, online);
  }

  restore(page: MobileCatalogTrashedPage, online: boolean) {
    return this.lifecycle(page.id, Date.parse(page.deletedAt), online);
  }

  private lifecycle(id: string, expected: number | null, online: boolean, permanentDelete?: MobileCatalogTrashedPage) {
    return this.serial(async (): Promise<LifecycleResult> => {
      const type = permanentDelete ? "page.deletePermanently" : expected === null ? "page.trash" : "page.restore";
      const pending = await this.engine.readPendingPageCommands();
      if (pending.some((entry) => entry.target === id && (entry.type === type || entry.type === "page.restore" || entry.type === "page.deletePermanently")))
        return "unchanged";
      const create = expected === null && pending.findLast((entry) => entry.type === "page.create" && entry.target === id);
      const observation = create ? undefined : await this.engine.lifecycleRevision(id, expected, online);
      const revision = create ? { commandId: create.id } : observation?.target.fields.lifecycle?.revision;
      if (!revision) return online ? "refreshTrash" : "needsRevision";
      try {
        await this.engine.enqueue(
          { type, payload: { id }, base: { lifecycle: revision }, dependsOn: create ? [create.id] : [] },
          { permanentDelete },
          observation,
          undefined,
          type === "page.trash" ? (tx) => assertTrashDocumentSaved(tx, id) : undefined,
        );
        return "queued";
      } catch (error) {
        if (error instanceof UnsentTrashDocument) return "unsentDocument";
        throw error;
      }
    });
  }
}
