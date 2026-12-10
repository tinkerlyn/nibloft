import type Database from "better-sqlite3";

export function personalSequence(sqlite: Database.Database): string | undefined {
  if (!sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'mobile_personal_clock'").get()) return;
  return sqlite.prepare<[], string>("SELECT CAST(seq AS TEXT) FROM mobile_personal_clock WHERE id = 1").pluck().get();
}
