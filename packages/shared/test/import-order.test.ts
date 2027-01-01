import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import ts from "typescript";

const src = resolve(dirname(fileURLToPath(import.meta.url)), "../src");

/** The files a file loads, directly or not, as they are once the types are gone. */
function loads(file: string, seen = new Set<string>()): Set<string> {
  const code = ts.transpileModule(readFileSync(resolve(src, file), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  for (const { fileName } of ts.preProcessFile(code).importedFiles) {
    if (!fileName.startsWith(".")) continue;
    const next = join(dirname(file), fileName).replace(/\.js$/, ".ts");
    if (!existsSync(resolve(src, next))) continue; // written in JavaScript
    if (!seen.has(next)) loads(next, seen.add(next));
  }
  return seen;
}

test("views.ts and databases.ts can import the formats of the tracker work", () => {
  // They will: exact filters, categories, row keys and meanings of columns. The other way round, loading the package would
  // fail with "Cannot access … before initialization".
  assert(loads("databases.ts").has("views.ts"));
  for (const file of [
    "filter-operators.ts",
    "filter-tree.ts",
    "link-kinds.ts",
    "offered-options.ts",
    "presentation.ts",
    "property-meanings.ts",
    "row-events.ts",
    "row-keys.ts",
    "task-columns.ts",
    "trackers.ts",
  ])
    for (const user of ["views.ts", "databases.ts", "index.ts"]) assert(!loads(file).has(user), `${file} loads ${user}`);
});
