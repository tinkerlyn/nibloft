import { MOBILE_CATALOG_MAX_LIMIT, type MobileCommandOutcome } from "../reuse/contracts";
import { canEditPageTitle } from "../reuse/sidebar";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../storage";
import { readCatalogState, readFrames } from "../sync/catalog";
import { equalValue } from "../sync/editValues";
import type { CommandContext, CompleteChanges, PageFrame, RevisionObservation, SyncTransport } from "../sync/types";
import { ConnectionError } from "../connection/errors";
import { lifecycleKey } from "./commands";
import { finishRevisionReads, reserveRevisionReads } from "./preloadBudget";

export function* readRevision(tx: ReadTransaction, key: string): Task<RevisionObservation | undefined> {
  const [row] = yield* tx.all<{ observation: string }>(
    `SELECT observation FROM sidebar_revisions AS revisions JOIN sync_catalog AS catalog
       ON revisions.session = catalog.session AND revisions.generation = json_extract(catalog.watermark, '$.incarnation')
     WHERE revisions.page_id = ? AND catalog.reset IS NULL`,
    [key],
  );
  if (row) return JSON.parse(row.observation) as RevisionObservation;
}

export function* saveRevision(tx: WriteTransaction, key: string, observation: RevisionObservation): Task<void> {
  yield* tx.run(
    { table: "sidebar_revisions", key },
    `INSERT OR REPLACE INTO sidebar_revisions (page_id, session, generation, observation)
     SELECT ?, session, ?, ? FROM sync_catalog
     WHERE session = ? AND json_extract(watermark, '$.incarnation') = ? AND reset IS NULL`,
    [key, observation.generation, JSON.stringify(observation), observation.session, observation.generation],
  );
}

function location(page: PageFrame) {
  return { workspaceId: page.workspaceId, parentId: page.parentId, position: page.position };
}

export function* saveDeltaRevisions(tx: WriteTransaction, batch: CompleteChanges, session: string): Task<void> {
  const context = { session, generation: batch.watermark.incarnation };
  for (const change of batch.changes) {
    if (change.type !== "upsert" || change.entry.type !== "page" || !change.revisions) continue;
    const { entry, revisions } = change;
    const savedLocation =
      entry.locked && entry.role === "full" && !revisions.location ? (yield* readRevision(tx, entry.id))?.target.fields.location : undefined;
    const locationField = revisions.location
      ? { value: location(entry), revision: revisions.location }
      : savedLocation && equalValue(savedLocation.value, location(entry))
        ? savedLocation
        : undefined;
    if (!revisions.title && !revisions.icon && !locationField) continue;
    yield* saveRevision(tx, entry.id, {
      ...context,
      editVersion: entry.editVersion,
      target: {
        id: entry.id,
        fields: {
          ...(revisions.title && { title: { value: entry.title, revision: revisions.title } }),
          ...(revisions.icon && { icon: { value: entry.icon, revision: revisions.icon } }),
          ...(locationField && { location: locationField }),
        },
      },
    });
  }
}

function* hasLifecycleTarget(tx: ReadTransaction, id: string, expected: number | null): Task<boolean> {
  const [row] =
    expected === null
      ? yield* tx.all("SELECT 1 FROM sync_frames WHERE key = ? AND json_extract(frame, '$.role') = 'full'", ["page:" + id])
      : yield* tx.all(
          `SELECT 1 FROM sync_frames, json_each(frame, '$.trash.pages') AS entry
       WHERE sync_frames.key = 'sidebar' AND json_extract(entry.value, '$.id') = ? AND json_extract(entry.value, '$.deletedAt') = ?`,
          [id, new Date(expected).toISOString()],
        );
  return !!row;
}

export async function readLifecycleRevision(replica: Replica, id: string, expected: number | null) {
  return replica.readSnapshot(function* (tx) {
    const observation = yield* readRevision(tx, lifecycleKey(id));
    if (observation?.target.fields.lifecycle?.value === expected && (yield* hasLifecycleTarget(tx, id, expected))) return observation;
  });
}

