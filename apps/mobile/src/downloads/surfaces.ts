import { mobileApiPrefix, type ConnectionClient } from "../connection/client";
import { ConnectionError } from "../connection/errors";
import type { AccountIdentity } from "../connection/types";
import { inkGrant } from "../ink/sync/cache";
import { sameEpoch } from "../ink/sync/snapshot";
import { SURFACE_LIMITS, type SurfaceManifest, type SurfacePageType } from "../reuse/surface";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../storage";
import { guardCommit } from "../storage/transaction";
import { maxStage, surfaceSnapshot, type ItemRow, type SurfaceRead } from "./surfaceSnapshot";
import { bodyBeforeSend, DownloadFailure, type BodyDownloader } from "./wire";

type Snapshot = Awaited<ReturnType<typeof surfaceSnapshot>>;
type Base = { head: string | undefined; cursors: Snapshot["cursors"]; items: ItemRow[] };
function* grant(tx: ReadTransaction, id: string, generation: string, kind: SurfacePageType, identity: AccountIdentity) {
  const current = yield* inkGrant(tx, id);
  if (
    !current ||
    current.generation !== generation ||
    current.type !== kind ||
    !(yield* tx.all(
      `SELECT 1 FROM replica_metadata WHERE canonical_origin=? AND instance_id=? AND account_id=?
    AND NOT EXISTS(SELECT 1 FROM sync_recovery)`,
      [identity.issuer, identity.instanceId, identity.userId],
    )).length
  )
    throw new DownloadFailure("body_unavailable");
  return current;
}

// A foreground ack changes confirmed items without changing the last pull's
// head, ETag or cursor. Compare the projection, including same-rev payloads.
function* confirmed(tx: ReadTransaction, id: string): Task<Base> {
  const [size] = yield* tx.all<{ bytes: number }>(
    `SELECT coalesce(sum(length(CAST(payload AS BLOB))+length(id)+length(scope_id)+length(ord)+length(type)+8),0) AS bytes
    FROM surface_ink_items WHERE page_id=?`,
    [id],
  );
  if (size!.bytes > maxStage) throw new DownloadFailure("integrity");
  const [head] = yield* tx.all<{ manifest: string }>("SELECT manifest FROM surface_ink_heads WHERE page_id=?", [id]);
  const cursors = yield* tx.all<Snapshot["cursors"][number]>(
    "SELECT scope_id,cursor,incarnation,generation FROM surface_ink_cursors WHERE page_id=? ORDER BY scope_id",
    [id],
  );
  const items = yield* tx.all<ItemRow>("SELECT id,scope_id,type,ord,rev,payload FROM surface_ink_items WHERE page_id=? ORDER BY id", [id]);
  return { head: head?.manifest, cursors, items };
}

const sameItem = (a: ItemRow, b: ItemRow | undefined) =>
  !!b && a.id === b.id && a.scope_id === b.scope_id && a.type === b.type && a.ord === b.ord && a.rev === b.rev && a.payload === b.payload;

function* publish(tx: WriteTransaction, previous: Base, snapshot: Snapshot, canReplaceSurface?: () => boolean) {
  const { manifest, head, etag, items, cursors } = snapshot;
  const { pageId: id, epoch } = manifest;
  const current = yield* confirmed(tx, id);
  const old = current.head ? (JSON.parse(current.head) as SurfaceManifest) : undefined;
  const same = old && sameEpoch(old.epoch, epoch);
  const matchingItems = current.items.length === items.size && current.items.every((row) => sameItem(row, items.get(row.id)));
  const identical = current.head === head && matchingItems;
  const currentCursors = new Map(current.cursors.map((c) => [c.scope_id, c]));
  const complete =
    identical &&
    current.cursors.length === cursors.length &&
    cursors.every((c) => {
      const row = currentCursors.get(c.scope_id);
      return row && sameEpoch(row, c) && row.cursor === c.cursor;
    });
  const [work] = yield* tx.all<{ mismatch: number }>(
    `SELECT max(frozen IS NOT NULL AND
    (frozen->>'incarnation' IS NOT ? OR frozen->>'generation' IS NOT ?)) AS mismatch
    FROM surface_ink_ops WHERE page_id=? HAVING count(*)>0`,
    [epoch.incarnation, epoch.generation, id],
  );
  // Old queued, frozen and failed gestures have no independent proof of a
  // safe new base. Do not attach them to a first head or change their view.
  if (work && (!complete || work.mismatch)) throw new DownloadFailure("body_unavailable");
  if (complete) return;
  // An unchanged sheet may have an older (but still valid) foreground
  // cursor. Identical confirmed content can adopt our completed checkpoints.
  if (
    !identical &&
    (current.head !== previous.head ||
      JSON.stringify(current.cursors) !== JSON.stringify(previous.cursors) ||
      current.items.length !== previous.items.length ||
      current.items.some((row, i) => !sameItem(row, previous.items[i])))
  )
    throw new DownloadFailure("integrity");
  if (
    old &&
    (old.pageId !== id || old.pageType !== manifest.pageType || old.epoch.incarnation !== epoch.incarnation || old.epoch.generation > epoch.generation)
  )
    throw new DownloadFailure("body_unavailable");
  if (old && !same && canReplaceSurface) {
    // A native channel can still journal against the old epoch after its
    // view closes. Keep that target until the channel and its writes drain.
    const check = (): undefined => {
      if (!canReplaceSurface()) throw new DownloadFailure("body_unavailable");
    };
    check();
    guardCommit(tx, check);
  }
  if (same) {
    if (
      old.seq > manifest.seq ||
      current.cursors.some((c) => !sameEpoch(c, epoch) || c.cursor > manifest.seq) ||
      current.items.some((row) => (items.get(row.id)?.rev ?? row.rev) < row.rev)
    )
      throw new DownloadFailure("integrity");
    // A retry can start *after* an acknowledgement, while the last pull's
    // head and cursor still precede it. A response at that same head cannot
    // undo the acknowledgement. Allow repair of an interrupted first pull.
    if (old.seq === manifest.seq) {
      const live = old.scopes.filter((scope) => scope.deletedAt === null);
      if (
        JSON.stringify(live) !== JSON.stringify(manifest.scopes.filter((scope) => scope.deletedAt === null)) ||
        (!matchingItems && live.every((scope) => (currentCursors.get(scope.id)?.cursor ?? -1) >= scope.itemSeq))
      )
        throw new DownloadFailure("integrity");
    }
  }

  yield* tx.run({ table: "surface_ink_items", key: id }, "DELETE FROM surface_ink_items WHERE page_id=?", [id]);
  yield* tx.run({ table: "surface_ink_cursors", key: id }, "DELETE FROM surface_ink_cursors WHERE page_id=?", [id]);
  for (const row of items.values())
    yield* tx.run(
      { table: "surface_ink_items", key: row.id },
      "INSERT INTO surface_ink_items(page_id,id,scope_id,type,ord,rev,payload) VALUES(?,?,?,?,?,?,?)",
      [id, row.id, row.scope_id, row.type, row.ord, row.rev, row.payload],
    );
  for (const c of cursors)
    yield* tx.run(
      { table: "surface_ink_cursors", key: id + ":" + c.scope_id },
      "INSERT INTO surface_ink_cursors(page_id,scope_id,cursor,incarnation,generation) VALUES(?,?,?,?,?)",
      [id, c.scope_id, c.cursor, c.incarnation, c.generation],
    );
  yield* tx.run({ table: "surface_ink_heads", key: "download:" + id }, "INSERT OR REPLACE INTO surface_ink_heads(page_id,manifest,etag) VALUES(?,?,?)", [
    id,
    head,
    etag,
  ]);
}

