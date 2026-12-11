import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { z } from "zod";

const migrationTag = /^(\d{4})(?:\.([0-9]{2}))?_([as]\d{2}[a-z]?)_[a-z0-9_]+$/;
const migrationRecord = z.strictObject({
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  dependsOn: z.array(z.string().regex(migrationTag)).default([]),
});

interface MigrationOptions {
  strict?: boolean;
  warn?: (message: string) => void;
}

const slotNumber = (tag: RegExpExecArray) => Number(tag[1]) * 100 + Number(tag[2] ?? 0);

export function readMobileMigrationJournal(dir: string): string[] {
  const journal: unknown = JSON.parse(fs.readFileSync(path.join(dir, "journal.json"), "utf8"));
  if (!Array.isArray(journal)) throw new Error("Expected an array in the mobile migration journal.");

  let previousId = 0;
  for (const tag of journal) {
    const match = typeof tag === "string" && migrationTag.exec(tag);
    if (!match || match[2]) throw new Error(`Invalid primary mobile migration tag: ${tag}`);
    const id = Number(match[1]);
    if (id <= previousId) throw new Error(`Duplicate or out-of-order mobile migration ID: ${tag}`);
    previousId = id;
  }
  return journal;
}

function readMigrations(dir: string, report: (message: string) => void) {
  const journal = readMobileMigrationJournal(dir);
  const allocations = new Map(journal.map((tag) => [tag.slice(0, 4), tag]));
  const slots = new Map<number, string>();
  for (const file of fs.readdirSync(dir).filter((file) => file.endsWith(".sql"))) {
    const tag = file.slice(0, -4);
    const match = migrationTag.exec(tag);
    const primary = match && allocations.get(match[1]!);
    const assigned = match && primary && (match[2] ? match[2] !== "00" && primary.startsWith(`${match[1]}_${match[3]}_`) : tag === primary);
    if (!assigned || (match[2] && !fs.existsSync(path.join(dir, `${tag}.json`)))) {
      report(`Ignoring unallocated mobile migration: ${file}`);
      continue;
    }
    const slot = slotNumber(match);
    if (slots.has(slot)) throw new Error(`Duplicate mobile migration slot: ${slots.get(slot)} and ${tag}`);
    slots.set(slot, tag);
  }

  return [...slots.entries()]
    .sort(([a], [b]) => a - b)
    .map(([slot, tag]) => {
      const record = migrationRecord.parse(JSON.parse(fs.readFileSync(path.join(dir, `${tag}.json`), "utf8")));
      const bytes = fs.readFileSync(path.join(dir, `${tag}.sql`));
      const checksum = createHash("sha256").update(bytes).digest("hex");
      if (checksum !== record.sha256) report(`Mobile migration ${tag} differs from its checked-in checksum.`);
      return { slot, tag, checksum, releaseChecksum: record.sha256, dependsOn: record.dependsOn, sql: bytes.toString("utf8") };
    });
}

/** Apply pending files by slot, deferring each until its declared dependencies are applied. */
export function migrateMobile(sqlite: Database.Database, dir: string, { strict = false, warn = console.warn }: MigrationOptions = {}) {
  const report = (message: string) => {
    if (strict) throw new Error(message);
    warn(message);
  };
  const migrations = readMigrations(dir, report);
  sqlite
    .transaction(() => {
      sqlite.exec("CREATE TABLE IF NOT EXISTS _nibloft_mobile_migrations (tag TEXT PRIMARY KEY NOT NULL, checksum TEXT)");
      const columns = sqlite.pragma("table_info(_nibloft_mobile_migrations)") as { name: string }[];
      if (!columns.some(({ name }) => name === "checksum")) sqlite.exec("ALTER TABLE _nibloft_mobile_migrations ADD COLUMN checksum TEXT");
      const rows = sqlite.prepare<[], { tag: string; checksum: string | null }>("SELECT tag, checksum FROM _nibloft_mobile_migrations").all();
      const applied = new Map(rows.map(({ tag, checksum }) => [tag, checksum]));
      const appliedSlots = new Map<number, string>();
      for (const { tag } of rows) {
        const match = migrationTag.exec(tag);
        if (match) appliedSlots.set(slotNumber(match), tag);
      }
      const record = sqlite.prepare("INSERT INTO _nibloft_mobile_migrations (tag, checksum) VALUES (?, ?)");
      const backfill = sqlite.prepare("UPDATE _nibloft_mobile_migrations SET checksum = ? WHERE tag = ? AND checksum IS NULL");
      const pending = migrations.filter(({ slot, tag, checksum, releaseChecksum, dependsOn }) => {
        const appliedTag = appliedSlots.get(slot);
        if (appliedTag && appliedTag !== tag) throw new Error(`Mobile migration slot already used by ${appliedTag}: ${tag}`);
        if (!applied.has(tag)) return true;
        const missing = dependsOn.filter((dependency) => !applied.has(dependency));
        if (missing.length) throw new Error(`Applied mobile migration ${tag} is missing dependencies: ${missing.join(", ")}`);
        const saved = applied.get(tag);
        if (saved === null) backfill.run(releaseChecksum, tag);
        if (saved && checksum === releaseChecksum && saved !== checksum) report(`Applied mobile migration ${tag} has a different checksum in this database.`);
        return false;
      });

      while (pending.length > 0) {
        const next = pending.findIndex(({ dependsOn }) => dependsOn.every((tag) => applied.has(tag)));
        if (next < 0) {
          const waiting = pending.map(({ tag, dependsOn }) => `${tag} needs ${dependsOn.filter((dependency) => !applied.has(dependency)).join(", ")}`);
          throw new Error(`Missing or cyclic mobile migration dependencies: ${waiting.join(" | ")}`);
        }
        const { tag, sql, checksum } = pending.splice(next, 1)[0]!;
        sqlite.exec(sql);
        record.run(tag, checksum);
        applied.set(tag, checksum);
      }
    })
    .immediate();
}
