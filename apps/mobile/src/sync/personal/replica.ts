import type { ClaimTimerLog } from "../../plugins/timer/tracking/journal";
import { ConnectionError } from "../../connection/errors";
import { applyTimerFrame, changeTimerCapability, readTimer } from "../../plugins/timer/core/store";
import { MOBILE_PERSONAL_FRAME_MAX, type MobilePersonalFrame } from "../../reuse/personal";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../../storage";
import { guardCommit } from "../../storage/transaction";
import { base64url, decodeBase64url, finishFilePurges, removedPositions } from "../catalog";
import { recoveryLocked } from "../outbox";
import type { CommandContext, SyncServices } from "../types";
import {
  assertPersonalContext,
  clearPersonalReceipts,
  hasCommentHead,
  pinnedCommentPages,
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
import { DiscussionCancelled, pageDispatch, type PageCheck } from "./foreground";
import type { PersonalThread, PersonalTransport } from "./wire";

const HEAD_LIMIT = 64;
const BACKFILL_HEADS = 2;
const BACKFILL_READS = 20;
const BACKFILL_INTERVAL = 15 * 60_000;
type PageRead = AsyncGenerator<void, { sequence: string; threads: PersonalThread[] }>;

type BeforeSend = () => ReturnType<Replica["prepareDispatch"]>;
class SelectionChanged extends Error {}
class PinRemoved extends SelectionChanged {}

function* guardPageWrite(tx: WriteTransaction, context: CommandContext, active: () => boolean, check?: PageCheck): Task<void> {
  if (!check) return yield* assertPersonalContext(tx, context, active);
  // SQLite holds the selection stable, but the network, watches or engine can change between writes.
  guardCommit(tx, yield* check(tx));
}

function* discussionSettings(tx: ReadTransaction) {
  const [settings] = yield* tx.all<{ grant_epoch: number }>("SELECT grant_epoch FROM download_settings");
  return settings!;
}

const pendingComments = `SELECT DISTINCT json_extract(effect, '$.personal.pageId') AS id FROM sync_outbox
  WHERE state IN ('queued', 'sent', 'applied') AND json_extract(effect, '$.personal.pageId') IS NOT NULL
  AND json_extract(command, '$.type') LIKE 'comment.%'`;

const frameKey = (frame: Pick<MobilePersonalFrame, "kind" | "id">) => JSON.stringify([frame.kind, frame.id]);
const gone = (error: unknown) => error instanceof ConnectionError && (error.details.status === 404 || error.details.serverCode === "not_a_page");
const changedHead = (error: unknown) => error instanceof ConnectionError && error.details.serverCode === "personal_comments_changed";
const refreshGeneration = () => new ConnectionError("api_error", { serverCode: "personal_reset", reason: "generation_changed" });

async function commentRequest<T>(beforeSend: BeforeSend | undefined, send: () => Promise<T>): Promise<T> {
  try {
    const dispatch = await beforeSend?.();
    return await (dispatch ? dispatch(send) : send());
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
  private readonly panels = new Map<() => void, string>();
  private readonly pinnedPanels = new Map<PageCheck, string>();
  private readonly watched = new Map<string, number>();
  private backfill?: {
    context: CommandContext;
    after: string;
    changed: string[];
    epoch: number;
    pins: Map<string, string>;
    current?: AsyncGenerator<void, void>;
  };
  private nextBackfillAt = 0;
  private nextPruneAt = 0;
  private backfillRetryAt = 0;

  constructor(
    private readonly replica: Replica,
    private readonly transport: PersonalTransport,
    private readonly active: () => boolean,
    private readonly now = Date.now,
    private readonly claimTimerLog?: ClaimTimerLog,
    private readonly network?: SyncServices["discussionNetwork"],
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

  // Viewing protects local comments from pruning but never schedules a probe.
  openPanel(id: string, read: () => void) {
    const stop = this.replica.subscribe(({ changes }) => {
      if (changes.some(({ table }) => ["download_pins", "download_settings", "database_selections", "database_frames"].includes(table))) read();
    });
    this.panels.set(stop, id);
    return () => {
      this.panels.delete(stop);
      stop();
    };
  }

  watchPage(id: string, check?: PageCheck) {
    if (check) {
      this.pinnedPanels.set(check, id);
      return () => {
        this.pinnedPanels.delete(check);
      };
    }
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
        // Pending work already reconciles this page independently. Never mix
        // cancellable panel reads into a batch that acknowledges sent writes.
        for (const [check, id] of [...this.pinnedPanels]) {
          if (priority.has(id)) continue;
          try {
            await this.refreshPage(id, context, check);
            priority.add(id);
          } catch (error) {
            if (!(error instanceof DiscussionCancelled) && !check.signal?.aborted) throw error;
          }
        }
      } catch (error) {
        pageError = error;
      }
    }
    if (support.stream && !skipStream) await this.pullStream(context);
    if (pageError) throw pageError;
    if (!priority) return;
    await this.pullBackfill(context, priority);
    // Local cleanup must still run when the connection pauses a pinned sweep.
    const now = this.now();
    if (now >= this.nextPruneAt) {
      const { active, watched, panels } = this;
      try {
        await this.replica.write(function* (tx) {
          yield* assertPersonalContext(tx, context, active);
          const retained = new Set([...watched.keys(), ...panels.values()]);
          yield* pruneCommentPages(tx, [...retained], now);
          // A panel can mount while SQLite is deleting its cached threads.
          guardCommit(tx, () => {
            for (const id of panels.values()) if (!retained.has(id)) throw new SelectionChanged();
            for (const id of watched.keys()) if (!retained.has(id)) throw new SelectionChanged();
          });
        });
        this.nextPruneAt = now + BACKFILL_INTERVAL;
      } catch (error) {
        if (!(error instanceof SelectionChanged)) throw error;
      }
    }
  }

  /** Refresh a single visible page after the engine has fenced earlier sends. */
  async refreshPage(id: string, context: CommandContext, check?: PageCheck) {
    if (!this.transport.support().pages) return;
    const [uncertain] = await this.replica.read("SELECT 1 FROM sync_outbox WHERE state = 'sent' AND json_extract(effect, '$.personal.pageId') = ? LIMIT 1", [
      id,
    ]);
    if (uncertain) return;
    if (this.backfill?.changed[0] === id) this.backfill.current = undefined;
    try {
      const changed = await this.probe([id], context, check);
      for (const id of changed) await this.pullPage(id, context, check);
    } catch (error) {
      // A stale generation error must not reset the replacement context.
      if (check) await this.replica.readSnapshot(check);
      throw error;
    }
  }

  cancelBackfill() {
    this.backfill = undefined;
    this.nextBackfillAt = 0;
    this.nextPruneAt = 0;
    this.backfillRetryAt = 0;
  }

  async pullStream(context: CommandContext) {
    const { state, frames } = await this.replica.readSnapshot(function* (tx) {
      return { state: yield* readPersonalState(tx), frames: yield* readPersonalFrames(tx) };
    });
    const support = this.transport.support();
    // Another choice of kinds has another cursor: everything is read again once.
    const sameKinds = (["savedSearches", "notices", "spaceFeatures"] as const).every((kind) => !!state?.[kind] === !!support[kind]);
    let cursor =
      state?.session === context.session && state.cursor.generation === context.generation && sameKinds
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
    const { timerSync: timer, tasks, savedSearches, notices, spaceFeatures } = this.transport.support();
    const flags = {
      ...(timer && { includeTimer: true as const }),
      ...(savedSearches && { includeSavedSearches: true as const }),
      ...(notices && { includeNotices: true as const }),
      ...(spaceFeatures && { includeSpaceFeatures: true as const }),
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
      yield* writePersonalBatch(tx, { session, cursor: page.cursor, limited, fetchedAt, tasksTruncated, savedSearches, notices, spaceFeatures }, state, removed, [...upserts.values()]);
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

  // Keep the grant epoch from the head request through the final write. A
  // revoke and regrant can otherwise look identical to uninterrupted access.
  private checkPages(context: CommandContext, ids: string[], epoch: number, pins?: ReadonlyMap<string, string>): PageCheck {
    const { active, now, network, watched } = this;
    return function* (tx) {
      yield* assertPersonalContext(tx, context, active);
      const settings = yield* discussionSettings(tx);
      if (settings.grant_epoch !== epoch) throw new SelectionChanged();
      let pending: Set<string> | undefined;
      if (pins) {
        const live = yield* pinnedCommentPages(tx, now(), ids);
        if (ids.some((id) => !live.has(id))) throw new PinRemoved();
        if (ids.some((id) => live.get(id) !== pins.get(id))) throw new SelectionChanged();
      } else {
        // A watch can close during the snapshot. Pending work still authorizes confirmation.
        const edits = yield* tx.all<{ id: string }>(pendingComments + " AND json_extract(effect, '$.personal.pageId') IN (SELECT value FROM json_each(?))", [
          JSON.stringify(ids),
        ]);
        pending = new Set(edits.map(({ id }) => id));
      }
      const check = (): undefined => {
        if (!active()) throw new ConnectionError("cancelled");
        if (pins) {
          const path = network?.();
          if (!path?.available) throw new SelectionChanged();
        } else if (ids.some((id) => !watched.has(id) && !pending?.has(id))) throw new SelectionChanged();
      };
      check();
      return check;
    };
  }

  private async pullPriorityPages(context: CommandContext) {
    const { edits, epoch } = await this.replica.readSnapshot(function* (tx) {
      return { edits: yield* tx.all<{ id: string }>(pendingComments), epoch: (yield* discussionSettings(tx)).grant_epoch };
    });
    const priority = new Set([...this.watched.keys(), ...edits.map(({ id }) => id)]);
    const ids = [...priority];
    for (let i = 0; i < ids.length; i += HEAD_LIMIT) {
      const batch = ids.slice(i, i + HEAD_LIMIT);
      try {
        const changed = await this.probe(batch, context, this.checkPages(context, batch, epoch));
        for (const id of changed) await this.pullPage(id, context, this.checkPages(context, [id], epoch));
      } catch (error) {
        if (!(error instanceof SelectionChanged)) throw error;
      }
    }
    return priority;
  }

  private async pullBackfill(context: CommandContext, priority: Set<string>) {
    if (this.backfill && (this.backfill.context.session !== context.session || this.backfill.context.generation !== context.generation)) this.cancelBackfill();
    if (this.now() < Math.max(this.nextBackfillAt, this.backfillRetryAt)) return;
    const sweep = (this.backfill ??= { context, after: "", changed: [], epoch: 0, pins: new Map<string, string>() });
    let heads = 0;
    let reads = 0;
    try {
      while (reads < BACKFILL_READS) {
        const [id] = sweep.changed;
        if (id) {
          // A foreground probe supersedes any partial background read of this page.
          if (!priority.has(id)) {
            sweep.current ??= this.pageRead(id, context, this.checkPages(context, [id], sweep.epoch, sweep.pins));
            reads++;
            try {
              if (!(await sweep.current.next()).done) continue;
            } catch (error) {
              // Losing this page alone leaves the other checked heads usable.
              if (!(error instanceof PinRemoved)) throw error;
            }
          }
          sweep.current = undefined;
          sweep.changed.shift();
          continue;
        }
        if (heads === BACKFILL_HEADS) return;
        const now = this.now();
        const { pins, epoch } = await this.replica.readSnapshot(function* (tx) {
          const pins = yield* pinnedCommentPages(tx, now, { after: sweep.after, limit: HEAD_LIMIT });
          return { pins, epoch: (yield* discussionSettings(tx)).grant_epoch };
        });
        const ids = [...pins.keys()];
        if (!ids.length) {
          sweep.pins.clear();
          sweep.after = "";
          this.nextBackfillAt = this.now() + BACKFILL_INTERVAL;
          return;
        }
        const candidates = ids.filter((id) => !priority.has(id));
        if (candidates.length) {
          heads++;
          sweep.epoch = epoch;
          sweep.pins = pins;
          sweep.changed = await this.probe(candidates, context, this.checkPages(context, candidates, epoch, pins));
        }
        sweep.after = ids[ids.length - 1]!;
      }
    } catch (error) {
      // An interrupted page starts again from its head. Other pages can still
      // make progress and catalog and command work keep their regular cadence.
      sweep.current = undefined;
      if (error instanceof SelectionChanged) {
        this.backfill = undefined;
        return;
      }
      if (!(error instanceof ConnectionError) || error.details.status !== 429) throw error;
      this.backfillRetryAt = this.now() + (error.details.retryAfterMs ?? 60_000);
    }
  }

  private async probe(ids: string[], context: CommandContext, check?: PageCheck) {
    const { session, generation } = context;
    const rows = await this.replica.read<CommentHead>(`SELECT * FROM personal_comment_pages WHERE page_id IN (${ids.map(() => "?").join(",")})`, ids);
    const byId = new Map(rows.map((head) => [head.page_id, head]));
    const pages = ids.map((id) => {
      const head = byId.get(id);
      return { id, ...(head && hasCommentHead(head, context) && { sequence: head.sequence! }) };
    });
    const beforeSend = check && pageDispatch(this.replica, check);
    const { incarnation, changed, unavailable } = await commentRequest(beforeSend, () =>
      this.transport.heads({ incarnation: generation, pages }, session, beforeSend, check?.signal),
    );
    const requested = new Set(ids);
    const updated = [...changed.map(({ id }) => id), ...unavailable];
    if (incarnation !== generation || updated.some((id) => !requested.delete(id)) || pages.some(({ id, sequence }) => requested.has(id) && !sequence))
      throw new ConnectionError("malformed");
    const active = this.active;
    if (unavailable.length || requested.size) {
      await this.replica.write(function* (tx) {
        yield* guardPageWrite(tx, context, active, check);
        for (const id of unavailable) yield* removePersonalPage(tx, id);
        // A successful post-replay probe is authoritative even when the head is unchanged.
        for (const id of requested) yield* clearPersonalReceipts(tx, id);
      });
      if (unavailable.length) await this.collectFiles();
    }
    return changed.map(({ id }) => id);
  }

  private async pullPage(id: string, context: CommandContext, check?: PageCheck) {
    for await (const _ of this.pageRead(id, context, check)) {
      // Foreground work drains all fragments. Background work can yield after one request.
    }
  }

  private async *pageRead(id: string, context: CommandContext, check?: PageCheck): AsyncGenerator<void, void> {
    const active = this.active;
    for (let attempt = 0; ; attempt++) {
      try {
        const reader = this.pageFragments(id, context, check);
        let next = await reader.next();
        while (!next.done) {
          yield;
          next = await reader.next();
        }
        const { sequence, threads } = next.value;
        await this.replica.write(function* (tx) {
          yield* guardPageWrite(tx, context, active, check);
          yield* replaceCommentPage(tx, id, sequence, context, threads);
        });
        await this.collectFiles();
        return;
      } catch (error) {
        if (changedHead(error) && attempt < 3) {
          yield;
          continue;
        }
        if (!gone(error)) throw error;
        await this.replica.write(function* (tx) {
          yield* guardPageWrite(tx, context, active, check);
          yield* removePersonalPage(tx, id);
        });
        await this.collectFiles();
        return;
      }
    }
  }

  /** The bytes of files that went with their comments. What fails now is done with the next clean-up. */
  private async collectFiles() {
    if ((await this.replica.read("SELECT 1 FROM sync_file_purges LIMIT 1")).length) await finishFilePurges(this.replica).catch(() => undefined);
  }

  private async readPage(id: string, context: CommandContext) {
    const reader = this.pageFragments(id, context);
    for (;;) {
      const next = await reader.next();
      if (next.done) return next.value;
    }
  }

  private async *pageFragments(id: string, { generation, session }: CommandContext, check?: PageCheck): PageRead {
    const beforeSend = check && pageDispatch(this.replica, check);
    const fetch = (cursor?: string) =>
      commentRequest(beforeSend, () => this.transport.page({ id, incarnation: generation, ...(cursor && { cursor }) }, session, beforeSend, check?.signal));
    let page = await fetch();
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
      page = await fetch(page.cursor);
    }
    return { sequence, threads: [...threads.values()].map(({ first, comments }) => ({ ...first, comments: [...comments.values()] })) };
  }
}
