// "Number per" of an ID column on the iPad: what the settings show from the server's preview, what they send, and how a
// change without an answer is sent again.
import { expect, it, vi } from "vitest";
import { apiError, ConnectionError } from "../../src/connection/errors";
import { Numbering } from "../../src/database/model/numbering";
import type { DatabaseTransport } from "../../src/database/model/types";
import { lineDetail, numberPer, storedChoice, type NumberPerChoice } from "../../src/database/schema/numberPreview";
import type { DatabaseProperty, NumberBy, NumberingPreview } from "../../src/reuse/database";
import { tIn } from "../../src/reuse/i18n";
import { property } from "./fixture";

const t = (key: Parameters<typeof tIn>[1], vars?: Parameters<typeof tIn>[2]) => tIn("en", key, vars);
const project = property("project", "relation", "Project", { databaseId: "projects", single: true });
const parent = property("parent", "relation", "Parent", { databaseId: "tasks", single: true });
const id = property("ref", "unique_id", "ID", { prefix: "task" });
const key = property("key", "text", "Key");
const code = property("code", "text", "Code");
const preview = (patch: Partial<NumberingPreview> = {}): NumberingPreview => ({
  several: 0,
  total: 2,
  projects: [
    { id: "web", title: "Website", key: "WEB", items: 3, given: 3, next: 1 },
    { id: "new", title: "New", key: "", items: 1, given: 0 },
  ],
  without: { items: 2, given: 0 },
  ...patch,
});

function settings({
  column = id,
  choice = {},
  texts = [key],
  answer,
  properties = [project, parent],
}: {
  column?: DatabaseProperty;
  choice?: Partial<NumberPerChoice>;
  texts?: DatabaseProperty[] | null;
  answer?: { asked: NumberBy; preview: NumberingPreview };
  properties?: DatabaseProperty[];
} = {}) {
  return numberPer({
    property: column,
    properties: [...properties, column],
    databaseId: "tasks",
    targets: () => texts ?? undefined,
    choice: { ...storedChoice(column), ...choice },
    answer,
    t,
  });
}
const by = { relationPropertyId: "project", keyPropertyId: "key" };
const chosen = { relationId: "project" };

it("offers the relations to another database, and takes the key column that needs no choice", () => {
  expect(settings().relations.map(({ id }) => id)).toEqual(["project"]);
  expect(settings()).toMatchObject({ numberBy: undefined, change: undefined, lines: [] });
  expect(settings({ choice: chosen }).numberBy).toEqual(by);
  expect(settings({ choice: chosen, texts: [code, key] }).numberBy).toBeUndefined();
  expect(settings({ choice: chosen, texts: [code, { ...key, config: { meaning: ["number.key"] } }] }).numberBy).toEqual(by);
  expect(settings({ choice: { ...chosen, keyId: "code" }, texts: [code, key] }).numberBy).toEqual({ ...by, keyPropertyId: "code" });
  expect(settings({ choice: chosen, texts: [] })).toMatchObject({ texts: [], numberBy: undefined });
  expect(settings({ choice: chosen, texts: null })).toMatchObject({ texts: undefined, numberBy: undefined });
});

it("offers the prefix the column has once the server said that no project has it, and saves only what it previewed", () => {
  // Asked without it first; then once more with it.
  expect(settings({ choice: chosen })).toMatchObject({ prefix: "", change: undefined });
  const offered = settings({ choice: chosen, answer: { asked: by, preview: preview() } });
  expect(offered).toMatchObject({ prefix: "TASK", numberBy: { ...by, prefix: "TASK" }, current: false, change: undefined });
  expect(settings({ choice: chosen, answer: { asked: { ...by, prefix: "TASK" }, preview: preview() } }).change).toEqual({ numberBy: { ...by, prefix: "TASK" } });
  const taken = settings({ choice: chosen, answer: { asked: by, preview: preview({ replacing: "Tasks of old" }) } });
  expect(taken).toMatchObject({ prefix: "", change: { numberBy: by } });
  expect(taken.warnings).toEqual([
    t("numberPer.bare", { name: "Project", prefix: "task" }),
    t("numberPer.replacing", { name: "Tasks of old", prefix: "TASK" }),
  ]);
  // Taken away by hand, it stays away.
  expect(settings({ choice: { ...chosen, prefix: "" }, answer: { asked: by, preview: preview() } })).toMatchObject({ prefix: "", change: { numberBy: by } });
});

it("checks the prefix by the shared rule before anything is sent", () => {
  const typed = (prefix: string) => settings({ choice: { ...chosen, prefix }, answer: { asked: { ...by, prefix: "OPS" }, preview: preview() } });
  expect(typed(" ops ")).toMatchObject({ badPrefix: false, change: { numberBy: { ...by, prefix: "OPS" } } });
  for (const prefix of ["1A", "A-B", "ÄB", "ABCDEFGHIJK"]) expect(typed(prefix)).toMatchObject({ badPrefix: true, change: undefined });
});

it("shows what each project gets, and the rows without one if they have a prefix", () => {
  const answer = { asked: { ...by, prefix: "TASK" }, preview: preview({ without: { items: 2, given: 1, next: 5 }, trashed: [{ id: "old", title: "Old", key: "WEB", problem: "taken", trashed: true }] }) };
  const { lines, change } = settings({ choice: chosen, answer });
  expect(lines.map((line) => [line.title, lineDetail(line, undefined, t).text])).toEqual([
    ["Website", "3 rows · WEB-1 to WEB-3"],
    ["New", t("numberPer.noKey")],
    ["Old", t("error.projectKeyTaken", { key: "WEB" })],
    [t("numberPer.without", { name: "Project" }), "2 rows · TASK-5"],
  ]);
  expect(lineDetail(lines[0]!, "40", t)).toEqual({ text: "3 rows · WEB-40 to WEB-42", spoken: "3 rows · WEB 40 to WEB 42" });
  // The key of a project in the trash stands in the way too.
  expect(change).toBeUndefined();
});

