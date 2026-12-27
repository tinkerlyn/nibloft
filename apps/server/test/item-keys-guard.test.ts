import fs from "node:fs";
import { expect, it } from "vitest";

/**
 * A row made without `settleKeys` has no ID until somebody edits it, and nothing says so. Every file of the server that
 * inserts pages is therefore listed here, with the number of places that do it.
 *
 * This test failed because you added such a place? If it can make a database row, call `settleKeys` in the same
 * transaction and add the way to `ways` in item-keys.test.ts. Then correct the list.
 */
const settled = "settles";
const inserts: Record<string, [places: number, why: string]> = {
  "capture.ts": [1, "a page; captures into a database go through insertRow"],
  "databases.ts": [1, "the page of a new database"],
  "demo.ts": [1, "the demo's own databases, which have no ID column"],
  "file-pages.ts": [2, settled],
  "gallery.ts": [1, settled],
  "home.ts": [1, "a home page"],
  "import-files.ts": [2, settled],
  "import-surface-workspace.ts": [1, settled],
  "import.ts": [1, "preparePageInsert itself: the files that call it are listed"],
  "notion/importer.ts": [2, settled],
  "page-creation.ts": [1, "a page; a database is refused as its parent"],
  "routes/databases.ts": [2, settled],
  "row-creation.ts": [1, settled],
  "surface-import.ts": [1, settled],
  "synced-blocks.ts": [1, "the hidden page of a synced block"],
  "templates.ts": [1, settled],
};

const src = new URL("../src/", import.meta.url);
const read = (file: string) => fs.readFileSync(new URL(file, src), "utf8");
const places = (code: string) =>
  code.match(/\binsert\(\s*(?:\w+\.)?pages\s*,?\s*\)|(?<!function )\bpreparePageInsert\(|\bINTO\s+["'`[]?(?:main\.)?pages\b|[{,]\s*pages as \w+/g)?.length ?? 0;

it("every place that inserts pages is known, and gives its rows their numbers", () => {
  const found = fs
    .readdirSync(src, { recursive: true, encoding: "utf8" })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => file.endsWith(".ts"))
    .map((file) => [file, places(read(file))] as const)
    .filter(([, count]) => count);
  expect(Object.fromEntries(found)).toEqual(Object.fromEntries(Object.entries(inserts).map(([file, [count]]) => [file, count])));
  for (const [file, [, why]] of Object.entries(inserts)) if (why === settled) expect(read(file), file).toMatch(/\bsettleKeys\(/);
});
