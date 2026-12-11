import type { Replica } from "../storage";
import { readCatalogState } from "../sync/catalog";
import type { CommandContext } from "../sync/types";

const windowMs = 10 * 60_000;
const maxReads = 50;
const unavailableMs = 30 * 60_000;
type Attempt = { key: string; at: number; unavailable?: boolean };
const change = { table: "sidebar_revision_preload" };

export function reserveRevisionReads<T extends { key: string }>(replica: Replica, context: CommandContext, now: number, candidates: T[]) {
  return replica.write(function* (tx) {
    const catalog = yield* readCatalogState(tx);
    if (catalog?.session !== context.session || catalog.watermark.incarnation !== context.generation || catalog.reset) return [];
    const [recovery] = yield* tx.all("SELECT 1 FROM sync_recovery");
    if (recovery || replica.restoredFromBackup) return [];
    const [row] = yield* tx.all<{ observations: string; retry_at: number }>("SELECT observations, retry_at FROM sidebar_revision_preload WHERE session = ?", [
      context.session,
    ]);
    if (row && row.retry_at > now) return [];
    const attempts: Attempt[] = row ? JSON.parse(row.observations) : [];
    const history = attempts.filter(({ at, unavailable }) => at > now - (unavailable ? unavailableMs : windowMs));
    const remaining = maxReads - history.filter(({ at }) => at > now - windowMs).length;
    if (remaining <= 0) return [];
    const blocked = new Set(history.map(({ key }) => key));
    const selected = candidates.filter(({ key }) => !blocked.has(key)).slice(0, remaining);
    if (!selected.length) return [];
    yield* tx.run(change, "INSERT OR REPLACE INTO sidebar_revision_preload VALUES (1, ?, ?, 0)", [
      context.session,
      JSON.stringify([...history, ...selected.map(({ key }) => ({ key, at: now }))]),
    ]);
    return selected;
  });
}

export async function finishRevisionReads(replica: Replica, session: string, now: number, unavailable: ReadonlySet<string>, retryAt: number) {
  if (!unavailable.size && !retryAt) return;
  await replica.write(function* (tx) {
    const [row] = yield* tx.all<{ observations: string }>("SELECT observations FROM sidebar_revision_preload WHERE session = ?", [session]);
    if (!row) return;
    const attempts: Attempt[] = JSON.parse(row.observations);
    for (const attempt of attempts) {
      if (attempt.at === now && unavailable.has(attempt.key)) attempt.unavailable = true;
    }
    yield* tx.run(change, "UPDATE sidebar_revision_preload SET observations = ?, retry_at = max(retry_at, ?) WHERE session = ?", [
      JSON.stringify(attempts),
      retryAt,
      session,
    ]);
  });
}
