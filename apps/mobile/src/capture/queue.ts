import { capturePermission, visibleCapture } from "../policy/pending";
import { guardCommit } from "../storage/transaction";
import { canRetry, ConnectionError } from "../connection/errors";
import { captureInput, type CaptureInput } from "../reuse/capture";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../storage";

export type CaptureDestination = { kind: "inbox" | "target"; pageId: string | null };
export type Capture = {
  id: string;
  clientId: string;
  input: CaptureInput & { now: string };
  destination: CaptureDestination;
  state: "queued" | "dispatching" | "refused";
  reason: string | null;
  retryAt?: number;
};

export type Outcome = { kind: "applied" } | { kind: "refused"; reason: string | null } | { kind: "retry-later"; reason?: string; retryAfterMs?: number };
export interface CaptureSender {
  send(capture: Capture): Promise<Outcome>;
}

type Row = {
  id: string;
  client_id: string;
  destination_id: string | null;
  destination_kind: CaptureDestination["kind"];
  text: string;
  title: string | null;
  url: string | null;
  local_time: string;
  state: Capture["state"];
  reason: string | null;
  retry_at?: number;
};

const columns = ["id", "client_id", "destination_id", "destination_kind", "text", "title", "url", "local_time", "state", "reason"] as const;
const fields = columns.join(", ");
const maxAttempts = 8;
const maxBackoffMs = 60_000;
export const pendingCaptureWork = {
  owner: "R05",
  query: "SELECT 1 FROM capture_queue LIMIT 1",
  salvage: [{ table: "capture_queue", columns: [...columns] }],
};

export function captureFromRow(row: Row): Capture {
  return {
    id: row.id,
    clientId: row.client_id,
    destination: { kind: row.destination_kind, pageId: row.destination_id },
    input: { text: row.text, title: row.title ?? undefined, url: row.url ?? undefined, now: row.local_time },
    state: row.state,
    reason: row.reason,
    ...(row.retry_at ? { retryAt: row.retry_at } : {}),
  };
}

export function* readCaptures(tx: ReadTransaction, includeHeld = false): Task<Capture[]> {
  return (yield* tx.all<Row>(`SELECT ${fields}, retry_at FROM capture_queue ${includeHeld ? "" : "WHERE " + visibleCapture} ORDER BY sequence`)).map(captureFromRow);
}

export function* canCapture(tx: ReadTransaction): Task<boolean> {
  const [unlocked] = yield* tx.all("SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM sync_recovery)");
  return !!unlocked;
}

