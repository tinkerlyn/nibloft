import type { MobileLibraryLinksPage } from "../reuse/discovery";
import { ConnectionError } from "../connection/errors";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../storage";
import type { CommandContext } from "../sync/types";

type Cursor = MobileLibraryLinksPage["cursor"];
type Phase = "initial" | "ready" | "scope" | "revalidating" | "limit" | "failed";
const maxRouteFailures = 4;
type State = {
  session: string;
  generation: string;
  cursor: string | null;
  phase: Phase;
  attempts: number;
  reset_attempts: number;
  retry_at: number;
  scope_epoch: number;
};
export type LinkTransport = {
  supported(): boolean;
  page(cursor: Cursor | undefined, session: string, signal: AbortSignal): Promise<MobileLibraryLinksPage>;
};

const links = { table: "library_links" };
const sync = { table: "library_link_sync" };
const stateQuery = "SELECT * FROM library_link_sync WHERE singleton = 1";

export function* clearLibraryLinks(tx: WriteTransaction): Task<void> {
  yield* tx.run(links, "DELETE FROM library_links");
  yield* tx.run({ ...sync, key: "hide" }, "DELETE FROM library_link_sync");
}

export function* removeLibraryPage(tx: WriteTransaction, id: string): Task<void> {
  yield* tx.run(links, "DELETE FROM library_links WHERE source = ? OR target = ?", [id, id]);
  yield* tx.run(
    links,
    `DELETE FROM library_links WHERE source IN (
       SELECT r.subject FROM database_frames r WHERE r.source = ? AND r.kind = 'row'
       AND NOT EXISTS (SELECT 1 FROM sync_frames f WHERE f.key = 'page:' || r.subject)
     ) OR target IN (
       SELECT r.subject FROM database_frames r WHERE r.source = ? AND r.kind = 'row'
       AND NOT EXISTS (SELECT 1 FROM sync_frames f WHERE f.key = 'page:' || r.subject)
     )`,
    [id, id],
  );
  yield* tx.run(sync, "UPDATE library_link_sync SET scope_epoch = scope_epoch + 1");
}

/** Preserve the cursor so the server can reconcile uncatalogued endpoints. */
export function* fenceLibraryScope(tx: WriteTransaction): Task<void> {
  yield* tx.run(
    { ...sync, key: "hide" },
    `UPDATE library_link_sync SET scope_epoch = scope_epoch + 1,
       phase = CASE WHEN phase = 'ready' THEN 'scope' ELSE phase END`,
  );
}

function* current(tx: ReadTransaction, context: CommandContext): Task<boolean> {
  const [row] = yield* tx.all(
    `SELECT 1 FROM sync_catalog WHERE session = ? AND watermark ->> 'incarnation' = ? AND reset IS NULL
       AND NOT EXISTS (SELECT 1 FROM sync_recovery)`,
    [context.session, context.generation],
  );
  return !!row;
}

function* save(tx: WriteTransaction, state: State, hide = false): Task<void> {
  yield* tx.run({ ...sync, ...(hide && { key: "hide" }) }, "INSERT OR REPLACE INTO library_link_sync VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)", [
    state.session,
    state.generation,
    state.cursor,
    state.phase,
    state.attempts,
    state.reset_attempts,
    state.retry_at,
    state.scope_epoch,
  ]);
}

export function* libraryLinkPhase(tx: ReadTransaction): Task<Phase> {
  const [row] = yield* tx.all<{ phase: Phase }>(`SELECT l.phase FROM library_link_sync l JOIN sync_catalog c ON c.session = l.session
    AND c.watermark ->> 'incarnation' = l.generation WHERE l.singleton = 1`);
  return row?.phase ?? "initial";
}

function* applyPage(tx: WriteTransaction, state: State, page: MobileLibraryLinksPage): Task<void> {
  const removed: string[] = [];
  const upserts: unknown[][] = [];
  const byId = new Map(page.changes.map((change) => [change.op === "remove" ? change.id : change.link.id, change]));
  for (const change of byId.values()) {
    if (change.op === "remove") removed.push(change.id);
    else {
      const { id, source, target, graph, backlink } = change.link;
      upserts.push([id, source, target, graph, Number(backlink)]);
    }
  }
  if (removed.length) yield* tx.run(links, "DELETE FROM library_links WHERE id IN (SELECT value FROM json_each(?))", [JSON.stringify(removed)]);
  if (upserts.length)
    yield* tx.run(
      links,
      `INSERT OR REPLACE INTO library_links
       SELECT j.value ->> 0, j.value ->> 1, j.value ->> 2, j.value ->> 3, j.value ->> 4
       FROM json_each(?) j`,
      [JSON.stringify(upserts)],
    );
  const phase = !page.more ? "ready" : page.revalidating || state.phase === "revalidating" ? "revalidating" : state.phase;
  // A reset streak only ends when a whole pull succeeds.
  yield* save(
    tx,
    { ...state, cursor: JSON.stringify(page.cursor), phase, attempts: 0, reset_attempts: page.more ? state.reset_attempts : 0, retry_at: 0 },
    phase === "revalidating",
  );
}

