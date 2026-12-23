import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { SEARCH_TOKENIZER } from "../../src/reuse/search";

vi.setConfig({ testTimeout: 20_000 }); // One of these tests takes two seconds or more, and longer on a busy machine.

// The page index's FTS5 configuration (src/search/migration.ts, 402): external content, the server's tokenizer, no
// secure-delete. With secure-delete on, SQLite 3.53 and 3.54 left some deleted rows matching after sequences like the
// one below, and failed FTS5's integrity check; parity.corpus.ts records whether the device's SQLite does.
function history(secureDelete: boolean, seed: number) {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE p(id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '');
      CREATE VIRTUAL TABLE f USING fts5(title, body, content = 'p', content_rowid = 'id', tokenize = '${SEARCH_TOKENIZER}', prefix = '2 3');
      INSERT INTO f(f, rank) VALUES ('secure-delete', ${secureDelete ? 1 : 0});
      CREATE TRIGGER pi AFTER INSERT ON p BEGIN INSERT INTO f(rowid, title, body) VALUES (new.id, new.title, new.body); END;
      CREATE TRIGGER pd AFTER DELETE ON p BEGIN INSERT INTO f(f, rowid, title, body) VALUES ('delete', old.id, old.title, old.body); END;
      CREATE TRIGGER pu AFTER UPDATE ON p BEGIN
        INSERT INTO f(f, rowid, title, body) VALUES ('delete', old.id, old.title, old.body);
        INSERT INTO f(rowid, title, body) VALUES (new.id, new.title, new.body);
      END;`);
    let state = seed;
    const random = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
    const words = ["straße", "café", "京都国立博物館", "שלום", "leaf", "naïve", "near", "x", "y", "ab", "shared", "passage"];
    const sentence = (n: number) => Array.from({ length: n }, () => words[Math.floor(random() * words.length)]).join(" ");
    let wrong = 0;
    for (let step = 0; step < 300; step++) {
      const id = 1 + Math.floor(random() * 12);
      const op = Math.floor(random() * 4);
      const exists = db.prepare("SELECT 1 FROM p WHERE id = ?").get(id);
      if (op === 0 && exists) db.prepare("UPDATE p SET title = ? WHERE id = ?").run(sentence(3), id);
      else if (op === 0) db.prepare("INSERT INTO p(id, title) VALUES (?, ?)").run(id, sentence(3));
      else if (op === 1 && exists) db.prepare("UPDATE p SET body = ? WHERE id = ?").run(random() < 0.4 ? "shared passage " + "x ".repeat(300) : sentence(14), id);
      else if (op === 2 && exists) db.prepare("UPDATE p SET body = '' WHERE id = ?").run(id);
      else if (op === 3 && exists) db.prepare("DELETE FROM p WHERE id = ?").run(id);
      const found = db.prepare(`SELECT rowid FROM f WHERE f MATCH '"x"' ORDER BY rowid`).all().map(({ rowid }) => rowid);
      const expected = db.prepare(`SELECT id FROM p WHERE (' ' || title || ' ' || body || ' ') LIKE '% x %' ORDER BY id`).all().map(({ id }) => id);
      if (JSON.stringify(found) !== JSON.stringify(expected)) wrong++;
    }
    let intact = true;
    try {
      db.exec("INSERT INTO f(f, rank) VALUES ('integrity-check', 1)");
    } catch {
      intact = false;
    }
    return { wrong, intact };
  } finally {
    db.close();
  }
}

it("keeps the page index exact through random edits and removals without secure-delete", () => {
  for (let seed = 1; seed <= 24; seed++) expect(history(false, seed), `seed ${seed}`).toEqual({ wrong: 0, intact: true });
});

it("an optimize rewrites the index without the words of removed rows", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE p(id INTEGER PRIMARY KEY, title TEXT NOT NULL);
      CREATE VIRTUAL TABLE f USING fts5(title, content = 'p', content_rowid = 'id', tokenize = '${SEARCH_TOKENIZER}');
      INSERT INTO p VALUES (1, 'kept'), (2, 'zyxwvprivate');
      INSERT INTO f(f) VALUES ('rebuild');`);
    const holds = () => (db.prepare("SELECT count(*) AS n FROM f_data WHERE instr(block, CAST('zyxwvprivate' AS BLOB)) > 0").get() as { n: number }).n > 0;
    expect(holds()).toBe(true);
    db.exec("INSERT INTO f(f, rowid, title) VALUES ('delete', 2, 'zyxwvprivate'); DELETE FROM p WHERE id = 2;");
    expect(holds()).toBe(true);
    db.exec("INSERT INTO f(f) VALUES ('optimize')");
    expect(holds()).toBe(false);
    expect(db.prepare("SELECT rowid FROM f WHERE f MATCH 'kept'").all()).toEqual([{ rowid: 1 }]);
  } finally {
    db.close();
  }
});

it("records whether this SQLite still shows the secure-delete defect", () => {
  const seeds = Array.from({ length: 24 }, (_, i) => history(true, i + 1));
  // Not asserted: a fixed SQLite would let the index use secure-delete again.
  process.stdout.write(`secure-delete: ${seeds.filter(({ wrong, intact }) => wrong || !intact).length} of 24 histories wrong\n`);
});
