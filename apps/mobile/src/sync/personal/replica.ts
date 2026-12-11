import type { ClaimTimerLog } from "../../plugins/timer/tracking/journal";
import { ConnectionError } from "../../connection/errors";
import { applyTimerFrame, changeTimerCapability, readTimer } from "../../plugins/timer/core/store";
import { MOBILE_PERSONAL_FRAME_MAX, type MobilePersonalFrame } from "../../reuse/personal";
import type { Replica } from "../../storage";
import { base64url, decodeBase64url, removedPositions } from "../catalog";
import { recoveryLocked } from "../outbox";
import type { CommandContext } from "../types";
import {
  assertPersonalContext,
  clearPersonalReceipts,
  downloadedPages,
  hasCommentHead,
  pruneCommentPages,
  readPersonalFrames,
  readPersonalState,
  removePersonalPage,
  replaceCommentPage,
  setRetained,
  writePersonalBatch,
  type CommentHead,
  type PersonalState,
} from "./store";
import type { PersonalThread, PersonalTransport } from "./wire";

const HEAD_LIMIT = 64;
const BACKFILL_HEADS = 2;
const BACKFILL_READS = 20;
const BACKFILL_INTERVAL = 15 * 60_000;
type PageRead = AsyncGenerator<void, { sequence: string; threads: PersonalThread[] }>;

const frameKey = (frame: Pick<MobilePersonalFrame, "kind" | "id">) => JSON.stringify([frame.kind, frame.id]);
const gone = (error: unknown) => error instanceof ConnectionError && (error.details.status === 404 || error.details.serverCode === "not_a_page");
const changedHead = (error: unknown) => error instanceof ConnectionError && error.details.serverCode === "personal_comments_changed";
const refreshGeneration = () => new ConnectionError("api_error", { serverCode: "personal_reset", reason: "generation_changed" });

async function commentRequest<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    if (error instanceof ConnectionError && error.details.serverCode === "commands_reset") throw refreshGeneration();
    throw error;
  }
}

function baseline(frames: MobilePersonalFrame[]) {
  const bytes = new Uint8Array(frames.length * 32);
  frames.forEach(({ fingerprint }, index) => bytes.set(decodeBase64url(fingerprint, 32), index * 32));
  return base64url(bytes);
}

export class PersonalReplica {
  private readonly watched = new Map<string, number>();
  private backfill?: {
    context: CommandContext;
    after: string;
    changed: string[];
    current?: AsyncGenerator<void, void>;
  };
  private nextBackfillAt = 0;
  private backfillRetryAt = 0;

  constructor(
    private readonly replica: Replica,
    private readonly transport: PersonalTransport,
    private readonly active: () => boolean,
    private readonly now = Date.now,
    private readonly claimTimerLog?: ClaimTimerLog,
  ) {}

