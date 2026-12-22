import { atLeast, type PageDetail } from "@nibloft/shared";
import { randomId } from "./browser";

export const ROW_PATH = /^\/databases\/([^/?#]+)\/rows\/([^/?#]+)$/;
export const PAGE_PATH = /^\/pages\/([^/?#]+)$/;

export function queuedPageId(path: string) {
  return PAGE_PATH.exec(path)?.[1] ?? ROW_PATH.exec(path)?.[2];
}

export interface QueuedRefusal {
  code: string;
  retryAt?: number;
}

export interface QueuedChange {
  id: string;
  path: string;
  method: "PATCH";
  body: Record<string, unknown>;
  pluginId?: string;
  refusal?: QueuedRefusal;
}

export interface Journal {
  changes: QueuedChange[];
  heldPages: string[];
  sessionStamp?: string;
}

export const LEGACY_QUEUE_KEY = "nibloft-offline-queue";
// localStorage is origin-scoped. The additional key isolates accounts on the same instance.
const ACCOUNT_PREFIX = `${LEGACY_QUEUE_KEY}:`;
const keyFor = (owner: string) => `${ACCOUNT_PREFIX}${encodeURIComponent(owner)}`;
export const isJournalKey = (key: string | null) => key === null || key === LEGACY_QUEUE_KEY || key.startsWith(ACCOUNT_PREFIX);
export const EMPTY_JOURNAL: Journal = { changes: [], heldPages: [] };
const inMemory = new Map<string, { raw: string | null; journal: Journal }>();

export function readJournal(owner: string): Journal {
  const previous = inMemory.get(owner);
  try {
    const raw = localStorage.getItem(keyFor(owner));
    if (previous?.raw === raw) return previous.journal;
    const journal = raw ? (JSON.parse(raw) as Journal) : EMPTY_JOURNAL;
    if (!Array.isArray(journal?.changes) || !Array.isArray(journal.heldPages)) return previous?.journal ?? EMPTY_JOURNAL;
    if (previous && journal !== EMPTY_JOURNAL) {
      const existing = new Map(previous.journal.changes.map((change) => [change.id, change]));
      journal.changes = journal.changes.map((change) => existing.get(change.id) ?? change);
    }
    inMemory.set(owner, { raw, journal });
    return journal;
  } catch {
    return previous?.journal ?? EMPTY_JOURNAL;
  }
}

export function saveJournal(owner: string, journal: Journal) {
  const raw = JSON.stringify(journal);
  try {
    localStorage.setItem(keyFor(owner), raw);
    inMemory.set(owner, { raw, journal });
  } catch {
    // Preserve the draft and enforce its hold in this tab if storage is unavailable.
    inMemory.set(owner, { raw: inMemory.get(owner)?.raw ?? null, journal });
  }
}

/** The old unscoped queue is migrated only to the account that already owned offline data. */
export function migrateJournal(owner: string) {
  try {
    const raw = localStorage.getItem(LEGACY_QUEUE_KEY);
    if (!raw) return;
    if (localStorage.getItem(keyFor(owner)) === null) {
      const changes = JSON.parse(raw) as Omit<QueuedChange, "id">[];
      if (!Array.isArray(changes)) return;
      saveJournal(owner, { changes: changes.map((change) => ({ ...change, id: randomId() })), heldPages: [] });
    }
    if (localStorage.getItem(keyFor(owner)) !== null) localStorage.removeItem(LEGACY_QUEUE_KEY);
  } catch {
    // Leave the previous copy in place if migration cannot finish.
  }
}

export function isHeld(journal: Journal, path: string) {
  const pageId = queuedPageId(path);
  return pageId !== undefined && journal.heldPages.includes(pageId);
}

/** A principal can edit a row at its old URL only while the row still belongs to that database. */
export async function checkQueuedAccess(id: string, changes: QueuedChange[], livePage?: PageDetail): Promise<"editable" | "held" | "expired"> {
  try {
    let page = livePage;
    if (!page) {
      const response = await fetch(`/api/pages/${encodeURIComponent(id)}?offline-access=1`, {
        credentials: "same-origin",
        cache: "no-store",
        signal: AbortSignal.timeout(4_000),
      });
      if (response.headers.has("x-nibloft-offline")) return "held";
      if (response.status === 401) return "expired";
      if (!response.ok) return "held";
      ({ page } = (await response.json()) as { page?: PageDetail });
    }
    if (page?.id !== id || !atLeast(page.role, "editor")) return "held";
    if (typeof page.locked !== "boolean") return "held";
    for (const { path, body } of changes) {
      const row = ROW_PATH.exec(path);
      if (row && (page.kind !== "row" || page.parentId !== row[1] || page.locked)) return "held";
      if (!row && page.locked && body.locked !== false && ["title", "icon", "description", "cover", "coverPosition"].some((key) => key in body)) {
        return "held";
      }
    }
    return "editable";
  } catch {
    return "held";
  }
}
