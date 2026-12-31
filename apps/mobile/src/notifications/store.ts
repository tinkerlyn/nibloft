import type { Replica } from "../storage/replica";
import type { PushState, StateStore } from "./enrollment";

/** Whoever has pushes about mentions or replies from before those about assigned items gets these, too, once. */
function withAssigned(state: PushState): PushState {
  if (state.defaults) return state;
  const wanted = state.categories.some((kind) => kind === "mention" || kind === "comment_reply");
  return { ...state, defaults: 1, categories: wanted ? [...state.categories.filter((kind) => kind !== "assigned"), "assigned"] : state.categories };
}

export function pushStore(replica: Replica): StateStore {
  return {
    async read() {
      const [row] = await replica.read<{ state: string }>("SELECT state FROM push_preferences WHERE singleton = 1");
      return row ? withAssigned(JSON.parse(row.state) as PushState) : { categories: [], defaults: 1 };
    },
    write: (state) =>
      replica.write(function* (tx) {
        yield* tx.run({ table: "push_preferences" }, "INSERT OR REPLACE INTO push_preferences VALUES (1, ?)", [JSON.stringify(state)]);
      }),
  };
}

export function deliveryLedger(replica: Replica) {
  const marker = "presented-reminder:";
  const claim = (key: string, expiresAt: number, now: number) =>
    replica.write(function* (tx) {
      yield* tx.run({ table: "push_deliveries" }, "DELETE FROM push_deliveries WHERE expires_at <= ?", [now]);
      const result = yield* tx.run({ table: "push_deliveries" }, "INSERT OR IGNORE INTO push_deliveries VALUES (?, ?)", [key, expiresAt]);
      return result.changes === 1;
    });
  return {
    seen: async (key: string, now: number) =>
      (await replica.read("SELECT 1 FROM push_deliveries WHERE event_key = ? AND expires_at > ?", [key, now])).length > 0,
    claim,
    async rememberReminder(id: string, occurredAt: number, expiresAt: number, now: number) {
      await claim(marker + id + ":" + occurredAt, expiresAt, now);
    },
    async presentedReminders(now: number) {
      const rows = await replica.read<{ event_key: string }>("SELECT event_key FROM push_deliveries WHERE event_key GLOB ? AND expires_at > ?", [
        marker + "*",
        now,
      ]);
      const result = new Map<string, number>();
      for (const { event_key } of rows) {
        const boundary = event_key.lastIndexOf(":");
        const id = event_key.slice(marker.length, boundary);
        const occurredAt = Number(event_key.slice(boundary + 1));
        result.set(id, Math.max(result.get(id) ?? -Infinity, occurredAt));
      }
      return result;
    },
  };
}

export function clearPushTables(replica: Replica) {
  return replica.write(function* (tx) {
    yield* tx.run({ table: "push_preferences" }, "DELETE FROM push_preferences");
    yield* tx.run({ table: "push_deliveries" }, "DELETE FROM push_deliveries");
  });
}
