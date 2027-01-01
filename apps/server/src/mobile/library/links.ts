import { createHmac, randomBytes } from "node:crypto";
import { t, type MobileLibraryLinksInput, type MobileLibraryLinksPage } from "@nibloft/shared";
import type { Db, DbLike } from "../../db/index.js";
import { guestsAllowed } from "../../guests.js";
import { HttpError } from "../../http.js";
import { readablePages } from "../../routes/library.js";
import { databasesWithProjectsOf } from "../../permissions.js";
import { catalogBindings, stageLibraryReach } from "../catalog/projection.js";
import { pageRights, withholdLibraryRows } from "../catalog/rights.js";
import { streamPositions } from "../changes/cursor.js";
import { catalogClockQuery, type CatalogClock } from "../changes/generation.js";
import type { MobilePrincipal } from "../sessions/store.js";

const ttl = 30 * 60_000;
const capacityIdle = 3 * 60_000;
const maxStreams = 16;
const maxAccountStreams = 3;
const maxSeen = 100_000;
const maxReplayBytes = 2 * 1024 * 1024;
const position = () => randomBytes(16).toString("base64url");
const busy = () => new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
const reset = (reason: "cursor_unavailable" | "access_changed" | "projection_limit") =>
  new HttpError(409, "library_links_reset", "Start a new Library links snapshot.", { reason });

type Row = { id: bigint; source: string | null; target: string | null; graph: "child" | "link" | null; backlink: bigint };
type Event = Row & { eventSource: string; eventSeq: bigint };
type Plan = { high: bigint; after: bigint; source: string; upper: bigint; kind: "snapshot" | "revalidate" | "delta"; removals: boolean };
type State = {
  userId: string;
  generation: string;
  lastUsed: number;
  lastProgress: number;
  cursor: string;
  scope: bigint;
  through: bigint;
  count: number;
  plan?: Plan;
  replay?: { from: string; result: MobileLibraryLinksPage };
};