/** Fetch signed lifecycle observations before the iPad needs to work offline. */
export async function readRemoteLifecycle(transport: SyncTransport, context: CommandContext, id: string, expected: number | null) {
  const target = await transport.revisions(id, context.session, "lifecycle");
  if (target.incarnation !== context.generation || target.id !== id || target.fields.lifecycle?.value !== expected) return;
  return { ...context, target };
}

export async function rememberLifecycle(replica: Replica, observation: RevisionObservation, expected: number | null) {
  await replica.write(function* (tx) {
    if (yield* hasLifecycleTarget(tx, observation.target.id, expected)) {
      yield* saveRevision(tx, lifecycleKey(observation.target.id), observation);
    }
  });
}

type PreloadTarget = { key: string; id: string; field: "location"; page: PageFrame } | { key: string; id: string; field: "lifecycle"; expected: number | null };

export async function primePageActionRevisions(
  replica: Replica,
  transport: SyncTransport,
  session: string,
  active: () => boolean,
  now: number,
  preferred: string[],
) {
  const { catalog, frames, saved } = await replica.readSnapshot(function* (tx) {
    const frames = yield* readFrames(tx);
    const rows = yield* tx.all<{ page_id: string; observation: string }>(
      `SELECT page_id, observation FROM sidebar_revisions AS revisions JOIN sync_catalog AS catalog
       ON revisions.session = catalog.session AND revisions.generation = json_extract(catalog.watermark, '$.incarnation')
       WHERE catalog.reset IS NULL`,
    );
    return {
      catalog: yield* readCatalogState(tx),
      frames,
      saved: new Map(rows.map(({ page_id, observation }) => [page_id, JSON.parse(observation) as RevisionObservation])),
    };
  });
  const sidebar = frames.find((entry) => entry.type === "sidebar");
  if (!active() || catalog?.session !== session || catalog.reset || !sidebar?.trash) return;
  const context = { session, generation: catalog.watermark.incarnation };
  const pages = frames.filter((entry): entry is PageFrame => entry.type === "page");
  const targets = pages.filter((page) => canEditPageTitle(page) && (page.editVersion === undefined || saved.get(page.id)?.editVersion !== page.editVersion));
  for (let offset = 0; offset < targets.length && active() && transport.catalogRevisions; offset += MOBILE_CATALOG_MAX_LIMIT) {
    const chunk = targets.slice(offset, offset + MOBILE_CATALOG_MAX_LIMIT);
    const requested = new Map(chunk.map((page) => [page.id, page]));
    const reply = await transport.catalogRevisions(
      chunk.map(({ id }) => id),
      session,
    );
    if (!active() || reply.incarnation !== context.generation) return;
    await replica.write(function* (tx) {
      for (const { id, fields } of reply.pages) {
        const page = requested.get(id);
        if (!page) continue;
        if (fields.lifecycle?.value === null && page.role === "full" && id !== sidebar.homePageId) {
          const observation = { ...context, target: { id, fields: { lifecycle: fields.lifecycle } } };
          yield* saveRevision(tx, lifecycleKey(id), observation);
          saved.set(lifecycleKey(id), observation);
        }
        if (fields.title?.value !== page.title || fields.icon?.value !== page.icon || (fields.location && !equalValue(fields.location.value, location(page))))
          continue;
        yield* saveRevision(tx, id, { ...context, editVersion: page.editVersion, target: { id, fields } });
      }
    });
  }

  const supportsLifecycle = transport.supportsSidebarCommands?.();
  const recent = frames
    .filter((entry) => entry.type === "recent")
    .sort((a, b) => a.order - b.order)
    .map(({ pageId }) => pageId);
  const priority = new Map([...new Set([...preferred, ...recent])].map((id, rank) => [id, rank]));
  const candidates: PreloadTarget[] = [];
  if (supportsLifecycle) {
    for (const page of sidebar.trash.pages) {
      const expected = Date.parse(page.deletedAt);
      if (saved.get(lifecycleKey(page.id))?.target.fields.lifecycle?.value !== expected) {
        candidates.push({ key: "trash:" + page.id, id: page.id, field: "lifecycle", expected });
      }
    }
  }
  for (const page of pages) {
    if (page.role !== "full" || page.id === sidebar.homePageId) continue;
    if (supportsLifecycle && saved.get(lifecycleKey(page.id))?.target.fields.lifecycle?.value !== null) {
      candidates.push({ key: "live:" + page.id, id: page.id, field: "lifecycle", expected: null });
    }
    if (page.locked && page.kind !== "row") {
      const observation = saved.get(page.id);
      if (observation?.editVersion !== page.editVersion || !equalValue(observation?.target.fields.location?.value, location(page))) {
        candidates.push({ key: "location:" + page.id, id: page.id, field: "location", page });
      }
    }
  }
  const visible = new Set(pages.filter(({ tree }) => tree && !tree.parentId).map(({ id }) => id));
  const rank = ({ key, id }: PreloadTarget) => priority.get(id) ?? priority.size + (key.startsWith("trash:") ? 0 : visible.has(id) ? 1 : 2);
  candidates.sort((a, b) => rank(a) - rank(b));
  if (!active() || !candidates.length) return;
  const selected = await reserveRevisionReads(replica, context, now, candidates);
  const unavailable = new Set<string>();
  let retryAt = 0;
  try {
    for (let offset = 0; offset < selected.length && active(); offset += 5) {
      const results = await Promise.allSettled(
        selected.slice(offset, offset + 5).map(async (item) => {
          try {
            if (item.field === "lifecycle") {
              const observation = await readRemoteLifecycle(transport, context, item.id, item.expected);
              if (!observation) unavailable.add(item.key);
              else if (active()) await rememberLifecycle(replica, observation, item.expected);
            } else {
              const target = await transport.revisions(item.id, session, "location");
              if (target.incarnation !== context.generation || target.id !== item.id || !equalValue(target.fields.location?.value, location(item.page))) {
                unavailable.add(item.key);
              } else if (active()) {
                await replica.write((tx) => saveRevision(tx, item.id, { ...context, editVersion: item.page.editVersion, target }));
              }
            }
          } catch (error) {
            if (error instanceof ConnectionError && error.details.status === 404) unavailable.add(item.key);
            else throw error;
          }
        }),
      );
      const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
      for (const error of errors) {
        if (error instanceof ConnectionError && error.code === "throttled") retryAt = Math.max(retryAt, now + (error.details.retryAfterMs ?? 60_000));
      }
      if (errors.length) break;
    }
  } finally {
    await finishRevisionReads(replica, session, now, unavailable, retryAt);
  }
}

export function* pruneTrashRevisions(tx: WriteTransaction): Task<void> {
  yield* tx.run(
    { table: "sidebar_revisions" },
    `DELETE FROM sidebar_revisions
    WHERE page_id LIKE 'lifecycle:%'
      AND NOT EXISTS (SELECT 1 FROM sync_frames WHERE key = 'page:' || substr(page_id, 11))
      AND NOT EXISTS (
        SELECT 1 FROM sync_frames, json_each(frame, '$.trash.pages') AS entry
        WHERE sync_frames.key = 'sidebar' AND json_extract(entry.value, '$.id') = substr(page_id, 11)
      )`,
  );
}

export function* saveLifecycleReceipt(tx: WriteTransaction, id: string, context: CommandContext, outcome: MobileCommandOutcome): Task<void> {
  const target = outcome.outcome === "applied" ? outcome.target : outcome.outcome === "conflicted" ? outcome.current : undefined;
  if (target?.id === id && target.fields.lifecycle) {
    yield* saveRevision(tx, lifecycleKey(id), { ...context, target });
  }
}
