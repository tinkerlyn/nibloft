import type { SyncEngine } from "../sync";
import type { MobileCatalogTrashedPage } from "../reuse/contracts";
import { assertTrashDocumentSaved, UnsentTrashDocument } from "./trashGuard";
import { moveFavorite } from "./model";

export type LifecycleResult = "queued" | "unchanged" | "needsRevision" | "refreshTrash" | "unsentDocument";

type Engine = Pick<SyncEngine, "enqueue" | "readPendingPageCommands" | "lifecycleRevision" | "readPageTree">;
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

  trash(id: string, online: boolean) {
    return this.lifecycle(id, null, online);
  }

  restore(page: MobileCatalogTrashedPage, online: boolean) {
    return this.lifecycle(page.id, Date.parse(page.deletedAt), online);
  }

  private lifecycle(id: string, expected: number | null, online: boolean) {
    return this.serial(async (): Promise<LifecycleResult> => {
      const type = expected === null ? "page.trash" : "page.restore";
      const pending = await this.engine.readPendingPageCommands();
      if (pending.some((entry) => entry.type === type && entry.target === id)) return "unchanged";
      const create = expected === null && pending.findLast((entry) => entry.type === "page.create" && entry.target === id);
      const observation = create ? undefined : await this.engine.lifecycleRevision(id, expected, online);
      const revision = create ? { commandId: create.id } : observation?.target.fields.lifecycle?.revision;
      if (!revision) return online ? "refreshTrash" : "needsRevision";
      try {
        await this.engine.enqueue(
          { type, payload: { id }, base: { lifecycle: revision }, dependsOn: create ? [create.id] : [] },
          {},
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
