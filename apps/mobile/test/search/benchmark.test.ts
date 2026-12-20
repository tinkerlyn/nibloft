import { statSync } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadavg, cpus } from "node:os";
import { expect, it } from "vitest";
import { removePage } from "../../src/downloads/purge";
import { finishSearchPurges } from "../../src/search/indexing";
import { applyChanges, base64url, readFrames } from "../../src/sync/catalog";
import { searchReplica, maxResults } from "../../src/search/query";
import { body, catalog, generation, now, page, saveBody, searchFixture } from "./fixtures";

const scale = Number(process.env.NIBLOFT_SEARCH_BENCH ?? 0);

it.runIf(scale === 1 || scale === 10)(
  `measures offline search at ${scale}× with visits`,
  async () => {
    const { replica, close, root } = await searchFixture();
    try {
      const before = loadavg();
      const pageCount = 20_000 * scale;
      const docCount = 2_000 * scale;
      const pages = Array.from({ length: pageCount }, (_, i) => ({
        ...page(`p${String(i).padStart(6, "0")}`),
        title: `Catalog lesson ${i % 8 ? "Field notes" : "Café resource"} ${i}`,
      }));
      pages[pageCount / 2]!.title = "Unique atlas document";
      await catalog(replica, pages);
      for (let offset = 0; offset < docCount; offset += 40) {
        await replica.write(function* (tx) {
          for (let i = offset; i < offset + 40; i++) {
            const bytes = body(
              ...Array.from(
                { length: 8 },
                (_, j) =>
                  `Passage ${j} from Document ${i}. ${i === docCount - 1 ? "Unique Kyoto 京都国立博物館." : "Straße Café édition."} ` +
                  "A comparison of climbing plants and natural history, with practical questions for collecting samples. ".repeat(2),
              ),
            );
            yield* saveBody(tx, pages[i]!.id, bytes);
          }
        });
      }
      await replica.write(function* (tx) {
        yield* tx.run({ table: "download_visits" }, "INSERT INTO download_visits(page_id, opened_at) SELECT value, 1800000000000 + key FROM json_each(?)", [
          JSON.stringify(pages.slice(0, docCount).map(({ id }) => id)),
        ]);
      });
      const [size] = await replica.read<{ bytes: number }>(
        // Every search table and index: the FTS index, its content tables and the entries with their indexes.
        `SELECT sum(pgsize) AS bytes FROM dbstat WHERE name GLOB 'replica_search*' OR name GLOB 'search_entries_*' OR name GLOB 'search_pages*'
       OR name GLOB 'sqlite_autoindex_replica_search_entries_*' OR name GLOB 'sqlite_autoindex_search_pages_*'`,
      );
      const keys = [
        "c",
        "ca",
        "caf",
        "cafe",
        "lesson",
        "京都",
        "京都国",
        "atlas",
        "plants",
        "nohit",
        "straße",
        "édition",
        "zq",
        "climbing plants",
        "ca pl",
        "notes 1",
      ];
      const times = new Map(keys.map((key) => [key, [] as number[]]));
      for (let run = 0; run < 12; run++) {
        for (const [key, samples] of times) {
          const start = performance.now();
          const results = await searchReplica(replica, key, { limit: maxResults });
          samples.push(performance.now() - start);
          expect(results.length).toBeLessThanOrEqual(maxResults);
          if (["atlas", "plants", "京都国"].includes(key)) expect(results.length).toBeGreaterThan(0);
        }
      }
      const percentile = (samples: number[], fraction: number) => samples.toSorted((a, b) => a - b)[Math.ceil(samples.length * fraction) - 1]!;
      const stats = (samples: number[]) => ({
        p50: +percentile(samples, 0.5).toFixed(2),
        p95: +percentile(samples, 0.95).toFixed(2),
        worst: +Math.max(...samples).toFixed(2),
      });
      const paragraphs = Array.from({ length: 500 }, (_, i) => `Block ${i}: ` + "searchable prose with several words ".repeat(6));
      const large = pages[docCount]!.id;
      await replica.write((tx) => saveBody(tx, large, body(...paragraphs)));
      const edits = [];
      for (let i = 0; i < 3; i++) {
        paragraphs[250] = "Edited paragraph " + i;
        const start = performance.now();
        await replica.write((tx) => saveBody(tx, large, body(...paragraphs)));
        edits.push(performance.now() - start);
      }

      // The log scrub: each commit that owes one (the purge, the index rewrite) queues a truncating checkpoint behind it.
      // Measured from the index rewrite's commit to the end of the removal worker, which waits for that checkpoint.
      const wal = join(root, (await readdir(root, { recursive: true })).find((name) => name.endsWith("replica.sqlite"))! + "-wal");
      const walBytes = () => {
        try {
          return statSync(wal).size;
        } catch {
          return 0;
        }
      };
      const owed: { at: number; walBytes: number }[] = [];
      const unsubscribe = replica.subscribe(({ changes }) => {
        if (changes.some(({ table }) => table === "replica_log_scrub")) owed.push({ at: performance.now(), walBytes: walBytes() });
      });
      const scrub = (end: number) => {
        const last = owed.at(-1)!;
        const result = { owingCommits: owed.length, walBytesAtRewrite: last.walBytes, scrubMs: +(end - last.at).toFixed(2), walBytesAfter: walBytes() };
        owed.length = 0;
        return result;
      };
      let start = performance.now();
      await replica.write((tx) => removePage(tx, large));
      const largePurgeCommitMs = performance.now() - start;
      const sliceTimes: number[] = [];
      const write = replica.write.bind(replica);
      replica.write = async (work) => {
        const entered = performance.now();
        try {
          return await write(work);
        } finally {
          sliceTimes.push(performance.now() - entered);
        }
      };
      start = performance.now();
      await finishSearchPurges(replica);
      const largePurgePhysicalMs = performance.now() - start;
      const largePurgeLogScrub = scrub(start + largePurgePhysicalMs);
      const largePurgeMaxSliceMs = Math.max(...sliceTimes);
      const frames = await replica.readSnapshot(readFrames);
      const mask = new Uint8Array(Math.ceil(frames.length / 8));
      for (let i = 0; i < 100; i++) mask[i >> 3]! |= 1 << (i % 8);
      expect(frames[0]).toMatchObject({ type: "page", id: "p000000" });
      start = performance.now();
      await applyChanges(
        replica,
        "session",
        frames,
        {
          changes: [{ type: "remove", mask: base64url(mask) }],
          watermark: { incarnation: generation, seq: "2", frameCount: frames.length - 100, proof: "x".repeat(43) },
          cursor: { stream: "catalog", generation, position: "2" },
        },
        now,
      );
      const revokeCommitMs = performance.now() - start;
      sliceTimes.length = 0;
      start = performance.now();
      await finishSearchPurges(replica);
      const revokePhysicalMs = performance.now() - start;
      const revokeLogScrub = scrub(start + revokePhysicalMs);
      unsubscribe();
      const revokeMaxSliceMs = Math.max(...sliceTimes);
      replica.write = write;
      const report = JSON.stringify({
        scale,
        cpu: cpus()[0]?.model,
        cpus: cpus().length,
        loadBefore: before,
        loadAfter: loadavg(),
        indexBytes: size?.bytes,
        all: stats([...times.values()].flat()),
        keys: Object.fromEntries([...times].map(([key, samples]) => [key, stats(samples)])),
        edits,
        largePurgeCommitMs,
        largePurgePhysicalMs,
        largePurgeMaxSliceMs,
        largePurgeLogScrub,
        revokeCommitMs,
        revokePhysicalMs,
        revokeMaxSliceMs,
        revokeLogScrub,
      });
      process.stdout.write(report + "\n");
      if (process.env.NIBLOFT_SEARCH_RESULT) await writeFile(process.env.NIBLOFT_SEARCH_RESULT, report + "\n");
    } finally {
      await close();
    }
  },
  900_000,
);