export function createLibraryLinks(db: Db, secret: string, replayBudget = maxReplayBytes / maxStreams) {
  const sql = db.$client;
  // Reserve replay space per record so an existing reader never needs to displace another.
  const maxPageBytes = (replayBudget - 4096) / 2;
  const states = new Map<string, State>();
  const positions = streamPositions("libraryLinks", secret);
  const catalogClock = sql.prepare<[], CatalogClock>(catalogClockQuery);
  sql.exec(`
    CREATE TEMP TABLE IF NOT EXISTS mobile_library_reach (
      session TEXT NOT NULL, id TEXT NOT NULL, allowed INTEGER NOT NULL, graph INTEGER NOT NULL,
      kind TEXT, parent TEXT, PRIMARY KEY(session, id)
    ) WITHOUT ROWID;
    CREATE TEMP TABLE IF NOT EXISTS mobile_library_seen (
      session TEXT NOT NULL, id INTEGER NOT NULL, source TEXT NOT NULL, target TEXT NOT NULL,
      graph TEXT, backlink INTEGER NOT NULL, PRIMARY KEY(session, id)
    ) WITHOUT ROWID;
  `);
  const withRights = pageRights(db);
  const stage = sql.prepare(stageLibraryReach);
  const withhold = sql.prepare(withholdLibraryRows);
  const clearReach = sql.prepare("DELETE FROM mobile_library_reach WHERE session = ?");
  const clearSeen = sql.prepare("DELETE FROM mobile_library_seen WHERE session = ?");
  const clock = sql
    .prepare<{ userId: string; session: string }, bigint>(
      `
    SELECT coalesce(max(seq), 0) FROM (
      SELECT s.seq FROM mobile_library_reach r CROSS JOIN mobile_library_link_scopes s ON s.kind = 'page' AND s.id = r.id
        WHERE r.session = @session
      UNION ALL
      SELECT s.seq FROM mobile_library_reach r CROSS JOIN mobile_library_link_scopes s ON s.kind = 'children' AND s.id = r.id
        WHERE r.session = @session AND r.allowed
      UNION ALL
      SELECT s.seq FROM effective_workspace_members m CROSS JOIN mobile_library_link_scopes s ON s.kind = 'space' AND s.id = m.workspace_id
        WHERE m.user_id = @userId
      UNION ALL
      SELECT s.seq FROM group_members m CROSS JOIN mobile_library_link_scopes s ON s.kind = 'group' AND s.id = m.group_id
        WHERE m.user_id = @userId
      UNION ALL
      -- Rows that came into a project or left it, for those who read them by a share of the project itself.
      SELECT s.seq FROM effective_page_permissions g CROSS JOIN mobile_library_link_scopes s ON s.kind = 'project' AND s.id = g.page_id
        WHERE g.user_id = @userId
      UNION ALL
      SELECT seq FROM mobile_library_link_scopes WHERE kind = 'user' AND id = @userId
    )
  `,
    )
    .safeIntegers()
    .pluck();
  const head = sql
    .prepare<[string], bigint>(
      `
    SELECT coalesce(max(h.seq), 0) FROM mobile_library_reach r CROSS JOIN mobile_library_link_heads h ON h.source_id = r.id
    WHERE r.session = ? AND r.allowed
  `,
    )
    .safeIntegers()
    .pluck();
  const upper = sql.prepare<[], bigint>("SELECT coalesce(max(id), 0) FROM mobile_library_links").safeIntegers().pluck();
  const pruned = sql
    .prepare<{ session: string; through: bigint }, number>(
      `
    SELECT 1 FROM mobile_library_reach r CROSS JOIN mobile_library_link_pruned p ON p.source_id = r.id
    WHERE r.session = @session AND r.allowed AND p.seq > @through LIMIT 1
  `,
    )
    .pluck();
  const keepReader = sql.prepare("UPDATE mobile_library_link_access SET readers_until = @until WHERE readers_until <= @until - 60_000");
  const indexing = sql
    .prepare(
      `
    SELECT 1 FROM mobile_library_reach r CROSS JOIN mobile_library_link_work w ON w.page_id = r.id
    WHERE r.session = ? AND r.allowed LIMIT 1
  `,
    )
    .pluck();
  const active = sql
    .prepare(
      `
    SELECT 1 FROM mobile_device_sessions s JOIN users u ON u.id = s.user_id
    WHERE s.id = @session AND s.revoked_at IS NULL AND s.expires_at > @now AND s.absolute_expires_at > @now
      AND NOT u.disabled AND (@guests OR u.role <> 'guest')
  `,
    )
    .pluck();

  // Shared by all three reads. The reach keys are materialized from the same
  // permission walk as the catalog. The graph-only subset uses the web Library.
  // Body access also covers ordinary sources, and the graph subset covers child sources.
  const source = `src.session = @session AND src.id = l.source_id AND src.allowed AND src.kind <> 'block'`;
  const endpoints = `
    JOIN mobile_library_reach dst ON dst.session = @session AND dst.id = l.target_id AND dst.allowed AND dst.kind <> 'block'
    JOIN mobile_library_reach body ON body.session = @session AND body.id = l.body_id AND body.allowed`;
  const related = `l.source_id <> l.target_id AND (
    (l.kind = 'child' AND src.graph AND dst.graph AND dst.parent = l.source_id) OR
    (l.kind = 'body' AND CASE WHEN body.kind = 'block' THEN body.parent = l.source_id ELSE l.body_id = l.source_id END))`;
  const relation = `l.id, l.source_id AS source, l.target_id AS target,
    CASE WHEN l.kind = 'child' THEN 'child'
      WHEN l.graph AND body.kind <> 'block' AND src.graph AND dst.graph AND dst.parent IS NOT l.source_id THEN 'link' END AS graph,
    l.kind = 'body' AS backlink`;
  const live = `mobile_library_links l JOIN mobile_library_reach src ON ${source} ${endpoints}`;
  const known = `LEFT JOIN mobile_library_seen old ON old.session = @session AND old.id = l.id`;
  const different = `old.id IS NULL OR old.source IS NOT l.source_id OR old.target IS NOT l.target_id
    OR old.graph IS NOT (CASE WHEN l.kind = 'child' THEN 'child'
      WHEN l.graph AND body.kind <> 'block' AND src.graph AND dst.graph AND dst.parent IS NOT l.source_id THEN 'link' END)
    OR old.backlink IS NOT (l.kind = 'body')`;
  type Scan = { session: string; source: string; after: bigint; upper: bigint; limit: number };
  const scan = sql
    .prepare<Scan, Row>(
      `
    SELECT ${relation} FROM mobile_library_reach src
    CROSS JOIN mobile_library_links l INDEXED BY mobile_library_link_source
      ON l.source_id = src.id AND l.id > CASE WHEN src.id = @source THEN @after ELSE 0 END AND l.id <= @upper
    ${endpoints} ${known}
    WHERE ${source} AND src.id >= @source AND (${related}) AND (${different})
    ORDER BY src.id, l.id LIMIT @limit
  `,
    )
    .safeIntegers();
  const removals = sql
    .prepare<{ session: string; after: bigint; limit: number }, Row>(
      `
    SELECT old.id, NULL AS source, NULL AS target, NULL AS graph, 0 AS backlink
    FROM mobile_library_seen old
    WHERE old.session = @session AND old.id > @after
      AND NOT EXISTS (SELECT 1 FROM ${live} WHERE l.id = old.id AND (${related}))
    ORDER BY old.id LIMIT @limit
  `,
    )
    .safeIntegers();
  const delta = sql
    .prepare<{ session: string; source: string; after: bigint; through: bigint; high: bigint; limit: number }, Event>(
      `
    SELECT c.source_id AS eventSource, c.seq AS eventSeq, c.link_id AS id,
      CASE WHEN (${related}) AND src.id IS NOT NULL AND dst.id IS NOT NULL AND body.id IS NOT NULL THEN l.source_id END AS source,
      l.target_id AS target,
      CASE WHEN l.kind = 'child' THEN 'child'
        WHEN l.graph AND body.kind <> 'block' AND src.graph AND dst.graph AND dst.parent IS NOT l.source_id THEN 'link' END AS graph,
      coalesce(l.kind = 'body', 0) AS backlink
    FROM mobile_library_reach r
    CROSS JOIN mobile_library_link_changes c INDEXED BY mobile_library_link_change_source
      ON c.source_id = r.id AND c.seq > CASE WHEN r.id = @source THEN max(@through, @after) ELSE @through END AND c.seq <= @high
    LEFT JOIN mobile_library_links l ON l.id = c.link_id
    LEFT JOIN mobile_library_reach src ON ${source}
    LEFT JOIN mobile_library_reach dst ON dst.session = @session AND dst.id = l.target_id AND dst.allowed AND dst.kind <> 'block'
    LEFT JOIN mobile_library_reach body ON body.session = @session AND body.id = l.body_id AND body.allowed
    LEFT JOIN mobile_library_seen old ON old.session = @session AND old.id = c.link_id
    WHERE r.session = @session AND r.id >= @source AND r.allowed AND (
      CASE WHEN (${related}) AND src.id IS NOT NULL AND dst.id IS NOT NULL AND body.id IS NOT NULL
        THEN (${different}) ELSE old.id IS NOT NULL END
    ) AND NOT EXISTS (
      SELECT 1 FROM mobile_library_link_changes later
      JOIN mobile_library_reach reachable ON reachable.session = @session AND reachable.id = later.source_id AND reachable.allowed
      WHERE later.link_id = c.link_id AND later.seq > c.seq AND later.seq <= @high
    )
    ORDER BY r.id, c.seq LIMIT @limit
  `,
    )
    .safeIntegers();
  const record = sql.prepare(`
    INSERT INTO mobile_library_seen(session,id,source,target,graph,backlink) VALUES (@session,@id,@source,@target,@graph,@backlink)
    ON CONFLICT(session,id) DO UPDATE SET source = excluded.source, target = excluded.target, graph = excluded.graph, backlink = excluded.backlink
  `);
  const hasSeen = sql.prepare("SELECT 1 FROM mobile_library_seen WHERE session = ? AND id = ?").pluck();
  const forget = sql.prepare("DELETE FROM mobile_library_seen WHERE session = ? AND id = ?");

  function drop(session: string) {
    states.delete(session);
    clearReach.run(session);
    clearSeen.run(session);
  }

  function expire(now = Date.now()) {
    if (!states.size) return;
    const guests = Number(guestsAllowed(db));
    for (const [session, state] of states) if (state.lastUsed + ttl <= now || !active.get({ session, now, guests })) drop(session);
  }

  function touch(state: State, now: number) {
    state.lastUsed = now;
    keepReader.run({ until: now + ttl });
  }

  function admit(userId: string, now: number) {
    const accountSlots = new Map<string, number>();
    for (const state of states.values()) accountSlots.set(state.userId, (accountSlots.get(state.userId) ?? 0) + 1);
    const ownSlots = accountSlots.get(userId) ?? 0;
    if (ownSlots >= maxAccountStreams) throw busy();
    if (states.size < maxStreams) return;

    let idle: { session: string; since: number } | undefined;
    let fair: { session: string; slots: number; lastProgress: number } | undefined;
    for (const [session, state] of states) {
      const since = state.plan ? state.lastProgress : state.lastUsed;
      if (since + capacityIdle <= now && (!idle || since < idle.since)) idle = { session, since };
      if (state.plan) continue;
      const slots = accountSlots.get(state.userId)!;
      // A one-slot difference would swap the imbalance and let the next start take the slot back.
      if (slots < ownSlots + 2) continue;
      if (!fair || slots > fair.slots || (slots === fair.slots && state.lastProgress < fair.lastProgress)) {
        fair = { session, slots, lastProgress: state.lastProgress };
      }
    }

    const replacement = idle?.session ?? fair?.session;
    if (!replacement) throw busy();
    return replacement;
  }

  function readPage(principal: MobilePrincipal, { cursor, limit }: MobileLibraryLinksInput): MobileLibraryLinksPage {
    const { sessionId: session, user } = principal;
    const { incarnation } = catalogClock.get()!;
    const bind = { userId: user.id, session };
    const now = Date.now();
    let high = head.get(session)!;
    let state = states.get(session);
    let replaced: string | undefined;
    const indexStatus = () => (indexing.get(session) ? { indexing: true as const } : {});
    const from = cursor && positions.read(principal, cursor);
    if (cursor && !from) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
    const start = () => {
      clearReach.run(session);
      const graph = JSON.stringify(readablePages(db, user.id).map((page) => page.id));
      const tracked = JSON.stringify(databasesWithProjectsOf(db, user.id));
      const bindings = { ...catalogBindings(db, user), ...bind, guest: 0, graph, tracked, snapshotId: "" };
      withRights(bindings, () => {
        stage.run(bindings);
        withhold.run(bind);
      });
      return clock.get(bind)!;
    };
    if (!cursor) {
      if (!state) replaced = admit(user.id, now);
      clearSeen.run(session);
      const scope = start();
      high = head.get(session)!;
      state = {
        userId: user.id,
        generation: incarnation,
        lastUsed: now,
        lastProgress: now,
        cursor: "",
        scope,
        through: high,
        count: 0,
        plan: { high, upper: upper.get()!, source: "", after: 0n, kind: "snapshot", removals: false },
      };
    } else {
      if (!state || state.generation !== incarnation || cursor.generation !== incarnation) throw reset("cursor_unavailable");
      const scope = clock.get(bind)!;
      if (state.replay && state.replay.from === from) {
        if (state.scope !== scope) throw reset("access_changed");
        touch(state, now);
        const { indexing: _previous, ...cached } = state.replay.result;
        return { ...cached, ...indexStatus() };
      }
      if (state.cursor !== from) throw reset("cursor_unavailable");
      const through = state.plan && state.plan.kind !== "delta" ? state.plan.high : state.through;
      if (state.scope !== scope || pruned.get({ session, through })) {
        state.scope = start();
        high = head.get(session)!;
        state.plan = { high, upper: upper.get()!, source: "", after: 0n, kind: "revalidate", removals: false };
      }
    }

    const pending = state.plan;
    const plan = pending ?? (state.through < high ? { kind: "delta" as const, after: 0n, source: "", high, upper: 0n, removals: false } : undefined);
    state.plan = plan;
    const changes: MobileLibraryLinksPage["changes"] = [];
    const revalidating = plan?.kind === "revalidate";
    let more = false;
    if (plan) {
      let rows: Row[];
      if (plan.kind === "delta") {
        rows = delta.all({ session, source: plan.source, after: plan.after, limit: limit + 1, high: plan.high, through: state.through });
      } else {
        rows = plan.removals ? [] : scan.all({ session, source: plan.source, after: plan.after, upper: plan.upper, limit: limit + 1 });
        if (plan.kind === "revalidate" && rows.length <= limit) {
          const removed = removals.all({ session, after: plan.removals ? plan.after : 0n, limit: limit + 1 - rows.length });
          rows.push(...removed);
        }
      }
      more = rows.length > limit;
      let bytes = 512; // Reserve space for the cursor and the response envelope.
      for (const row of rows.slice(0, limit)) {
        const { id, source, target, graph, backlink } = row;
        const wireId = createHmac("sha256", secret)
          .update(JSON.stringify(["library-link", incarnation, user.id, id.toString()]))
          .digest("base64url");
        const change: MobileLibraryLinksPage["changes"][number] =
          source !== null && target !== null
            ? { op: "upsert", link: { id: wireId, source, target, graph, backlink: backlink !== 0n } }
            : { op: "remove", id: wireId };
        bytes += Buffer.byteLength(JSON.stringify(change)) + 1;
        if (bytes > maxPageBytes) {
          if (!changes.length) throw reset("projection_limit");
          more = true;
          break;
        }
        changes.push(change);
        if (change.op === "upsert") {
          if (!hasSeen.get(session, id)) state.count++;
          record.run({ ...row, session });
          plan.source = change.link.source;
        } else {
          state.count -= forget.run(session, id).changes;
          if (plan.kind === "revalidate") plan.removals = true;
        }
        if (plan.kind === "delta") {
          const event = row as Event;
          plan.source = event.eventSource;
          plan.after = event.eventSeq;
        } else plan.after = id;
      }
      if (state.count > maxSeen) throw reset("projection_limit");
      if (!more) {
        state.through = plan.high;
        state.plan = undefined;
      }
    }

    // A wholly invisible index update does not even rotate the caller's cursor.
    const advance = !state.cursor || changes.length > 0 || revalidating;
    if (advance) state.cursor = position();
    if (advance || (pending && !more)) state.lastProgress = now;
    const result = { cursor: positions.issue(principal, incarnation, state.cursor), more, revalidating, changes, ...indexStatus() };
    if (advance && typeof from === "string") state.replay = { from, result };
    touch(state, now);
    if (replaced) drop(replaced);
    states.set(session, state);
    return result;
  }

  function read(authorize: (tx: DbLike) => MobilePrincipal, input: MobileLibraryLinksInput) {
    let principal: MobilePrincipal | undefined;
    try {
      // Session cleanup must survive a refused start or an invalid cursor.
      expire();
      return db.transaction((tx) => readPage((principal = authorize(tx)), input));
    } catch (error) {
      if (principal && (!(error instanceof HttpError) || (error.code === "library_links_reset" && error.data?.reason !== "cursor_unavailable"))) {
        drop(principal.sessionId);
      }
      throw error;
    }
  }

  return { read, expire };
}
