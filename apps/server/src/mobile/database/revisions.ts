import type { Db } from "../../db/index.js";
import { catalogClockQuery, type CatalogClock } from "../changes/generation.js";

export function databaseRevisions(sqlite: Db["$client"]) {
  const clock = sqlite.prepare<[], CatalogClock>(catalogClockQuery);
  const position = sqlite.prepare<[], { seq: string; people: string; plugins: string }>(
    "SELECT CAST(seq AS TEXT) AS seq, CAST(people_seq AS TEXT) AS people, CAST(plugins_seq AS TEXT) AS plugins FROM mobile_database_clock WHERE id = 1",
  );
  const version = sqlite.prepare<[string], string>("SELECT CAST(seq AS TEXT) FROM mobile_database_revisions WHERE database_id = ?").pluck();
  return {
    clock: () => clock.get()!,
    position: () => position.get()!,
    version: (id: string) => version.get(id) ?? "0",
  };
}
