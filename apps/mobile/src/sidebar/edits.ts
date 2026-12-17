import { seedDocument } from "../document/drafts";
import { seedSurface } from "../ink/sync/create";
import { canCreatePage } from "./creationAccess";
import { canEditPageTitle } from "../reuse/sidebar";
import type { CommandDraft, RevisionObservation, SyncEngine } from "../sync";
import { equalValue } from "../sync/editValues";
import type { PageFrame } from "../sync/types";
import type { Placement } from "./model";

type EditEngine = Pick<SyncEngine, "enqueue" | "revisions" | "readPendingPageCommands" | "readSidebarRevision" | "rememberSidebarRevision">;
type Field = "title" | "location";
type Pending = Awaited<ReturnType<EditEngine["readPendingPageCommands"]>>;

function observes(page: PageFrame, observation: RevisionObservation, field: Field) {
  const expected = field === "title" ? page.title : { workspaceId: page.workspaceId, parentId: page.parentId, position: page.position };
  return equalValue(observation.target.fields[field]?.value, expected);
}

/** Signed observations are tied to the account session and catalog generation by enqueue. */
export class SidebarEdits {
  private reading = new Map<string, Promise<RevisionObservation>>();
  private failures = new Map<string, number>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly engine: EditEngine) {}

  private async observe(id: string, field?: "location") {
    const key = field ? id + ":" + field : id;
    const existing = this.reading.get(key);
    if (existing) return existing;
    const promise = this.engine
      .revisions(id, field)
      .then(async (value) => {
        await this.engine.rememberSidebarRevision(value);
        this.failures.delete(id);
        return value;
      })
      .catch((error: unknown) => {
        this.failures.set(id, Date.now() + 30_000);
        throw error;
      })
      .finally(() => this.reading.delete(key));
    this.reading.set(key, promise);
    return promise;
  }

  forgetMissing(pages: ReadonlyMap<string, PageFrame>) {
    for (const id of this.failures.keys()) if (!pages.has(id)) this.failures.delete(id);
  }

  async prime(target: string | PageFrame) {
    const id = typeof target === "string" ? target : target.id;
    if ((this.failures.get(id) ?? 0) > Date.now()) return;
    const cached = await this.engine.readSidebarRevision(id);
    if (typeof target === "string") {
      if (!cached) await this.observe(id);
      return;
    }
    const canMove = target.role === "full" && target.kind !== "row";
    const canRename = canEditPageTitle(target);
    if ((canRename && (!cached || !observes(target, cached, "title"))) || (canMove && (!cached || !observes(target, cached, "location")))) {
      await this.observe(id, canRename ? undefined : "location");
    }
  }

  private serial<T>(edit: () => Promise<T>): Promise<T> {
    const result = this.queue.then(edit);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async base(page: PageFrame, field: Field, pending: Pending, online: boolean) {
    const edit = field === "title" ? "page.rename" : "page.move";
    const prior = pending.findLast(({ type, target }) => target === page.id && (type === edit || type === "page.create"));
    if (prior) return { base: { [field]: { commandId: prior.id } }, dependsOn: [prior.id] };
    const cached = await this.engine.readSidebarRevision(page.id);
    // Keep the saved base offline. Online, refresh if the displayed field has advanced.
    const observation =
      online && (!cached || !observes(page, cached, field))
        ? await this.observe(page.id, field === "location" && page.locked ? "location" : undefined)
        : cached;
    const revision = observation?.target.fields[field]?.revision;
    if (!observation || !revision) return null;
    return { base: { [field]: revision }, dependsOn: [], observation };
  }

  rename(page: PageFrame, title: string, online: boolean) {
    return this.serial(async () => {
      if (page.title === title) return "unchanged";
      const pending = await this.engine.readPendingPageCommands();
      const base = await this.base(page, "title", pending, online);
      if (!base) return "needsRevision";
      await this.engine.enqueue({ type: "page.rename", payload: { id: page.id, title }, base: base.base, dependsOn: base.dependsOn }, {}, base.observation);
      return "queued";
    });
  }

  move(page: PageFrame, placement: Placement, online: boolean) {
    return this.serial(async () => {
      const pending = await this.engine.readPendingPageCommands();
      const base = await this.base(page, "location", pending, online);
      if (!base) return "needsRevision";
      const destination = pending.findLast(({ type, target }) => type === "page.create" && target === placement.parentId);
      const dependsOn = destination ? [...new Set([...base.dependsOn, destination.id])] : base.dependsOn;
      await this.engine.enqueue({ type: "page.move", payload: { id: page.id, ...placement }, base: base.base, dependsOn }, {}, base.observation);
      return "queued";
    });
  }

  create(payload: Extract<CommandDraft, { type: "page.create" }>["payload"]) {
    return this.serial(async () => {
      const pending = await this.engine.readPendingPageCommands();
      const parent = pending.findLast(({ target, type }) => target === payload.parentId && type === "page.create");
      return this.engine.enqueue(
        { type: "page.create", payload, base: {}, dependsOn: parent ? [parent.id] : [] }, {}, undefined,
        function* (tx, command) {
          if (!payload.pageType || payload.pageType === "document") yield* seedDocument(tx, payload.id, command);
          if (payload.pageType === "whiteboard" || (payload.pageType === "notebook" && payload.initialSheetId === payload.id)) {
            yield* seedSurface(tx, payload.id, payload.pageType);
          }
        },
        function* (tx) {
          if (!(yield* canCreatePage(tx, payload))) throw new Error("The page destination is no longer writable.");
        },
      );
    });
  }
}