// A notebook can have 500 sheets. Restarting at sheet one after the
// server's 120th read every minute could prevent it from ever finishing.
function waitForWindow(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      reject(new DownloadFailure("body_unavailable"));
    }
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
}

export function surfaceDownloaders(
  replica: Replica,
  connection: Pick<ConnectionClient, "pinAccount" | "getSnapshot">,
  identity: AccountIdentity,
): BodyDownloader[] {
  return (["notebook", "whiteboard"] as const).map((kind): BodyDownloader => ({
    kind,
    async fetch(input) {
      const { pageId: id, generation, signal } = input;
      const check = (): undefined => {
        if (
          signal.aborted ||
          replica.restoredFromBackup ||
          !connection
            .getSnapshot()
            .profiles.some(
              ({ profile }) =>
                profile.issuer === identity.issuer && profile.instanceId === identity.instanceId && profile.descriptor.operations.surfaces?.read === true,
            )
        )
          throw new DownloadFailure("body_unavailable");
      };
      check();
      const { authority, previous } = await replica.readSnapshot(
        function* (tx) {
          return { authority: yield* grant(tx, id, generation, kind, identity), previous: yield* confirmed(tx, id) };
        },
        { signal },
      );
      function* validate(tx: ReadTransaction) {
        const current = yield* grant(tx, id, generation, kind, identity);
        if (JSON.stringify(current) !== JSON.stringify(authority)) throw new DownloadFailure("body_unavailable");
        return check;
      }
      const account = await connection.pinAccount(identity);
      const beforeSend = bodyBeforeSend(
        input,
        Object.assign(() => replica.prepareDispatch(validate), { checkAtDispatch: check }),
      );
      let windows = 0;
      const read: SurfaceRead = async <T>(suffix: string) => {
        for (;;) {
          check();
          try {
            const response = await account.request<T>(mobileApiPrefix + "/surfaces/" + encodeURIComponent(id) + suffix, {
              signal,
              beforeSend,
              maxResponseBytes: SURFACE_LIMITS.readPageBytes,
            });
            check();
            if (response.status !== 200 || response.notModified || !response.data) throw new DownloadFailure("integrity");
            return { data: response.data, etag: response.etag ?? null };
          } catch (error) {
            const ms = error instanceof ConnectionError && error.code === "throttled" ? error.details.retryAfterMs : undefined;
            if (!ms || ms < 1 || ms > 60000 || ++windows > 10) throw error;
            await waitForWindow(ms, signal);
          }
        }
      };
      const snapshot = await surfaceSnapshot(read, kind, id, generation);
      const { manifest } = snapshot;
      const source = authority.source;
      const sourceBytes = source ? new TextEncoder().encode(id + source).length : 0;
      return {
        version: `surface:${manifest.epoch.generation}:${manifest.seq}`,
        bytes: Uint8Array.of(1),
        dependencies: [],
        requiredAssets: [],
        stage: {
          bytes: snapshot.bytes + sourceBytes,
          *publish(tx) {
            check();
            guardCommit(tx, check);
            yield* validate(tx);
            yield* publish(tx, previous, snapshot, input.canReplaceSurface);
            if (source) yield* tx.run({ table: "ink_sources", key: id }, "INSERT OR IGNORE INTO ink_sources(page_id,database_id) VALUES(?,?)", [id, source]);
          },
        },
      };
    },
    verify: (body) =>
      !!body.stage &&
      body.stage.bytes > 0 &&
      body.stage.bytes <= maxStage &&
      /^surface:[1-9]\d*:[1-9]\d*$/.test(body.version) &&
      body.bytes.length === 1 &&
      body.bytes[0] === 1 &&
      !body.dependencies.length &&
      !body.requiredAssets.length,
    bytes: (body) => body.bytes.byteLength,
  }));
}
