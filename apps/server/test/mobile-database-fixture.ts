import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { expect } from "vitest";
import type { CellValue, DatabaseProperty, MobileDatabaseCursor, MobileDatabaseFrame, MobileDatabasePage, PropertyConfig, PropertyType } from "@nibloft/shared";
import { databaseProperties, databaseViews, pages, workspaces, workspaceMembers } from "../src/db/schema.js";
import { Client, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

export const PATH = "/api/mobile/v1/database";
export const fixture = JSON.parse(readFileSync(new URL("./fixtures/mobile-database-source.json", import.meta.url), "utf8")) as {
  clock: string;
  timeZone: string;
  databases: Record<string, Record<string, [PropertyType, string, PropertyConfig]>>;
  rows: { id: string; parentId: string; title: string; props: Record<string, unknown>; deleted?: boolean }[];
  expected: Record<string, object>;
};

export function responsePage(response: LightMyRequestResponse): MobileDatabasePage {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

export function applyPage(frames: Map<string, MobileDatabaseFrame>, reply: MobileDatabasePage) {
  for (const change of reply.changes) {
    if (change.op === "remove") expect(frames.delete(change.key)).toBe(true);
    else frames.set(change.key, change.frame);
  }
}

type RowFrame = Extract<MobileDatabaseFrame, { type: "row" }>;
/** A row's frame as it was before contract 3: with its empty cells, and the value of a relation a second time as computed. */
export function twiceOver(frame: RowFrame, properties: readonly DatabaseProperty[]): RowFrame {
  const values: Record<string, CellValue> = {};
  const computed: RowFrame["computed"] = {};
  for (const { id, type } of properties) {
    if (type === "formula" || type === "rollup") continue;
    values[id] = frame.row.values[id] ?? null;
    if (type === "relation") computed[id] = { value: values[id] };
  }
  for (const { id, type } of properties) if (type === "formula" || type === "rollup") computed[id] = frame.computed[id] ?? { value: null };
  return { ...frame, row: { ...frame.row, values }, computed };
}

export function deviceDatabase(app: FastifyInstance, headers: Record<string, string>) {
  return (mode: "projection" | "changes" = "projection", selection: Record<string, string> = {}, cursor?: MobileDatabaseCursor) => {
    const query = new URLSearchParams({ databaseId: "source", ...selection, ...(cursor && { generation: cursor.generation, position: cursor.position }) });
    return app.inject({ method: "GET", url: `${PATH}/${mode}?${query}`, headers });
  };
}

export async function collect(read: ReturnType<typeof deviceDatabase>, selector: Record<string, string> = {}) {
  const frames = new Map<string, MobileDatabaseFrame>();
  let page = responsePage(await read("projection", selector));
  const watermark = page.watermark;
  for (;;) {
    for (const change of page.changes) expect(frames.has(change.key)).toBe(false);
    applyPage(frames, page);
    if (!page.more) return { frames, page };
    page = responsePage(await read("projection", selector, page.cursor));
    expect(page.watermark).toEqual(watermark);
  }
}

export async function seedDatabase(app: FastifyInstance) {
  const owner = await setupAdmin(app);
  const ownerId = await owner.id();
  const anon = new Client(app);
  const date = new Date(fixture.clock);
  app.db.transaction((db) => {
    db.insert(workspaces)
      .values([
        { id: "shared-space", kind: "shared", name: "Shared" },
        { id: "private-space", kind: "shared", name: "Hidden" },
      ])
      .run();
    db.insert(workspaceMembers)
      .values(["shared-space", "private-space"].map((workspaceId) => ({ workspaceId, userId: ownerId, role: "owner" as const })))
      .run();
    for (const [id, fields] of Object.entries(fixture.databases)) {
      db.insert(pages)
        .values({
          id,
          workspaceId: id === "hidden" ? "private-space" : "shared-space",
          kind: "database",
          title: `Database ${id}`,
          createdAt: date,
          updatedAt: date,
        })
        .run();
      db.insert(databaseProperties)
        .values(Object.entries(fields).map(([field, [type, name, config]], position) => ({ id: field, databaseId: id, type, name, config, position })))
        .run();
    }
    db.insert(pages)
      .values(
        fixture.rows.map(({ deleted, ...row }, position) => ({
          ...row,
          position,
          workspaceId: row.parentId === "hidden" ? "private-space" : "shared-space",
          kind: "row" as const,
          createdAt: date,
          updatedAt: date,
          deletedAt: deleted ? date : null,
        })),
      )
      .run();
    db.insert(pages).values({ id: "host", workspaceId: "shared-space", kind: "page", title: "Host", createdAt: date, updatedAt: date }).run();
    db.insert(databaseViews)
      .values([
        { id: "main-view", databaseId: "source", name: "Main", type: "table", config: { filters: [] }, position: 0 },
        {
          id: "linked-view",
          databaseId: "source",
          name: "Linked",
          type: "board",
          config: { filters: [{ propertyId: "amount", op: "gt", value: 5 }] },
          position: 0,
          ownerPageId: "host",
          ownerBlockId: "block-a",
        },
        {
          id: "other-view",
          databaseId: "source",
          name: "Other",
          type: "gallery",
          config: { sorts: [{ propertyId: "amount", dir: "desc" }] },
          position: 0,
          ownerPageId: "host",
          ownerBlockId: "block-b",
        },
      ])
      .run();
  });
  const renamed = await owner.patch("/api/databases/target/properties/target-price", { name: "Renamed price" });
  expect(renamed.statusCode, renamed.body).toBe(200);
  expect(app.db.select().from(databaseProperties).where(eq(databaseProperties.id, "target-doubled")).get()?.config).toEqual({
    expression: 'prop("Renamed price") * 2',
  });
  return { owner, anon, headers: (reader: Client) => signInDevice(anon, reader).then(({ access_token }) => bearer(access_token)) };
}
