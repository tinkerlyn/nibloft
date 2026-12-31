import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import type { BodyKind } from "../../src/downloads/model";
import type { BodyDownloader } from "../../src/downloads/wire";
import { nodeSql } from "../storage/node-driver";
import { catalog, fixture, page, space } from "./fixtures";

/**
 * Installed builds store bodies as `main` does (the edit README, "A body stored under unsent rows"): every statement the
 * download queue runs while it stores and refreshes bodies of every page type, with `newId` as the app passes it, is
 * compared, in order, with what the queue ran on `main` (506da625) in the same scenario, recorded in
 * `body-writes.main.json`. The pages are a Document, a File with its original (how a PDF is stored, its asset fetched
 * in chunks), a notebook, a whiteboard, a database, a database row's Document body, two more Documents stored in the
 * same write as others, and a page of a type the iPad does not support. Three statements are added, each a look for rows
 * that finds none: for editor rows, one before a Document body is asked for and one in its write, and one more there for
 * any row of this iPad's that search indexes with the body. Without such rows nothing else runs.
 * The recording was made again when the queue began to look for locks on unsent edits (`document_edit_holds`): it is the
 * first one and those looks, without the three for rows. In it, the one that asks what waits to be sent also names the
 * changes to files of an item (`database_file_changes`), which came later.
 * `NIBLOFT_RECORD_BODY_WRITES=1` writes the file again from the queue it runs on; record it only from sources without the
 * change it is to judge.
 */

const RECORDED = new URL("./body-writes.main.json", import.meta.url);
const LOOK = "SELECT 1 FROM document_edits WHERE page_id = ? LIMIT 1";
/** Before a Document body is asked for: which editor rows had left by then. */
const LEFT = "SELECT operation_id FROM document_edits WHERE page_id = ? AND dispatched = 1";

/** In a Document body's write: whether search has rows of this iPad's to index with it (`readSearchedRows`). */
const SEARCHED = "SELECT 1 FROM document_updates WHERE page_id = ? AND origin = 'local' LIMIT 1";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

/** Every statement of every handle, as its text and the shape of its arguments: IDs and times are left out. */
const statements: string[] = [];
const shape = (arg: unknown) =>
  arg instanceof Uint8Array
    ? `blob:${arg.length}:${createHash("sha256").update(arg).digest("hex").slice(0, 12)}`
    : typeof arg === "string"
      ? /[0-9a-f]{8}/.test(arg)
        ? "id"
        : arg.slice(0, 80)
      : typeof arg === "number" || typeof arg === "bigint"
        ? "number"
        : String(arg);
const note = (kind: string, sql: string, args: readonly unknown[] = []) =>
  statements.push(`${kind} ${sql.replace(/\s+/g, " ").trim()} ${JSON.stringify(args.map(shape))}`);
const open = nodeSql.open.bind(nodeSql);
nodeSql.open = async (directory) => {
  const database = await open(directory);
  const { all, run, exec } = database;
  return Object.assign(database, {
    all: (sql: string, args?: Parameters<typeof all>[1]) => (note("all", sql, args), all(sql, args)),
    run: (sql: string, args?: Parameters<typeof run>[1]) => (note("run", sql, args), run(sql, args)),
    exec: (sql: string) => (note("exec", sql), exec(sql)),
  }) as typeof database;
};

/** A body adapter of `kind` whose bodies are small inline bytes, one version per `version()`. */
const adapter = (kind: BodyKind, version: () => string): BodyDownloader => ({
  kind,
  ...(kind === "file" ? { originalOnly: true as const } : {}),
  fetch: async ({ pageId }) => ({
    version: version(),
    bytes: new TextEncoder().encode(`${kind}:${pageId}:${version()}`),
    dependencies: [],
    requiredAssets: [],
  }),
  verify: () => true,
  bytes: (body) => body.bytes.length,
});

it("stores and refreshes bodies of every page type with the statements the queue on main ran, and three looks for rows per Document body", async () => {
  const root = makeTestTempDir("nibloft-body-writes-");
  cleanup.push(async () => removeTestTempDir(root));
  let version = "1";
  const kinds: BodyKind[] = ["document", "file", "notebook", "whiteboard", "database"];
  const f = await fixture(root, { newId: randomUUID, wire: { bodies: new Map(kinds.map((kind) => [kind, adapter(kind, () => version)])) } });
  cleanup.push(f.close);
  const pages = [
    page("doc"),
    { ...page("file"), pageType: "file" as const },
    { ...page("book"), pageType: "notebook" as const },
    { ...page("board"), pageType: "whiteboard" as const },
    { ...page("db"), kind: "database" as const },
    { ...page("row"), kind: "row" as const, parentId: "db" },
    page("doc2"),
    page("doc3"),
    { ...page("other"), pageType: "unsupported-type" as never },
  ];
  await catalog(f.replica, [space(), ...pages]);
  const from = statements.length;
  for (const { id } of pages) await f.queue.pin({ kind: "page", id }, true);
  await f.queue.settled();
  // The newer bodies: the queue's refresh of every pinned page.
  version = "2";
  f.setVersion("2");
  f.tick(300_000);
  await f.queue.settled();
  const ran = statements.slice(from);
  const looks = ran.filter((statement) => statement.startsWith(`all ${LOOK} `)).length;
  const asked = ran.filter((statement) => statement.startsWith(`all ${LEFT} `)).length;
  const searched = ran.filter((statement) => statement.startsWith(`all ${SEARCHED} `)).length;
  const rest = ran.filter((statement) => ![LOOK, LEFT, SEARCHED].some((sql) => statement.startsWith(`all ${sql} `)));
  if (process.env.NIBLOFT_RECORD_BODY_WRITES === "1") writeFileSync(RECORDED, `${JSON.stringify(rest, null, 1)}\n`);
  const recorded = JSON.parse(readFileSync(RECORDED, "utf8")) as string[];
  const bodyWrites = (id: string) =>
    rest.filter((statement) => statement.startsWith("run UPDATE download_pages SET version = ?, wanted_version = NULL") && statement.endsWith(`"${id}"]`))
      .length;
  expect(rest).toEqual(recorded);
  expect(rest.some((statement) => statement.includes("download_pages SET version = ?, wanted_version = NULL"))).toBe(true);
  // Both bodies of every supported type were stored, the first and the newer; a File's original only once.
  for (const [id, times] of [
    ["doc", 2],
    ["file", 1],
    ["book", 2],
    ["board", 2],
    ["db", 2],
    ["row", 2],
    ["doc2", 2],
    ["doc3", 2],
    ["other", 0],
  ] as const)
    expect(bodyWrites(id), id).toBe(times);
  const documents = ["doc", "row", "doc2", "doc3"];
  expect(looks).toBe(documents.reduce((total, id) => total + bodyWrites(id), 0));
  expect(asked).toBe(looks);
  expect(searched).toBe(looks);
  // Several bodies in one write, Documents among them: the most body writes between a BEGIN and its COMMIT.
  let most = 0;
  let inWrite = 0;
  for (const statement of rest) {
    if (statement.startsWith("exec BEGIN")) inWrite = 0;
    else if (statement.startsWith("run UPDATE download_pages SET version = ?, wanted_version = NULL")) most = Math.max(most, ++inWrite);
  }
  expect(most).toBeGreaterThan(1);
});
