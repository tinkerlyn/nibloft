import { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";
import { randomInt } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { kit } from "./kit.js";

const run = promisify(execFile);
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it("C1 two admission processes on one SQLite file: one handle per event, and the 6/minute installation budget holds", { timeout: 60_000 }, async () => {
  const k = await kit();
  cleanup.push(() => k.close());
  const { store } = k.build(); // creates the schema
  store.close();
  const cap = k.capability();
  const same = Array.from({ length: 20 }, () => k.sign(cap, { kind: "mention" }));
  const shared = k.sign(cap, { kind: "comment_reply" });
  const children = [0, 1].map((n) => {
    const file = join(k.dir, `job-${n}.json`);
    const sends = [...Array.from({ length: 5 }, () => shared), ...same.slice(n * 10, n * 10 + 10)];
    for (let index = sends.length - 1; index > 0; index--) {
      const other = randomInt(index + 1);
      [sends[index], sends[other]] = [sends[other], sends[index]];
    }
    writeFileSync(
      file,
      JSON.stringify({
        path: k.path,
        capabilities: [cap],
        collapseKey: Buffer.from(k.collapseKey).toString("base64url"),
        budgetKey: Buffer.from(k.budgetKey).toString("base64url"),
        now: k.now(),
        startAt: Date.now() + 1_500,
        // Each process sends the shared event five times, interleaved with ten distinct reminders of one kind.
        sends,
      }),
    );
    return run(process.execPath, ["--import", "tsx", join(__dirname, "admission-child.ts"), file], { cwd: join(__dirname, "../..") });
  });
  const outputs = (await Promise.all(children)).map(({ stdout }) => JSON.parse(stdout) as string[]);
  const all = outputs.flat();
  const sharedHandles = new Set(all.filter((s) => s.startsWith("accepted:") || s.startsWith("deduplicated:")).map((s) => s.split(":")[1]));
  const counts = all.reduce<Record<string, number>>((acc, s) => ((acc[s.split(":")[0]] = (acc[s.split(":")[0]] ?? 0) + 1), acc), {});
  // Checked first so that a failure prints the error messages.
  expect(all.filter((s) => s.startsWith("error:"))).toEqual([]);
  // one accepted for the shared event + at most 6 mentions
  expect(counts.accepted).toBe(7);
  expect(counts.deduplicated).toBe(9);
  expect(sharedHandles.size).toBe(7);
});

it("takes the write reservation before any state reads", async () => {
  const k = await kit();
  cleanup.push(() => k.close());
  const { store } = k.build();
  const competitor = new DatabaseSync(k.path);
  try {
    store.transaction(() => {
      expect(() => competitor.exec("BEGIN IMMEDIATE")).toThrow(/locked/);
    });
  } finally {
    competitor.close();
  }
});