function localTime(date: Date) {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export class CaptureQueue {
  private sending?: Promise<number | undefined>;
  constructor(
    private readonly replica: Replica,
    private readonly active: () => boolean = () => true,
    private readonly now: () => number = Date.now,
  ) {}

  private allowed() {
    return this.active() && !this.replica.restoredFromBackup;
  }

  private write<T>(write: (tx: WriteTransaction) => Task<T>) {
    const allowed = () => this.allowed();
    return this.replica.write(function* (tx) {
      if (!allowed() || !(yield* canCapture(tx)) || !allowed()) throw new Error("Capture account is unavailable.");
      return yield* write(tx);
    });
  }

  async list() {
    if (!this.allowed()) return [];
    const replica = this.replica;
    const rows = await replica.readSnapshot(function* (tx) {
      if (!(yield* canCapture(tx))) return [];
      const rows = [];
      for (const capture of yield* readCaptures(tx)) {
        const permitted = yield* capturePermission(tx, replica, capture.id);
        rows.push({ capture, permitted });
      }
      return rows;
    });
    return this.allowed() ? rows.filter(({ permitted }) => permitted()).map(({ capture }) => capture) : [];
  }

  confirm(input: CaptureInput, id: string, date = new Date()) {
    const { text, title, url, now } = captureInput.parse({ ...input, now: localTime(date) });
    return this.write(function* (tx) {
      const [sidebar] = yield* tx.all<{ target: string | null }>(
        `SELECT frame ->> 'captureTargetPageId' AS target
         FROM sync_frames WHERE key = 'sidebar'`,
      );
      const destination: CaptureDestination = { kind: "target", pageId: sidebar?.target ?? null };
      yield* tx.run(
        { table: "capture_queue", key: id },
        `INSERT INTO capture_queue(id, client_id, destination_id, destination_kind, text, title, url, local_time)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET text = excluded.text, title = excluded.title, url = excluded.url
         WHERE capture_queue.state = 'queued' AND capture_queue.retry_count = 0 AND capture_queue.client_id = capture_queue.id AND ${visibleCapture}`,
        [id, id, destination.pageId, destination.kind, text, title || null, url || null, now!],
      );
    });
  }

  /** Older queue entries used a page UUID where the command wire needs a UUIDv7. */
  assignCommandId(capture: Capture, commandId: string) {
    return this.write(function* (tx) {
      const result = yield* tx.run(
        { table: "capture_queue", key: capture.id },
        "UPDATE capture_queue SET client_id = ? WHERE id = ? AND client_id = ? AND state = 'dispatching'",
        [commandId, capture.id, capture.clientId],
      );
      return result.changes > 0;
    });
  }

  private review(id: string, work: (tx: WriteTransaction) => Task<boolean>) {
    const replica = this.replica;
    return this.write(function* (tx) {
      const permitted = yield* capturePermission(tx, replica, id);
      if (!permitted()) return false;
      guardCommit(tx, () => {
        if (!permitted()) throw new Error("Capture account is unavailable.");
      });
      return yield* work(tx);
    });
  }

  edit(id: string, input: CaptureInput, retryId: string) {
    const { text, title, url } = captureInput.parse(input);
    return this.review(id, function* (tx) {
      const result = yield* tx.run(
        { table: "capture_queue", key: id },
        `UPDATE capture_queue SET text = ?, title = ?, url = ?, client_id = CASE WHEN state = 'refused' THEN ? ELSE client_id END,
         state = 'queued', reason = NULL, retry_count = 0, retry_at = 0 WHERE id = ? AND state <> 'dispatching'`,
        [text, title || null, url || null, retryId, id],
      );
      return result.changes > 0;
    });
  }

  delete(id: string) {
    return this.review(id, function* (tx) {
      const result = yield* tx.run({ table: "capture_queue", key: id }, "DELETE FROM capture_queue WHERE id = ? AND state <> 'dispatching'", [id]);
      return result.changes > 0;
    });
  }

  drain(sender: CaptureSender) {
    this.sending ??= this.sendInOrder(sender).finally(() => {
      this.sending = undefined;
    });
    return this.sending;
  }

  /** Returns the next eligible send time so the foreground owner can arm its retry timer. */
  private async sendInOrder(sender: CaptureSender): Promise<number | undefined> {
    while (this.allowed()) {
      const now = this.now();
      const replica = this.replica;
      const next = await this.write(function* (tx) {
        const [row] = yield* tx.all<Row & { retry_count: number; retry_at: number }>(
          `SELECT ${fields}, retry_count, retry_at FROM capture_queue WHERE state <> 'refused' AND ${visibleCapture} ORDER BY sequence LIMIT 1`,
        );
        if (!row || !(yield* capturePermission(tx, replica, row.id, true))()) return;
        if (row.retry_at > now) return { retryAt: row.retry_at };
        yield* tx.run({ table: "capture_queue", key: row.id }, "UPDATE capture_queue SET state = 'dispatching' WHERE id = ?", [row.id]);
        return { capture: captureFromRow({ ...row, state: "dispatching" }), retryCount: row.retry_count, uncertain: row.state === "dispatching" };
      });
      if (!next || !this.allowed()) return;
      if ("retryAt" in next) return next.retryAt;
      const { capture, retryCount } = next;
      let { uncertain } = next;
      let outcome: Outcome;
      try {
        outcome = await sender.send(capture);
      } catch (error) {
        if (error instanceof ConnectionError) {
          const reset = ["commands_reset", "mobile_generation_changed"].includes(error.details.serverCode ?? "");
          const retryable = canRetry(error) || reset || error.code === "cancelled";
          outcome = retryable ? { kind: "retry-later", retryAfterMs: error.details.retryAfterMs } : { kind: "refused", reason: null };
          uncertain ||= !reset && error.code !== "throttled" && error.details.delivery !== "unsent";
        } else {
          outcome = { kind: "retry-later" };
          uncertain = true;
        }
      }
      if (!this.allowed()) return;
      const answeredAt = this.now();
      const retryAt = await this.write(function* (tx) {
        if (outcome.kind === "applied") {
          yield* tx.run({ table: "capture_queue", key: capture.id }, "DELETE FROM capture_queue WHERE id = ?", [capture.id]);
        } else if (outcome.kind === "refused" || retryCount + 1 >= maxAttempts) {
          yield* tx.run({ table: "capture_queue", key: capture.id }, "UPDATE capture_queue SET state = 'refused', reason = ?, retry_at = 0 WHERE id = ?", [
            outcome.reason ?? null,
            capture.id,
          ]);
        } else {
          const backoff = Math.min(maxBackoffMs, 1_000 * 2 ** retryCount);
          const requested = Number.isFinite(outcome.retryAfterMs) ? Math.ceil(outcome.retryAfterMs!) : 0;
          const retryAt = Math.min(Number.MAX_SAFE_INTEGER, answeredAt + Math.max(backoff, requested));
          yield* tx.run(
            { table: "capture_queue", key: capture.id },
            "UPDATE capture_queue SET state = ?, reason = ?, retry_count = retry_count + 1, retry_at = ? WHERE id = ?",
            [uncertain ? "dispatching" : "queued", outcome.reason ?? null, retryAt, capture.id],
          );
          return retryAt;
        }
      });
      if (retryAt !== undefined) return retryAt;
    }
  }
}