  subscribe = (listener: () => void) =>
    this.replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => table.startsWith("personal_") || table === "sync_recovery")) listener();
    });

  readFrames<K extends MobilePersonalFrame["kind"]>(kind: K, pageId?: string) {
    return this.replica
      .readSnapshot(function* (tx) {
        if (yield* recoveryLocked(tx)) return [];
        return (yield* readPersonalFrames(tx, kind, pageId)) as Extract<MobilePersonalFrame, { kind: K }>[];
      })
      .then((frames) => (this.active() ? frames : []));
  }

  async readLimits() {
    const state = await this.replica.readSnapshot(function* (tx) {
      if (!(yield* recoveryLocked(tx))) return yield* readPersonalState(tx);
    });
    return this.active() ? (state?.limited ?? []) : [];
  }

  setPageRetained(id: string, retained: boolean) {
    return this.replica.write((tx) => setRetained(tx, id, retained));
  }

  watchPage(id: string) {
    this.watched.set(id, (this.watched.get(id) ?? 0) + 1);
    return () => {
      const remaining = this.watched.get(id)! - 1;
      if (remaining) this.watched.set(id, remaining);
      else this.watched.delete(id);
    };
  }

  async pull(context: CommandContext, skipStream = false) {
    const support = this.transport.support();
    let pageError: unknown;
    let priority: Set<string> | undefined;
    if (support.pages) {
      try {
        priority = await this.pullPriorityPages(context);
      } catch (error) {
        pageError = error;
      }
    }
    if (support.stream && !skipStream) await this.pullStream(context);
    if (pageError) throw pageError;
    if (priority) await this.pullBackfill(context, priority);
  }

  /** Refresh a single visible page after the engine has fenced earlier sends. */
  async refreshPage(id: string, context: CommandContext) {
    if (!this.transport.support().pages) return;
    const [uncertain] = await this.replica.read("SELECT 1 FROM sync_outbox WHERE state = 'sent' AND json_extract(effect, '$.personal.pageId') = ? LIMIT 1", [
      id,
    ]);
    if (uncertain) return;
    if (this.backfill?.changed[0] === id) this.backfill.current = undefined;
    const changed = await this.probe([id], context);
    for (const id of changed) await this.pullPage(id, context);
  }

  cancelBackfill() {
    this.backfill = undefined;
    this.nextBackfillAt = 0;
    this.backfillRetryAt = 0;
  }

  async pullStream(context: CommandContext) {
    const { state, frames } = await this.replica.readSnapshot(function* (tx) {
      return { state: yield* readPersonalState(tx), frames: yield* readPersonalFrames(tx) };
    });
    const savedSearches = !!this.transport.support().savedSearches;
    let cursor =
      state?.session === context.session && state.cursor.generation === context.generation && !!state.savedSearches === savedSearches
        ? state.cursor
        : undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        await this.applyBatch(context, cursor ? frames : [], cursor ? state : undefined);
        return;
      } catch (error) {
        if (!(error instanceof ConnectionError) || attempt === 3) throw error;
        const { serverCode, reason } = error.details;
        if (serverCode === "personal_reset" && (reason === "batch_unavailable" || reason === "access_changed")) continue;
        // A completed cursor may lose its pairing after a local restore.
        if (serverCode === "invalid_input" && cursor) {
          cursor = undefined;
          continue;
        }
        throw error;
      }
    }
  }

  private async applyBatch(context: CommandContext, previous: MobilePersonalFrame[], state: PersonalState | undefined) {
    const { session, generation } = context;
    const { timerSync: timer, tasks, savedSearches } = this.transport.support();
    const flags = {
      ...(timer && { includeTimer: true as const }),
      ...(savedSearches && { includeSavedSearches: true as const }),
    };
    let page = state
      ? await this.transport.changes({ cursor: state.cursor, baseline: baseline(previous), ...flags }, session)
      : await this.transport.snapshot(flags, session);
    let timerClock = page.timerClock;
    const removed: MobilePersonalFrame[] = [];
    const upserts = new Map<string, MobilePersonalFrame>();
    const seen = new Set<string>();
    const limited = page.limited;
    let tasksTruncated = page.tasksTruncated;
    for (;;) {
      if (!this.active()) throw new ConnectionError("cancelled");
      if (page.cursor.generation !== generation) throw refreshGeneration();
      if (seen.has(page.cursor.position) || JSON.stringify(limited) !== JSON.stringify(page.limited)) throw new ConnectionError("malformed");
      for (const change of page.changes) {
        if (change.op === "remove") {
          if (!state || upserts.size || removed.length) throw new ConnectionError("malformed");
          for (const index of removedPositions(change.mask, previous.length)) removed.push(previous[index]!);
          if (!removed.length) throw new ConnectionError("malformed");
        } else {
          const key = frameKey(change.frame);
          if (upserts.has(key)) throw new ConnectionError("malformed");
          decodeBase64url(change.frame.fingerprint, 32);
          upserts.set(key, change.frame);
          if (change.frame.kind === "timer") timerClock = page.timerClock;
        }
      }
      if (previous.length - removed.length + upserts.size > MOBILE_PERSONAL_FRAME_MAX) throw new ConnectionError("malformed");
      if (!page.more) break;
      if (!page.changes.length) throw new ConnectionError("malformed");
      seen.add(page.cursor.position);
      page = await (state ? this.transport.changes({ cursor: page.cursor }, session) : this.transport.snapshot({ cursor: page.cursor }, session));
      tasksTruncated = page.tasksTruncated ?? tasksTruncated;
    }
    const kept = new Set(previous.map(frameKey));
    for (const frame of removed) kept.delete(frameKey(frame));
    for (const key of upserts.keys()) {
      if (kept.has(key)) throw new ConnectionError("malformed");
      kept.add(key);
    }
    const active = this.active;
    const claim = this.transport.support().timerTracking ? this.claimTimerLog : undefined;
    const timerKey = frameKey({ kind: "timer", id: "timer" });
    const previousTimer = previous.find((frame) => frame.kind === "timer");
    const timerFrame = upserts.get(timerKey) ?? (kept.has(timerKey) ? previousTimer : undefined);
    if (timerFrame && !timerClock) throw new ConnectionError("malformed");
    const fetchedAt = tasks ? this.now() : undefined;
    await this.replica.write(function* (tx) {
      yield* assertPersonalContext(tx, context, active);
      yield* writePersonalBatch(tx, { session, cursor: page.cursor, limited, fetchedAt, tasksTruncated, savedSearches }, state, removed, [...upserts.values()]);
      if (timerFrame?.kind === "timer" && timerClock) yield* applyTimerFrame(tx, timerFrame, context, timerClock, claim);
      else if (timer || previousTimer || !state) {
        const current = yield* readTimer(tx);
        if (current.synced) yield* changeTimerCapability(tx, current, false, Boolean(timer));
      }
    });
    if ((timer || previousTimer) && !timerFrame) await this.transport.revalidateTimer?.();
  }

  async currentTarget(id: string, pageId: string, context: CommandContext) {
    const page = await this.currentPage(pageId, context);
    for (const thread of page?.threads ?? []) {
      if (thread.id === id) return thread.target ?? undefined;
      const comment = thread.comments.find((item) => item.id === id);
      if (comment) return comment.target ?? undefined;
    }
  }

  async currentTimerTarget(context: CommandContext) {
    if (!this.transport.support().timerSync) return;
    await this.pullStream(context);
    return this.replica.readSnapshot(function* (tx) {
      const state = yield* readPersonalState(tx);
      if (state?.session !== context.session || state.cursor.generation !== context.generation) return;
      const [frame] = yield* readPersonalFrames(tx, "timer");
      return frame?.kind === "timer" ? frame.target : undefined;
    });
  }

  async currentPage(pageId: string, context: CommandContext) {
    if (!this.transport.support().pages) return undefined;
    try {
      return await this.readPage(pageId, context);
    } catch (error) {
      if (gone(error)) return undefined;
      throw error;
    }
  }

  private async pullPriorityPages(context: CommandContext) {
    const edits = await this.replica.read<{ id: string }>(`SELECT DISTINCT json_extract(effect, '$.personal.pageId') AS id FROM sync_outbox
      WHERE state IN ('queued', 'sent', 'applied') AND json_extract(effect, '$.personal.pageId') IS NOT NULL
      AND json_extract(command, '$.type') LIKE 'comment.%'`);
    const priority = new Set([...this.watched.keys(), ...edits.map(({ id }) => id)]);
    const ids = [...priority];
    for (let i = 0; i < ids.length; i += HEAD_LIMIT) {
      const changed = await this.probe(ids.slice(i, i + HEAD_LIMIT), context);
      for (const id of changed) await this.pullPage(id, context);
    }
    return priority;
  }

  private async pullBackfill(context: CommandContext, priority: Set<string>) {
    if (this.backfill && (this.backfill.context.session !== context.session || this.backfill.context.generation !== context.generation)) this.cancelBackfill();
    if (this.now() < Math.max(this.nextBackfillAt, this.backfillRetryAt)) return;
    const sweep = (this.backfill ??= { context, after: "", changed: [] });
    let heads = 0;
    let reads = 0;
    try {
      while (reads < BACKFILL_READS) {
        const [id] = sweep.changed;
        if (id) {
          // A foreground probe supersedes any partial background read of this page.
          if (!priority.has(id)) {
            sweep.current ??= this.pageRead(id, context);
            reads++;
            if (!(await sweep.current.next()).done) continue;
          }
          sweep.current = undefined;
          sweep.changed.shift();
          continue;
        }
        if (heads === BACKFILL_HEADS) return;
        const ids = await this.replica.readSnapshot((tx) => downloadedPages(tx, sweep.after, HEAD_LIMIT));
        if (!ids.length) {
          const active = this.active;
          const watched = [...this.watched.keys()];
          await this.replica.write(function* (tx) {
            yield* assertPersonalContext(tx, context, active);
            yield* pruneCommentPages(tx, watched);
          });
          sweep.after = "";
          this.nextBackfillAt = this.now() + BACKFILL_INTERVAL;
          return;
        }
        const candidates = ids.filter((id) => !priority.has(id));
        if (candidates.length) {
          heads++;
          sweep.changed = await this.probe(candidates, context);
        }
        sweep.after = ids[ids.length - 1]!;
      }
    } catch (error) {
      // An interrupted page starts again from its head. Other pages can still
      // make progress and catalog and command work keep their regular cadence.
      sweep.current = undefined;
      if (!(error instanceof ConnectionError) || error.details.status !== 429) throw error;
      this.backfillRetryAt = this.now() + (error.details.retryAfterMs ?? 60_000);
    }
  }

  private async probe(ids: string[], context: CommandContext) {
    const { session, generation } = context;
    const rows = await this.replica.read<CommentHead>(`SELECT * FROM personal_comment_pages WHERE page_id IN (${ids.map(() => "?").join(",")})`, ids);
    const byId = new Map(rows.map((head) => [head.page_id, head]));
    const pages = ids.map((id) => {
      const head = byId.get(id);
      return { id, ...(head && hasCommentHead(head, context) && { sequence: head.sequence! }) };
    });
    const { incarnation, changed, unavailable } = await commentRequest(this.transport.heads({ incarnation: generation, pages }, session));
    const requested = new Set(ids);
    const updated = [...changed.map(({ id }) => id), ...unavailable];
    if (incarnation !== generation || updated.some((id) => !requested.delete(id)) || pages.some(({ id, sequence }) => requested.has(id) && !sequence))
      throw new ConnectionError("malformed");
    const active = this.active;
    if (unavailable.length || requested.size) {
      await this.replica.write(function* (tx) {
        yield* assertPersonalContext(tx, context, active);
        for (const id of unavailable) yield* removePersonalPage(tx, id);
        // A successful post-replay probe is authoritative even when the head is unchanged.
        for (const id of requested) yield* clearPersonalReceipts(tx, id);
      });
    }
    return changed.map(({ id }) => id);
  }

  private async pullPage(id: string, context: CommandContext) {
    for await (const _ of this.pageRead(id, context)) {
      // Foreground work drains all fragments. Background work can yield after one request.
    }
  }

  private async *pageRead(id: string, context: CommandContext): AsyncGenerator<void, void> {
    const active = this.active;
    for (let attempt = 0; ; attempt++) {
      try {
        const reader = this.pageFragments(id, context);
        let next = await reader.next();
        while (!next.done) {
          yield;
          next = await reader.next();
        }
        const { sequence, threads } = next.value;
        await this.replica.write(function* (tx) {
          yield* assertPersonalContext(tx, context, active);
          yield* replaceCommentPage(tx, id, sequence, context, threads);
        });
        return;
      } catch (error) {
        if (changedHead(error) && attempt < 3) {
          yield;
          continue;
        }
        if (!gone(error)) throw error;
        await this.replica.write(function* (tx) {
          yield* assertPersonalContext(tx, context, active);
          yield* removePersonalPage(tx, id);
        });
        return;
      }
    }
  }

  private async readPage(id: string, context: CommandContext) {
    const reader = this.pageFragments(id, context);
    for (;;) {
      const next = await reader.next();
      if (next.done) return next.value;
    }
  }

  private async *pageFragments(id: string, { generation, session }: CommandContext): PageRead {
    const input = { id, incarnation: generation };
    let page = await commentRequest(this.transport.page(input, session));
    const sequence = page.sequence;
    const seen = new Set<string>();
    const threads = new Map<string, { first: PersonalThread; comments: Map<string, PersonalThread["comments"][number]> }>();
    for (;;) {
      if (!this.active()) throw new ConnectionError("cancelled");
      if (page.id !== id || page.incarnation !== generation || page.sequence !== sequence) throw new ConnectionError("malformed");
      for (const fragment of page.threads) {
        if (fragment.pageId !== id || (fragment.target && fragment.target.id !== fragment.id)) throw new ConnectionError("malformed");
        let entry = threads.get(fragment.id);
        if (!entry) {
          entry = { first: fragment, comments: new Map() };
          threads.set(fragment.id, entry);
        }
        for (const comment of fragment.comments) {
          if (comment.target && comment.target.id !== comment.id) throw new ConnectionError("malformed");
          entry.comments.set(comment.id, comment);
        }
      }
      if (!page.cursor) break;
      if (!page.threads.length || seen.has(page.cursor)) throw new ConnectionError("malformed");
      seen.add(page.cursor);
      yield;
      if (!this.active()) throw new ConnectionError("cancelled");
      page = await commentRequest(this.transport.page({ ...input, cursor: page.cursor }, session));
    }
    return { sequence, threads: [...threads.values()].map(({ first, comments }) => ({ ...first, comments: [...comments.values()] })) };
  }
}
