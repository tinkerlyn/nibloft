import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  MOBILE_PERSONAL_CATEGORIES,
  MOBILE_PERSONAL_FRAME_MAX,
  t,
  type Locale,
  type MobileFeatureSpace,
  type MobilePersonalOperation,
  type MobilePersonalPage,
  type PageRole,
} from "@nibloft/shared";
import type { Db, DbLike } from "../../db/index.js";
import { HttpError } from "../../http.js";
import { deviceNotices, deviceReminders } from "../../inbox.js";
import { readablePageLabels } from "../../item-links.js";
import { pageRolesForReaders } from "../../permissions.js";
import type { MobileTimerHandlers } from "../../plugins.js";
import { refreshPageTasks } from "../../tasks.js";
import { streamPositions } from "../changes/cursor.js";
import { catalogClockQuery, observeMobileWatermark, type CatalogClock } from "../changes/generation.js";
import { deviceSavedSearches } from "../library/saved-searches.js";
import type { MobilePrincipal } from "../sessions/store.js";
import { personalSequence } from "./generation.js";
import { PERSONAL_PAGE_BYTES, projectPersonal, type PersonalNotices } from "./projection.js";
import { personalReminderBadge } from "./sidebar.js";
import { taskMentionDirectory } from "./task-assignees.js";
import { timerClocks } from "./timer.js";

type Cursor = MobilePersonalPage["cursor"];
type Mode = "snapshot" | "changes";
type Batch = {
  userId: string;
  sessionId: string;
  expires: number;
  mode: Mode;
  generation: string;
  id: string;
  checkedThrough: string;
  savedSearchStamp?: string;
  noticeStamp?: string;
  featureStamp?: string;
  timerAvailable: boolean | undefined;
  taskDirectory: string;
  pages: Map<string, PageRole | null>;
  references: string[];
  referenceStamp: string;
  probeStamp: string;
  final: Cursor;
  changes: MobilePersonalOperation[];
  limited: MobilePersonalPage["limited"];
  tasksTruncated: boolean;
};
const TTL = 5 * 60_000;
const TASK_REFRESH = 500;
const REFERENCE_CACHE_BYTES = 4 * 1024 * 1024;
const REFERENCE_CACHE_CURSORS = 512;
const DIRECTORY_CACHE_ACCOUNTS = 512;
const pending = /^p\.([A-Za-z0-9_-]{22})\.([1-9][0-9]{0,4})$/;
const committed = /^c\.(0|[1-9][0-9]{0,4})\.([A-Za-z0-9_-]{22})\.(0|[1-9][0-9]{0,15})\.([0-9]|[1-5][0-9]|6[0-3])\.([A-Za-z0-9_-]{22})$/;
const HAS_PAGE_REFERENCES = 1 << MOBILE_PERSONAL_CATEGORIES.length;
// A committed cursor remembers whether the open task list was capped, for replies that skip the projection.
const TASKS_TRUNCATED = HAS_PAGE_REFERENCES << 1;

const invalid = () => new HttpError(400, "invalid_input", t("error.invalidInput"));
const digest = (fingerprints: string[]) => createHash("sha256").update(fingerprints.sort().join("")).digest("base64url").slice(0, 22);
const searchStamp = (searches: ReturnType<typeof deviceSavedSearches>) => createHash("sha256").update(JSON.stringify(searches)).digest("base64url");
const noticeStampOf = ({ notices, limited, reminders }: PersonalNotices) =>
  createHash("sha256").update(JSON.stringify([notices, limited, [...reminders]])).digest("base64url");
const limitations = (mask: number): MobilePersonalPage["limited"] =>
  MOBILE_PERSONAL_CATEGORIES.flatMap((category, i) => (mask & (1 << i) ? [{ category, reason: "projection_limit" }] : []));

