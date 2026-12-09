import { applyInkUpdate, type InkItem, type InkUpdate } from "../../ink/store";
import type { Block } from "../../document/input/protocol";

type SampleRow = { note: string | null; ink: string | null };

export interface SampleDatabase {
  exec(sql: string): void;
  read(sql: string): SampleRow | null;
  write(sql: string, value: string): void;
}

export function createSampleStore(database: SampleDatabase) {
  database.exec(`
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS owner_sample (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      note TEXT,
      ink TEXT
    );
    INSERT OR IGNORE INTO owner_sample (id) VALUES (1);
  `);

  function read() {
    const row = database.read("SELECT note, ink FROM owner_sample WHERE id = 1");
    return {
      note: row?.note == null ? null : (JSON.parse(row.note) as Block[]),
      ink: row?.ink == null ? [] : applyInkUpdate("pdf", [], { id: "stored", edits: [{ items: JSON.parse(row.ink) as InkItem[] }] }),
    };
  }

  return {
    read,
    saveNote(blocks: readonly Block[]) {
      database.write("UPDATE owner_sample SET note = ? WHERE id = 1", JSON.stringify(blocks));
    },
    saveInk(update: InkUpdate) {
      database.exec("BEGIN IMMEDIATE");
      try {
        const items = applyInkUpdate("pdf", read().ink, update);
        database.write("UPDATE owner_sample SET ink = ? WHERE id = 1", JSON.stringify(items));
        database.exec("COMMIT");
        return items;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
    reset() {
      database.exec("UPDATE owner_sample SET note = NULL, ink = NULL WHERE id = 1");
    },
  };
}

export type SampleStore = ReturnType<typeof createSampleStore>;