export class LibraryLinkSync {
  private timer?: ReturnType<typeof setTimeout>;
  private controller?: AbortController;
  private context?: CommandContext;

  constructor(
    private readonly replica: Replica,
    private readonly transport: LinkTransport,
    private readonly active: () => boolean,
    private readonly now = Date.now,
  ) {}

  start(context: CommandContext) {
    if (this.context?.session === context.session && this.context.generation === context.generation && (this.timer || this.controller)) return;
    this.stop();
    this.context = context;
    this.schedule(0);
  }

  retry = () => {
    const context = this.context;
    if (!context || !this.active()) return;
    this.stop();
    this.context = context;
    this.schedule(0, true);
  };

  stop() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.controller?.abort();
    this.controller = undefined;
    this.context = undefined;
  }

  private schedule(wait: number, retry = false) {
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        const context = this.context;
        if (!context || !this.active()) return;
        const controller = new AbortController();
        this.controller = controller;
        void this.step(context, controller.signal, retry)
          .then(
            (delay) => {
              if (!controller.signal.aborted && delay !== undefined && this.active()) this.schedule(delay);
            },
            () => {
              if (!controller.signal.aborted && this.active()) this.schedule(10_000);
            },
          )
          .finally(() => {
            if (this.controller === controller) this.controller = undefined;
          });
      },
      Math.min(wait, 2_147_483_647),
    );
  }

  private async step(context: CommandContext, signal: AbortSignal, retry: boolean): Promise<number | undefined> {
    const supported = this.transport.supported();
    if (!supported) {
      await this.replica.write(function* (tx) {
        if (!signal.aborted && (yield* current(tx, context))) yield* clearLibraryLinks(tx);
      });
      return;
    }
    const state = await this.replica.write(function* (tx): Task<State | undefined> {
      if (signal.aborted || !(yield* current(tx, context))) return;
      const [old] = yield* tx.all<State>(stateQuery);
      if (old?.session === context.session && old.generation === context.generation) {
        if (!retry || old.phase !== "failed") return old;
        const next = { ...old, phase: "initial", attempts: 0, retry_at: 0 } as const;
        yield* save(tx, next, true);
        return next;
      }
      if (old) yield* clearLibraryLinks(tx);
      const next = { ...context, cursor: null, phase: "initial", attempts: 0, reset_attempts: 0, retry_at: 0, scope_epoch: 0 } as const;
      yield* save(tx, next, true);
      return next;
    });
    if (!state || signal.aborted || state.phase === "limit" || state.phase === "failed") return;
    if (state.retry_at > this.now()) return state.retry_at - this.now();
    const cursor = state.cursor ? (JSON.parse(state.cursor) as Cursor) : undefined;
    const commit = async (write: (tx: WriteTransaction) => Task<void>) =>
      this.replica.write(function* (tx) {
        if (signal.aborted || !(yield* current(tx, context))) return false;
        const [live] = yield* tx.all<State>(stateQuery);
        if (!live || live.cursor !== state.cursor || live.phase !== state.phase || live.scope_epoch !== state.scope_epoch) return false;
        yield* write(tx);
        return true;
      });

    try {
      const page = await this.transport.page(cursor, context.session, signal);
      if (page.cursor.generation !== context.generation || (page.more && (!page.changes.length || page.cursor.position === cursor?.position)))
        throw new ConnectionError("malformed");
      if (!(await commit((tx) => applyPage(tx, state, page)))) return 100;
      // Each request, decode and SQL transaction gets its own turn of the event loop.
      return page.more ? 0 : page.indexing ? 1_000 : undefined;
    } catch (error) {
      if (signal.aborted) return;
      if (
        error instanceof ConnectionError &&
        (["cancelled", "signed_out", "session_revoked", "session_expired", "identity_mismatch"].includes(error.code) ||
          error.details.status === 401 ||
          error.details.status === 403)
      )
        return;
      const details = error instanceof ConnectionError ? error.details : {};
      const reset =
        (details.status === 409 && details.serverCode === "library_links_reset") ||
        (!!cursor && details.status === 400 && details.serverCode === "invalid_input");
      const limit = reset && details.reason === "projection_limit";
      const attempts = reset ? 0 : state.attempts + 1;
      const failed = (details.status === 404 || (details.status ?? 0) >= 500) && attempts >= maxRouteFailures;
      const requested = details.retryAfterMs ?? 0;
      const streak = reset ? state.reset_attempts : state.attempts;
      const wait = Math.max(requested, Math.min(120_000, Math.max(1_000, requested) * 2 ** Math.min(7, streak)));
      const retryAt = this.now() + wait;
      if (
        !(await commit(function* (tx) {
          if (reset) yield* tx.run(links, "DELETE FROM library_links");
          yield* save(
            tx,
            {
              ...state,
              attempts,
              retry_at: retryAt,
              ...(reset && { cursor: null, reset_attempts: state.reset_attempts + 1, phase: limit ? "limit" : "initial" }),
              ...(failed && { phase: "failed" }),
            },
            reset || failed,
          );
        }))
      )
        return;
      return limit || failed ? undefined : wait;
    }
  }
}
