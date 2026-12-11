/** pnpm --filter @nibloft/server exec tsx bench/mobile-cover-expiry.ts */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn, setTimeout as wait } from "node:timers/promises";
import Fastify from "fastify";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { fileStore } from "../src/files.js";
import { expireCoverDrafts } from "../src/mobile/assets/covers.js";

const pageCount = Number(process.env.PAGES ?? 50_000);
const passes = Number(process.env.PASSES ?? 8);
const rates = (process.env.RATES ?? "0,1000,300,100,30").split(",").map(Number);
const largeRowBytes = Number(process.env.LARGE_ROW_BYTES ?? 0);
const editBodyBytes = Number(process.env.EDIT_BODY_BYTES ?? 0);
const versionsPerPage = 4;
const batchSize = 100;
const dataDir = mkdtempSync(join(tmpdir(), "nibloft-cover-bench-"));
const file = join(dataDir, "nibloft.db");
const db = openDb(file);
const sqlite = db.$client;
const config = loadConfig({
  APP_SECRET: "bench-secret-0123456789",
  APP_URL: "http://localhost:3000",
  DATA_DIR: dataDir,
  DEMO_PAGE: "false",
  UPDATE_CHECK: "false",
});

try {
  // Limit writes to those made by the pass and the benchmark's editor.
  const app = Fastify().decorate("db", db).decorate("config", config);
  try {
    const body = JSON.stringify({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "A sample paragraph with no attachment references. ".repeat(20) }] }],
    });
    sqlite.exec("INSERT INTO workspaces(id, name, kind) VALUES ('bench', 'Cover expiry benchmark', 'shared')");
    const addPage = sqlite.prepare("INSERT INTO pages(id, workspace_id, title, content_json) VALUES (?, 'bench', 'Document', ?)");
    const addVersion = sqlite.prepare("INSERT INTO page_snapshots(id, page_id, title, content, authors, created_at) VALUES (?, ?, 'Document', ?, '[]', 1)");
    const owner = randomUUID();
    const writers: string[] = [];
    for (let offset = 0; offset < pageCount; offset += 1_000) {
      sqlite.transaction(() => {
        for (let page = offset; page < Math.min(offset + 1_000, pageCount); page++) {
          const id = page === 0 ? owner : randomUUID();
          addPage.run(id, body);
          if (page % 1000 === 1) writers.push(id);
          for (let version = 0; version < versionsPerPage; version++) addVersion.run(randomUUID(), id, body);
        }
      })();
    }

    if (largeRowBytes) {
      const paragraph = JSON.stringify({
        type: "paragraph",
        content: [{ type: "text", text: "A sample paragraph 0123 with deadbeef and no attachment references. ".repeat(16) }],
      });
      const prefix = '{"type":"doc","content":[';
      const count = Math.floor((largeRowBytes - prefix.length - 2) / (paragraph.length + 1));
      const large = (prefix + Array.from({ length: count }, () => paragraph).join(",") + "]}").padEnd(largeRowBytes);
      addPage.run(randomUUID(), large);
      for (let version = 0; version < 3; version++) addVersion.run(randomUUID(), owner, large);
    }

    console.log(
      JSON.stringify({
        node: process.version,
        cpu: cpus()[0]?.model,
        pages: pageCount,
        historyVersions: pageCount * versionsPerPage,
        bodyBytes: Buffer.byteLength(body),
        largeRowBytes,
        editBodyBytes,
        databaseBytes: statSync(file).size,
        expiredDraftsPerPass: batchSize,
      }),
    );
    const store = fileStore(dataDir);
    const addAttachment = sqlite.prepare("INSERT INTO attachments(id, page_id, filename, mime_type, size) VALUES (?, ?, 'cover.png', 'image/png', 1)");
    const addDraft = sqlite.prepare("INSERT INTO mobile_cover_drafts(attachment_id, session_id, expires_at) VALUES (?, 'bench', 1)");
    const transaction = db.transaction.bind(db);
    let longestWriteMs = 0;
    let shortestWriteMs = Infinity;
    db.transaction = (fn, config) => {
      const start = performance.now();
      try {
        return transaction(fn, config);
      } finally {
        if (config?.behavior === "immediate") {
          const elapsed = performance.now() - start;
          longestWriteMs = Math.max(longestWriteMs, elapsed);
          shortestWriteMs = Math.min(shortestWriteMs, elapsed);
        }
      }
    };
    const pending = sqlite.prepare<[], string>("SELECT attachment_id FROM mobile_cover_drafts").pluck();
    const deleteAttachment = sqlite.prepare("DELETE FROM attachments WHERE id = ?");
    const edit = sqlite.prepare("UPDATE pages SET content_json = ? WHERE id = ?");
    for (const rate of rates) {
      let writes = 0;
      let nextEditAt = performance.now() + rate;
      const timer = rate
        ? setInterval(() => {
            nextEditAt = performance.now() + rate;
            const marker = "A sample paragraph";
            const text = `Unrelated edit ${writes}`.padEnd(editBodyBytes - body.length + marker.length, "0123456789abcdef ");
            const edited = body.replace(marker, text);
            // A large-document session repeatedly saves the same page. Other runs rotate through pages.
            const page = editBodyBytes ? owner : (writers[writes % writers.length] ?? owner);
            edit.run(edited, page);
            writes++;
          }, rate)
        : undefined;
      try {
        const results = [];
        for (let run = 0; run < passes; run++) {
          const ids = Array.from({ length: batchSize - pending.all().length }, () => randomUUID());
          for (const id of ids) await store.putBuffer(id, Buffer.from("x"));
          sqlite.transaction(() => {
            for (const id of ids) {
              addAttachment.run(id, owner);
              addDraft.run(id);
            }
          })();
          if (editBodyBytes && rate) {
            // Start shortly before a save so that even a pass shorter than the interval sees the large edit.
            const until = nextEditAt - performance.now() - 50;
            await wait(until >= 0 ? until : until + rate);
          } else {
            await wait((rate * run) / passes);
          }
          const before = pending.all();
          assert.equal(before.length, batchSize);
          const earlierWrites = writes;
          let finished = false;
          let longestTurn = 0;
          longestWriteMs = 0;
          shortestWriteMs = Infinity;
          const start = performance.now();
          let previousTurn = start;
          const measure = (async () => {
            do {
              await nextTurn();
              const now = performance.now();
              longestTurn = Math.max(longestTurn, now - previousTurn);
              previousTurn = now;
            } while (!finished);
          })();
          try {
            await expireCoverDrafts(app, 2);
          } finally {
            finished = true;
            await measure;
          }
          const writesDuringPass = writes - earlierWrites;
          const remaining = new Set(pending.all());
          for (const id of before) assert.equal(await store.size(id), remaining.has(id) ? 1 : null);
          results.push({ draftsCleared: batchSize - remaining.size, writes: writesDuringPass, longestTurnMs: longestTurn, longestWriteMs, shortestWriteMs });
        }
        console.log(
          JSON.stringify({
            writeIntervalMs: rate || null,
            runs: passes,
            draftsCleared: results.reduce((sum, result) => sum + result.draftsCleared, 0),
            passesWithEdits: results.filter((result) => result.writes > 0).length,
            writesDuringPasses: results.reduce((sum, result) => sum + result.writes, 0),
            longestTurnMs: Number(Math.max(...results.map((result) => result.longestTurnMs)).toFixed(2)),
            longestWriteMs: Number(Math.max(...results.map((result) => result.longestWriteMs)).toFixed(2)),
            shortestWriteMs: Number(Math.min(...results.map((result) => result.shortestWriteMs)).toFixed(2)),
          }),
        );
      } finally {
        if (timer) clearInterval(timer);
      }
      for (const id of pending.all()) {
        deleteAttachment.run(id);
        await store.remove(id);
      }
    }
  } finally {
    await app.close();
  }
} finally {
  sqlite.close();
  rmSync(dataDir, { recursive: true, force: true });
}