export function createPersonalStream(
  db: Db,
  secret: string,
  timerService: (tx: DbLike, userId: string) => MobileTimerHandlers | undefined,
  featureSpaces: (tx: DbLike, userId: string) => MobileFeatureSpace[],
) {
  const reminderBadge = personalReminderBadge(db);
  const positions = streamPositions("personal", secret);
  const batches = new Map<string, Batch>();
  const clock = db.$client.prepare<[], CatalogClock>(catalogClockQuery);
  const replicaClock = db.$client.prepare<[], string>("SELECT CAST(replica_seq AS TEXT) FROM mobile_personal_clock WHERE id = 1").pluck();
  // SQLite counts this connection's writes and reports commits from other connections separately.
  // These counters only invalidate the cache. The cursor still carries the account's visibility digest.
  const directoryClock = db.$client.prepare<[], string>("SELECT data_version || ':' || total_changes() FROM pragma_data_version").pluck();
  let directoryVersion = "";
  const directoryStamps = new Map<string, string>();
  const cacheDirectoryStamp = (version: string, key: string, stamp: string) => {
    if (version !== directoryVersion || directoryStamps.size >= DIRECTORY_CACHE_ACCOUNTS) directoryStamps.clear();
    directoryVersion = version;
    directoryStamps.set(key, stamp);
  };
  const databaseClock = db.$client.prepare<[], string>("SELECT CAST(seq AS TEXT) FROM mobile_database_clock WHERE id = 1").pluck();
  // What an account's notices say follows from these clocks, so they are read again only when one of them has moved.
  const noticeStamps = new Map<string, { version: string; stamp: string }>();
  const grants = db.$client
    .prepare<[string, string, string, string], string>(
      `
    SELECT CAST(coalesce(max(seq), 0) AS TEXT) FROM (
      SELECT max(seq) AS seq FROM mobile_catalog_changes WHERE entity = 'user_grants' AND entity_id = ?
      UNION ALL SELECT max(seq) FROM mobile_catalog_changes WHERE entity = 'user_page_grant_delete' AND entity_id = ?
      UNION ALL SELECT max(seq) FROM mobile_catalog_changes WHERE entity = 'group_grants'
        AND entity_id IN (SELECT group_id FROM group_members WHERE user_id = ?)
      UNION ALL SELECT max(seq) FROM mobile_catalog_changes WHERE entity = 'group_page_grant_delete'
        AND entity_id IN (SELECT group_id FROM group_members WHERE user_id = ?)
    )
  `,
    )
    .pluck();

  // Keep the replica and grant clocks in a bounded probe cache keyed by the signed cursor.
  // Eviction or a server restart falls back to projection, including the usual access checks.
  const cursorReferences = new Map<string, { ids: string[]; stamp: string; bytes: number }>();
  let referenceBytes = 0;
  function rememberReferences(cursor: Cursor, ids: string[], stamp: string) {
    const existing = cursorReferences.get(cursor.position);
    if (existing) {
      existing.stamp = stamp;
      return;
    }
    const bytes = ids.reduce((size, id) => size + Buffer.byteLength(id) + 32, Buffer.byteLength(cursor.position) + 64);
    if (bytes > REFERENCE_CACHE_BYTES) return;
    while (cursorReferences.size >= REFERENCE_CACHE_CURSORS || referenceBytes + bytes > REFERENCE_CACHE_BYTES) {
      const oldest = cursorReferences.keys().next().value!;
      referenceBytes -= cursorReferences.get(oldest)!.bytes;
      cursorReferences.delete(oldest);
    }
    cursorReferences.set(cursor.position, { ids, stamp, bytes });
    referenceBytes += bytes;
  }

  function referencesFor(cursor: Cursor) {
    const cached = cursorReferences.get(cursor.position);
    if (!cached) return undefined;
    cursorReferences.delete(cursor.position);
    cursorReferences.set(cursor.position, cached);
    return cached;
  }

  function referenceStamp(tx: DbLike, userId: string, ids: string[]) {
    if (!ids.length) return "";
    const labels = readablePageLabels(tx, userId, ids);
    return createHash("sha256")
      .update(JSON.stringify(ids.map((id) => [id, labels.get(id) ?? null])))
      .digest("base64url");
  }

  function reset(principal: MobilePrincipal, reason: "generation_changed" | "batch_unavailable" | "access_changed"): never {
    batches.delete(principal.sessionId);
    throw new HttpError(409, "personal_reset", t("error.mobilePersonalReset"), { reason });
  }

  function slice(principal: MobilePrincipal, batch: Batch, start: number, limit: number): MobilePersonalPage {
    const changes: MobilePersonalOperation[] = [];
    let bytes = 1;
    for (const operation of batch.changes.slice(start, start + limit)) {
      const size = Buffer.byteLength(JSON.stringify(operation)) + 1;
      if (changes.length && bytes + size > PERSONAL_PAGE_BYTES) break;
      changes.push(operation);
      bytes += size;
    }
    const after = start + changes.length;
    const more = after < batch.changes.length;
    if (!more) {
      batches.delete(principal.sessionId);
      rememberReferences(batch.final, batch.references, batch.probeStamp);
    }
    return {
      changes,
      more,
      limited: batch.limited,
      tasksTruncated: batch.tasksTruncated,
      cursor: more ? positions.issue(principal, batch.generation, `p.${batch.id}.${after}`) : batch.final,
    };
  }

  return function read(
    mode: Mode,
    authorize: (tx: DbLike) => MobilePrincipal,
    {
      limit,
      cursor,
      baseline,
      includeTimer,
      includeSavedSearches,
      includeNotices,
      includeSpaceFeatures,
      reminderBadge: includeBadge,
    }: {
      limit: number;
      cursor?: Cursor;
      baseline?: string;
      includeTimer?: true;
      includeSavedSearches?: true;
      includeNotices?: true;
      includeSpaceFeatures?: true;
      reminderBadge?: true;
    },
  ): MobilePersonalPage {
    let rememberDirectory = () => {};
    const { result, batch, mark, personal } = db.transaction(
      (tx) => {
        const principal = authorize(tx);
        const mark = clock.get()!;
        const { incarnation } = mark;
        const directoryKey = `${principal.user.role}:${principal.user.id}`;
        const version = `${incarnation}:${directoryClock.get()!}`;
        let currentDirectory: ReturnType<typeof taskMentionDirectory> | undefined;
        function directory() {
          if (!currentDirectory) {
            currentDirectory = taskMentionDirectory(tx, principal.user);
            const { stamp } = currentDirectory;
            rememberDirectory = () => cacheDirectoryStamp(version, directoryKey, stamp);
          }
          return currentDirectory;
        }
        const directoryStamp = (directoryVersion === version ? directoryStamps.get(directoryKey) : undefined) ?? directory().stamp;
        const now = Date.now();
        let currentNotices: PersonalNotices | undefined;
        const notices = () => {
          const { id, locale } = principal.user;
          return (currentNotices ??= { ...deviceNotices(tx, id, locale as Locale, now), reminders: deviceReminders(tx, id) });
        };
        function noticeStamp() {
          const { id, locale } = principal.user;
          const version = JSON.stringify([incarnation, mark.seq, databaseClock.get(), replicaClock.get(), grants.get(id, id, id, id), directoryStamp, locale]);
          const known = noticeStamps.get(id);
          if (known?.version === version) return known.stamp;
          const stamp = noticeStampOf(notices());
          if (noticeStamps.size >= DIRECTORY_CACHE_ACCOUNTS) noticeStamps.clear();
          noticeStamps.set(id, { version, stamp });
          return stamp;
        }
        if (cursor && cursor.generation !== incarnation) reset(principal, "generation_changed");
        const position = cursor && positions.read(principal, cursor);
        if (cursor && !position) throw invalid();
        const page = position && pending.exec(position);
        if (page) {
          if ([baseline, includeTimer, includeSavedSearches, includeNotices, includeSpaceFeatures].some((value) => value !== undefined)) throw invalid();
          const batch = batches.get(principal.sessionId);
          if (!batch || batch.id !== page[1] || batch.mode !== mode || batch.expires <= now) reset(principal, "batch_unavailable");
          const userId = principal.user.id;
          if (batch.timerAvailable !== undefined && batch.timerAvailable !== !!timerService(tx, userId)) reset(principal, "access_changed");
          if (batch.savedSearchStamp !== undefined && batch.savedSearchStamp !== searchStamp(deviceSavedSearches(db, principal, incarnation, secret)))
            reset(principal, "access_changed");
          if (batch.noticeStamp !== undefined && batch.noticeStamp !== noticeStamp()) reset(principal, "access_changed");
          if (batch.featureStamp !== undefined && batch.featureStamp !== JSON.stringify(featureSpaces(tx, userId))) reset(principal, "access_changed");
          if (batch.taskDirectory !== directoryStamp || batch.referenceStamp !== referenceStamp(tx, userId, batch.references))
            reset(principal, "access_changed");
          if (batch.checkedThrough !== mark.seq) {
            const roleOf = pageRolesForReaders(tx, [userId], batch.pages.keys());
            if ([...batch.pages].some(([id, role]) => roleOf(userId, id) !== role)) reset(principal, "access_changed");
            batch.checkedThrough = mark.seq;
          }
          return { result: slice(principal, batch, Number(page[2]), limit) };
        }

        const { id: userId, locale } = principal.user;
        const handlers = includeTimer && timerService(tx, userId);
        const timer = handlers && { handlers, ...timerClocks(tx, userId) };
        const searches = includeSavedSearches ? deviceSavedSearches(db, principal, incarnation, secret) : undefined;
        const savedSearchStamp = searches && searchStamp(searches);
        const features = includeSpaceFeatures && featureSpaces(tx, userId);
        const featureStamp = features && JSON.stringify(features);
        const revision = grants.get(userId, userId, userId, userId);
        const stamp = (referenceState: string) =>
          createHmac("sha256", secret)
            .update(
              JSON.stringify([
                "comment-edit-targets",
                "reminder-tie-order",
                "task-edit-targets",
                "task-order",
                directoryStamp,
                "page-reference-access-v3",
                locale,
                ...(includeSavedSearches ? [savedSearchStamp] : []),
                ...(includeNotices ? [["notices", noticeStamp()]] : []),
                ...(features ? [["spaceFeatures", featureStamp]] : []),
                referenceState,
                ...(includeTimer ? [timer ? [timer.prefsRev, timer.stateRev] : null] : []),
              ]),
            )
            .digest("base64url")
            .slice(0, 22);
        const probeStamp = (referenceState: string) => JSON.stringify([replicaClock.get(), revision, stamp(referenceState)]);
        const last = position && committed.exec(position);
        const previous: string[] = [];
        if (mode === "changes") {
          if (!last || !cursor || baseline === undefined) throw invalid();
          const count = Number(last[1]);
          if (count > MOBILE_PERSONAL_FRAME_MAX || baseline.length !== Math.ceil((count * 32 * 4) / 3)) throw invalid();
          const bytes = Buffer.from(baseline, "base64url");
          if (bytes.length !== count * 32 || bytes.toString("base64url") !== baseline) throw invalid();
          for (let offset = 0; offset < bytes.length; offset += 32) previous.push(bytes.subarray(offset, offset + 32).toString("base64url"));
          const next = Number(last[3]);
          const previousProbe = referencesFor(cursor);
          // Indexed tasks may lag a source write, including a page inserted with content.
          const refreshed = refreshPageTasks(db, TASK_REFRESH);
          if (
            refreshed < TASK_REFRESH &&
            previousProbe &&
            (!next || now < next) &&
            probeStamp(referenceStamp(tx, userId, previousProbe.ids)) === previousProbe.stamp &&
            digest([...previous]) === last[5]
          ) {
            batches.delete(principal.sessionId);
            const flags = Number(last[4]);
            return { result: { changes: [], more: false, limited: limitations(flags), tasksTruncated: (flags & TASKS_TRUNCATED) !== 0, cursor } };
          }
        } else if (cursor || baseline !== undefined) throw invalid();

        const { frames, limited, next, references, tasksTruncated } = projectPersonal(db, principal, incarnation, secret, now, directory(), timer, searches?.searches, includeNotices && notices(), features);
        const seen = new Set<string>();
        const mask = Buffer.alloc(Math.ceil(previous.length / 8));
        const current = new Set(frames.map(({ fingerprint }) => fingerprint));
        let removed = false;
        for (const [index, fingerprint] of previous.entries()) {
          if (current.has(fingerprint) && !seen.has(fingerprint)) seen.add(fingerprint);
          else {
            mask[index >> 3] = mask[index >> 3]! | (1 << (index & 7));
            removed = true;
          }
        }
        const changes: MobilePersonalOperation[] = [];
        if (removed) changes.push({ op: "remove", mask: mask.toString("base64url") });
        for (const frame of frames) if (!seen.has(frame.fingerprint)) changes.push({ op: "upsert", frame });
        const id = randomBytes(16).toString("base64url");
        const pages = new Map<string, PageRole | null>();
        const referenceIds = [...references].sort();
        const referenceState = referenceStamp(tx, userId, referenceIds);
        const limitMask = limited.reduce((maskValue, category) => maskValue | (1 << MOBILE_PERSONAL_CATEGORIES.indexOf(category)), 0);
        const flags = limitMask | (references.size ? HAS_PAGE_REFERENCES : 0) | (tasksTruncated ? TASKS_TRUNCATED : 0);
        const batch = {
          userId,
          sessionId: principal.sessionId,
          expires: now + TTL,
          mode,
          generation: incarnation,
          id,
          checkedThrough: mark.seq,
          savedSearchStamp,
          noticeStamp: includeNotices && noticeStamp(),
          featureStamp,
          timerAvailable: includeTimer && !!timer,
          taskDirectory: directoryStamp,
          pages,
          references: referenceIds,
          referenceStamp: referenceState,
          probeStamp: probeStamp(referenceState),
          changes,
          final: positions.issue(principal, incarnation, `c.${frames.length}.${stamp(referenceState)}.${next}.${flags}.${digest([...current])}`),
          limited: limitations(limitMask),
          tasksTruncated,
        };
        const result = slice(principal, batch, 0, limit);
        if (result.more) {
          const sources = new Set(frames.flatMap(({ pageId }) => pageId === null ? [] : [pageId]));
          const roleOf = pageRolesForReaders(tx, [userId], sources);
          for (const pageId of sources) pages.set(pageId, roleOf(userId, pageId));
        }
        return { result, batch, mark, personal: personalSequence(db.$client) };
      },
      { behavior: "immediate" },
    );
    // Publish only a committed view. A caller's outer transaction may still roll back.
    if (!db.$client.inTransaction) rememberDirectory();
    // The task projection can refresh its derived index. Publish only after committing that transaction.
    if (mark) observeMobileWatermark(db, mark, personal);
    if (batch && result.more) {
      const now = Date.now();
      for (const [id, old] of batches) if (old.expires <= now || old.generation !== batch.generation) batches.delete(id);
      const others = [...batches.values()].filter((old) => old.sessionId !== batch.sessionId);
      if (others.length >= 16 || others.filter((old) => old.userId === batch.userId).length >= 2) {
        throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
      }
      batches.set(batch.sessionId, batch);
    }
    if (!includeBadge || result.more) return result;
    // The badge read and its cache check run after the immediate transaction.
    // Reauthorize and read the invalidation inputs in the same deferred view.
    return db.transaction((tx) => {
      const principal = authorize(tx);
      const { id } = principal.user;
      const { incarnation, floor } = clock.get()!;
      const stamp = JSON.stringify([incarnation, floor, replicaClock.get(), grants.get(id, id, id, id)]);
      return { ...result, reminderBadge: reminderBadge(principal, Date.now(), stamp) };
    });
  };
}
