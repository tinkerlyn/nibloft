import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test, vi } from "vitest";
import { compare, type Comparison } from "./compare";
import { seeded, table, type Run } from "./runs";
import { current, type Model } from "./world";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

/*
 * How links end with this checkout's document model beside another commit's. Off unless asked for:
 *
 *   NIBLOFT_LINK_AGAINST=main pnpm --filter @nibloft/web exec \
 *     vitest run test/documentModelLinks/compare.test.ts --silent=false
 *
 * prints the totals of the table and of 48,000 seeds of each random kind, a quarter of them of two browsers and left
 * out; about five minutes. NIBLOFT_LINK_SEEDS=0-1000 takes other seeds, `-t table` one part alone, and
 * NIBLOFT_LINK_OUT=/tmp/links writes each part's totals and the runs behind them to /tmp/links-*.json.
 */
const { NIBLOFT_LINK_AGAINST: AGAINST, NIBLOFT_LINK_SEEDS: SEEDS = "0-48000", NIBLOFT_LINK_OUT: OUT } = process.env;
function* seeds(kind: "letters" | "links", range = SEEDS): Generator<Run | null> {
  const [from, to] = range.split("-").map(Number) as [number, number];
  for (let seed = from; seed < to; seed++) yield seeded(kind, seed);
}

describe.runIf(AGAINST)(`old links against ${AGAINST}`, { timeout: 3_600_000 }, () => {
  const root = fileURLToPath(new URL("../../../../", import.meta.url));
  // In the package, so that both models share its Yjs.
  const beside = path.join(root, `packages/document-model/.compare-${process.pid}`);
  afterAll(() => rmSync(beside, { recursive: true, force: true }));
  const other = async () => {
    const from = mkdtempSync(path.join(os.tmpdir(), "model-"));
    execFileSync("tar", ["-x", "-C", from], {
      input: execFileSync("git", ["-C", root, "archive", AGAINST!, "packages/document-model/src"], { maxBuffer: 1 << 28 }),
    });
    mkdirSync(beside, { recursive: true });
    cpSync(path.join(from, "packages/document-model/src"), path.join(beside, "src"), { recursive: true });
    return (await import(/* @vite-ignore */ path.join(beside, "src/index.ts"))) as Model;
  };
  const report = (name: string, { totals, found }: Comparison) => {
    console.log(
      `${name}, then = ${AGAINST}, now = this checkout\n${Object.entries(totals)
        .map(([what, n]) => `${String(n).padStart(7)}  ${what}`)
        .join("\n")}`,
    );
    if (OUT) writeFileSync(`${OUT}-${name.replaceAll(/[^\w-]+/g, "-")}.json`, JSON.stringify({ totals, found }, null, 1));
  };
  test("the table", async () => report("table", compare(table(), "letters", await other())));
  test("random moves and typing", async () => report(`letters ${SEEDS}`, compare(seeds("letters"), "letters", await other())));
  test("random edits of links", async () => report(`links ${SEEDS}`, compare(seeds("links"), "links", await other())));
});

test("the comparison of this checkout with itself finds nothing", () => {
  for (const kind of ["letters", "links"] as const) {
    const { totals, found } = compare(seeds(kind, "0-128"), kind, current);
    expect(found).toEqual({});
    expect([totals["iPad and browser: runs"], totals["two iPads: runs"]]).toEqual([64, 32]);
  }
});
