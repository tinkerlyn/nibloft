import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const mobile = fileURLToPath(new URL("../migrations/mobile", import.meta.url));

/** Device migrations with triggers on what a later main migration makes: the end of that migration's tag. */
const NEEDS: Record<string, string> = {
  "0037_s21_presentation_document": "_database_presentations",
  "0039_s23_notices": "_comment_reactions",
  "0040_s24_comment_reactions": "_comment_reactions",
  "0041_s25_push_kinds": "_watching_and_notices",
  "0042_s26_project_journal": "_access_columns",
};

/**
 * Adds the device migrations to the migration folder of an older server, for tests that upgrade from one: all but those
 * that need what that server doesn't have yet. `entries`: its main migrations.
 */
export function addMobileMigrations(folder: string, entries: { tag: string }[]) {
  const target = path.join(folder, "mobile");
  const left = Object.keys(NEEDS).filter((tag) => !entries.some((entry) => entry.tag.endsWith(NEEDS[tag]!)));
  fs.mkdirSync(target);
  for (const name of fs.readdirSync(mobile))
    if (name !== "journal.json" && !left.includes(path.parse(name).name)) fs.symlinkSync(path.join(mobile, name), path.join(target, name));
  const journal = JSON.parse(fs.readFileSync(path.join(mobile, "journal.json"), "utf8")) as string[];
  fs.writeFileSync(path.join(target, "journal.json"), JSON.stringify(journal.filter((tag) => !left.includes(tag))));
}
