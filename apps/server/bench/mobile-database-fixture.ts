import type { Db } from "../src/db/index.js";
import { databaseProperties, databaseViews, pages, workspaceMembers, workspaces } from "../src/db/schema.js";

export function seedDatabaseCost(
  db: Db,
  ownerId: string,
  instant: Date,
  rowsA: number,
  rowsB: number,
  linksPerRow: number,
  {
    clock = false,
    uuid = false,
    targetIndex = (row, link) => (row * linksPerRow + link) % rowsB,
  }: {
    clock?: boolean;
    uuid?: boolean;
    targetIndex?: (row: number, link: number) => number;
  } = {},
) {
  const rowId = (i: number) => (uuid ? `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` : `a${i}`);
  db.transaction((db) => {
    db.insert(workspaces).values({ id: "s", kind: "shared", name: "Cost fixture" }).run();
    db.insert(workspaceMembers).values({ workspaceId: "s", userId: ownerId, role: "owner" }).run();
    for (const id of ["A", "B"]) {
      db.insert(pages).values({ id, workspaceId: "s", kind: "database", title: id, createdAt: instant, updatedAt: instant }).run();
      db.insert(databaseViews)
        .values({ id: `${id}-v`, databaseId: id, name: "Main", type: "table", config: {}, position: 0 })
        .run();
    }
    db.insert(databaseProperties)
      .values([
        { id: "a-t", databaseId: "A", name: "Name", type: "title", config: {}, position: 0 },
        { id: "a-n", databaseId: "A", name: "N", type: "number", config: {}, position: 1 },
        { id: "a-r", databaseId: "A", name: "Links", type: "relation", config: { databaseId: "B" }, position: 2 },
        {
          id: "a-sum",
          databaseId: "A",
          name: "Sum",
          type: "rollup",
          config: { relationPropertyId: "a-r", targetPropertyId: "b-n", rollupFunction: "sum" },
          position: 3,
        },
        { id: "a-f", databaseId: "A", name: "F", type: "formula", config: { expression: clock ? "now()" : 'prop("N") * 2' }, position: 4 },
        { id: "a-l", databaseId: "A", name: "L", type: "formula", config: { expression: 'map(prop("Links"), current.prop("D"))' }, position: 5 },
        { id: "b-t", databaseId: "B", name: "Name", type: "title", config: {}, position: 0 },
        { id: "b-n", databaseId: "B", name: "N", type: "number", config: {}, position: 1 },
        { id: "b-d", databaseId: "B", name: "D", type: "formula", config: { expression: 'prop("N") * 3' }, position: 2 },
      ])
      .run();
    if (clock)
      db.insert(databaseProperties)
        .values([
          { id: "b-clock", databaseId: "B", name: "B clock", type: "formula", config: { expression: "today()" }, position: 3 },
          {
            id: "a-related-clock",
            databaseId: "A",
            name: "Related clock",
            type: "formula",
            config: { expression: 'map(prop("Links"), current.prop("B clock"))' },
            position: 6,
          },
          {
            id: "a-roll-clock",
            databaseId: "A",
            name: "Roll clock",
            type: "rollup",
            config: { relationPropertyId: "a-r", targetPropertyId: "b-clock", rollupFunction: "show_original" },
            position: 7,
          },
          {
            id: "a-local-clock",
            databaseId: "A",
            name: "Local clock",
            type: "formula",
            config: { expression: 'formatDate(prop("F"), "HH:mm:ss")' },
            position: 8,
          },
        ])
        .run();
    const insert = db.insert(pages);
    for (let i = 0; i < rowsB; i += 500)
      insert
        .values(
          Array.from({ length: Math.min(500, rowsB - i) }, (_, k) => ({
            id: `b${i + k}`,
            parentId: "B",
            workspaceId: "s",
            kind: "row" as const,
            title: `B ${i + k}`,
            props: { "b-n": i + k },
            position: i + k,
            createdAt: instant,
            updatedAt: instant,
          })),
        )
        .run();
    for (let i = 0; i < rowsA; i += 500)
      insert
        .values(
          Array.from({ length: Math.min(500, rowsA - i) }, (_, k) => ({
            id: rowId(i + k),
            parentId: "A",
            workspaceId: "s",
            kind: "row" as const,
            title: `A ${i + k}`,
            props: { "a-n": i + k, "a-r": Array.from({ length: linksPerRow }, (_, j) => `b${targetIndex(i + k, j)}`) },
            position: i + k,
            createdAt: instant,
            updatedAt: instant,
          })),
        )
        .run();
  });
  return rowId;
}
