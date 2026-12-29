import { expect, it } from "vitest";
import { csvBody, hasKeyColumn, mapCsv, maxCsvBytes, maxCsvRows, readCsv } from "../../src/import/csv";
import { importOptions } from "../../src/import/destinations";
import { importActions } from "../../src/import/entries";
import type { PageTree } from "../../src/sync";
import type { PageFrame, SpaceFrame } from "../../src/sync/types";
import { t } from "../../src/reuse/i18n";

it("matches the browser importer's delimiter, quoting, title column, casing and automatic column types", () => {
  const result = readCsv(
    '\uFEFFAmount; name ;NOTES;Days;Done;Fórmula;Amount;\r\n"€3,50";Task;"First\r\nSecond ""line""";5.6.2024;ja;ignored;duplicate;\r\n;;;;;;;',
  );
  expect(result).toHaveProperty("rows");
  if (!("rows" in result)) throw new Error("CSV fixture did not parse");
  expect(result.rows[1]?.[2]).toBe('First\r\nSecond "line"');
  const properties = [
    { name: "Name", type: "title" },
    { name: "Notes", type: "text" },
    { name: "Fórmula", type: "formula" },
  ];
  expect(mapCsv(result.rows, properties, true).map(({ action, target }) => [action, target?.type])).toEqual([
    ["create", "currency"],
    ["match", "title"],
    ["match", "text"],
    ["create", "date"],
    ["create", "checkbox"],
    ["ignore", undefined],
    ["ignore", undefined],
    ["ignore", undefined],
  ]);
  expect(mapCsv(result.rows, properties, false).map(({ action }) => action)).toEqual([
    "ignore",
    "match",
    "match",
    "ignore",
    "ignore",
    "ignore",
    "ignore",
    "ignore",
  ]);
  expect(
    mapCsv(
      [
        ["Unmatched", "Notes"],
        ["A", "B"],
      ],
      properties,
      true,
    )[0]?.target?.name,
  ).toBe("Name");
});

it("enforces 5,000 nonblank data rows and the encoded request size", () => {
  expect(readCsv("Name\n\n")).toEqual({ error: "emptyCsv" });
  expect(readCsv("Name\n" + "\nRow\n".repeat(maxCsvRows))).toHaveProperty("rows");
  expect(readCsv("Name\n" + "Row\n".repeat(maxCsvRows + 1))).toEqual({ error: "tooManyRows" });
  expect(readCsv("Name\n" + "é".repeat(maxCsvBytes / 2))).toEqual({ error: "csvTooLarge" });
});

it("rejects a row over the limit even when the file ends without a newline", () => {
  expect(readCsv("Name\n" + "Row\n".repeat(maxCsvRows) + "One last row")).toEqual({ error: "tooManyRows" });
});

it("removes the byte-order mark before parsing a quoted first column", () => {
  expect(readCsv('\uFEFF"First name",Quantity\n"Ada",2')).toEqual({
    rows: [
      ["First name", "Quantity"],
      ["Ada", "2"],
    ],
  });
});

it("offers only eligible catalog destinations to members and administrators with discovery enabled", () => {
  const root = (id: string, role: SpaceFrame["role"]): SpaceFrame => ({ type: "space", id, role, kind: "shared", name: id, order: 0, icon: null });
  const page = (id: string, role: PageFrame["role"], kind: PageFrame["kind"], pageType: string | null = null) => ({
    page: { type: "page" as const, id, role, kind, pageType, workspaceId: "read-only", parentId: null, title: id, position: 0, icon: null, tree: null },
    children: [],
  });
  const tree: PageTree = {
    spaces: [
      { space: root("write", "editor"), roots: [] },
      {
        space: root("read-only", "viewer"),
        roots: [
          page("viewer", "viewer", "page"),
          page("commenter", "commenter", "page"),
          page("editor", "editor", "page"),
          page("notebook", "full", "page", "notebook"),
          page("row", "full", "row"),
          page("database", "full", "database"),
        ],
      },
    ],
    shared: [],
    favorites: [],
    recents: [],
    sidebar: undefined,
  };
  const member = importOptions(tree, "member", true);
  expect(member.files.map(({ parentId }) => parentId)).toEqual([null, "editor", "database"]);
  expect(member.csv.map(({ databaseId }) => databaseId)).toEqual(["database"]);
  expect(importOptions(tree, "admin", true)).toEqual(member);
  expect(importOptions(tree, "guest", true).files).toEqual([]);
  expect(importOptions(tree, undefined, true).files).toEqual([]);
  expect(importOptions(tree, "member", false).files).toEqual([]);
  const entry = importActions(member.files, member.csv, true, t);
  expect(entry.spaces.get("read-only")?.[0]?.reason).toBe(t("mobileImport.online"));
  expect(entry.pages.has("viewer")).toBe(false);
  expect(entry.pages.get("database")?.map(({ id }) => id)).toEqual(["importFiles", "importCsv"]);
});

it("a file that starts with its ID column takes the title and the keys as the server does once it is asked about them", () => {
  const properties = [
    { name: "Name", type: "title" },
    { name: "ID", type: "unique_id" },
    { name: "Status", type: "select" },
  ];
  const map = (header: string[], keepKeys?: boolean, createColumns = true) =>
    mapCsv([header, header.map(() => "x")], properties, createColumns, keepKeys).map(({ action, target }) => [action, target?.name]);
  const file = ["id", "Status", "Summary"];
  expect(map(file, true)).toEqual([
    ["match", "ID"],
    ["match", "Status"],
    ["match", "Name"],
  ]);
  expect(map(file, false)[0]).toEqual(["ignore", undefined]);
  expect(map(file, false)[2]).toEqual(["match", "Name"]);
  // A job from before the question: the first column is the title, whatever it is called.
  expect(map(file)[0]).toEqual(["match", "Name"]);
  // Nothing but columns of the database: the first that holds no keys.
  expect(map(["ID", "Status"], true)).toEqual([
    ["match", "ID"],
    ["match", "Name"],
  ]);
  expect(map(["ID", "Name", "Summary", "ID"], true)).toEqual([
    ["match", "ID"],
    ["match", "Name"],
    ["create", "Summary"],
    ["ignore", undefined],
  ]);
  expect(hasKeyColumn([file], properties)).toBe(true);
  expect(hasKeyColumn([["Status"]], properties)).toBe(false);
  expect(csvBody("a", true)).toEqual({ csv: "a", createColumns: true });
  expect(csvBody("a", true, false)).toEqual({ csv: "a", createColumns: true, keepKeys: false });
});