it("takes a higher next number and no lower one, for a project and for the rows without one", () => {
  const answer = { asked: { ...by, prefix: "TASK" }, preview: preview({ without: { items: 2, given: 0, next: 5 } }) };
  const change = (next: Record<string, string>) => settings({ choice: { ...chosen, next }, answer });
  expect(change({ web: "40", "": "9" }).change).toEqual({ numberBy: { ...by, prefix: "TASK" }, next: { web: 40, "": 9 } });
  // As it is, or emptied: nothing to say.
  expect(change({ web: "1", "": " " }).change).toEqual({ numberBy: { ...by, prefix: "TASK" } });
  for (const web of ["0", "1.5", "x", "9999999999999"]) expect(change({ web })).toMatchObject({ low: { id: "web", least: 1 }, change: undefined });
});

it("asks what to do with rows of several projects before it goes on", () => {
  const answer = { asked: { ...by, prefix: "TASK" }, preview: preview({ several: 2 }) };
  expect(settings({ choice: chosen, answer })).toMatchObject({ several: 2, change: undefined });
  expect(settings({ choice: { ...chosen, keepFirst: true }, answer }).change).toEqual({ numberBy: { ...by, prefix: "TASK" }, keep: "first" });
});

it("switches off, says when it is paused, and starts from what is stored", () => {
  const numbered = property("ref", "unique_id", "ID", { prefix: "TASK", numberBy: { ...by, prefix: "OPS" } });
  const keyed = { ...key, config: { meaning: ["number.key" as const] } };
  const kept = settings({ column: numbered, texts: [keyed], answer: { asked: { ...by, prefix: "OPS" }, preview: preview() } });
  expect(kept).toMatchObject({ paused: false, prefix: "OPS", numberBy: { ...by, prefix: "OPS" }, warnings: [] });
  expect(settings({ column: numbered, texts: [keyed], choice: { relationId: "" } }).change).toEqual({ numberBy: null });
  expect(settings({ column: numbered, texts: [key] }).paused).toBe(true);
  expect(settings({ column: numbered, texts: null }).paused).toBe(false);
  expect(settings({ column: numbered, texts: [keyed], properties: [parent] }).paused).toBe(true);
  expect(settings({ column: numbered, texts: [keyed], properties: [{ ...project, config: { databaseId: "projects" } }] }).paused).toBe(true);
});

it("a refusal keeps the server's words and the projects it names, and those of any other route stay out", () => {
  const rows = [{ id: "web", title: "Website", key: "WEB", problem: "taken" }];
  const refused = apiError(409, { error: "project_keys_unfit", message: "The key of 1 row can't be used.", total: 1, rows });
  expect(refused.details).toMatchObject({ refusal: "The key of 1 row can't be used.", unfitKeys: { total: 1, rows } });
  expect(apiError(409, { error: "project_key_used", message: "Rows already have keys." }).details.refusal).toBe("Rows already have keys.");
  expect(apiError(409, { error: "something_else", message: "Secret" }).details).not.toHaveProperty("refusal");
  expect(apiError(500, { error: "project_key_used", message: "x" }).details).not.toHaveProperty("refusal");
});

function service(setMeaning: DatabaseTransport["setMeaning"]) {
  const context = { generation: "g1", session: "s1" };
  let ids = 0;
  const transport = { session: vi.fn(async () => "s1"), supportsItemKeys: () => true, numbering: vi.fn(async () => preview()), setMeaning } as unknown as DatabaseTransport;
  return { context, transport, numbering: new Numbering(transport, () => true, async () => ({ ...context }), () => "id-" + ++ids) };
}

it("sends a change without an answer again under the same name, and any other under a new one", async () => {
  const sent: string[] = [];
  const answers: (Error | undefined)[] = [
    new ConnectionError("timeout", { delivery: "unknown" }),
    undefined,
    new ConnectionError("timeout", { delivery: "unknown" }),
    new ConnectionError("api_error", { status: 409 }),
    undefined,
  ];
  const s = service(async (_database, _property, _change, { id }) => {
    sent.push(id);
    const error = answers.shift();
    if (error) throw error;
  });
  const save = (change: Parameters<Numbering["save"]>[2]) => s.numbering.save("tasks", "ref", change);
  await expect(save({ numberBy: by })).rejects.toThrow(ConnectionError);
  await save({ numberBy: by });
  expect(sent).toEqual(["id-1", "id-1"]);
  await expect(save({ numberBy: by })).rejects.toThrow(ConnectionError);
  await expect(save({ numberBy: null })).rejects.toThrow(ConnectionError);
  await save({ numberBy: null });
  expect(sent.slice(2)).toEqual(["id-2", "id-3", "id-4"]);
});

it("sends nothing under another sign-in than the one the copies are of, or while they are checked", async () => {
  const setMeaning = vi.fn(async () => {});
  const s = service(setMeaning);
  s.context.session = "s0";
  await expect(s.numbering.save("tasks", "ref", { numberBy: null })).rejects.toMatchObject({ code: "cancelled" });
  const none = new Numbering(s.transport, () => true, async () => undefined);
  await expect(none.save("tasks", "ref", { numberBy: null })).rejects.toMatchObject({ code: "cancelled" });
  expect(setMeaning).not.toHaveBeenCalled();
  expect(new Numbering({ ...s.transport, supportsItemKeys: () => false }, () => true, async () => undefined).supported()).toBe(false);
});
