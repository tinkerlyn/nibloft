import type { Replica } from "../storage/replica";
import type { PushState, StateStore } from "./enrollment";

export function pushStore(replica: Replica): StateStore {
  return {
    async read() {
      const [row] = await replica.read<{ state: string }>("SELECT state FROM push_preferences WHERE singleton = 1");
      return row ? (JSON.parse(row.state) as PushState) : { categories: [] };
    },
    write: (state) =>
      replica.write(function* (tx) {
        yield* tx.run({ table: "push_preferences" }, "INSERT OR REPLACE INTO push_preferences VALUES (1, ?)", [JSON.stringify(state)]);
      }),
  };
}

export function deliveryLedger(replica: Replica) {
  return {
    seen: async (key: string, now: number) =>
      (await replica.read("SELECT 1 FROM push_deliveries WHERE event_key = ? AND expires_at > ?", [key, now])).length > 0,
    claim: (key: string, expiresAt: number, now: number) =>
      replica.write(function* (tx) {
        yield* tx.run({ table: "push_deliveries" }, "DELETE FROM push_deliveries WHERE expires_at <= ?", [now]);
        const result = yield* tx.run({ table: "push_deliveries" }, "INSERT OR IGNORE INTO push_deliveries VALUES (?, ?)", [key, expiresAt]);
        return result.changes === 1;
      }),
  };
}

export function clearPushTables(replica: Replica) {
  return replica.write(function* (tx) {
    yield* tx.run({ table: "push_preferences" }, "DELETE FROM push_preferences");
    yield* tx.run({ table: "push_deliveries" }, "DELETE FROM push_deliveries");
  });
}
