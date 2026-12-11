import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const pageIdMigration = "0034_s19_retired_page_ids";

/** Copies the migrations that a server had just before permanent page ID reservations. */
export function writeLegacyPageIdMigrations(dir: string) {
  fs.cpSync(fileURLToPath(new URL("../../migrations", import.meta.url)), dir, { recursive: true });
  const journal = path.join(dir, "mobile/journal.json");
  const entries = JSON.parse(fs.readFileSync(journal, "utf8")) as string[];
  fs.writeFileSync(journal, JSON.stringify(entries.filter((entry) => entry !== pageIdMigration)));
  fs.rmSync(path.join(dir, "mobile", pageIdMigration + ".sql"));
  fs.rmSync(path.join(dir, "mobile", pageIdMigration + ".json"));
}
