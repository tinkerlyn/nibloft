import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import type { DatabaseData, DatabaseProperty } from "@nibloft/shared";
import { databaseProperties, pages } from "../src/db/schema.js";
import { makeApp, setupAdmin } from "./helpers.js";

it("returns the original computed cells for unusual formula dates in a named server zone", async () => {
  const priorZone = process.env.TZ;
  process.env.TZ = "Europe/Amsterdam";
  const app = await makeApp();
  try {
    const owner = await setupAdmin(app);
    const workspaceId = await owner.personalWorkspace();
    const response = await owner.post("/api/databases", { workspaceId, title: "Formula dates" });
    expect(response.statusCode).toBe(200);
    const { id } = (response.json() as { database: DatabaseData }).database;
    const cases = [
      { expression: 'parseDate("2026")', value: { kind: "date", value: "2026-01-01" } },
      { expression: 'format(parseDate("2026-03"))', value: { kind: "text", value: "01/03/2026" } },
      { expression: 'timestamp(parseDate("2026-03-08 02:30:00 Z"))', value: { kind: "number", value: 1772937000000 } },
      { expression: 'format(parseDate("+275760-09-12T23:59"))', value: { kind: "text", value: "12/09/275760 23:59" } },
      { expression: 'dateAdd(fromTimestamp(8640000000000000), -1, "days")', value: { kind: "date", value: "+275760-09-12T00:00:00.000Z" } },
    ];
    const properties: DatabaseProperty[] = cases.map(({ expression }, i) => ({
      id: `date.formula.${i}`,
      name: `Formula ${i + 1}`,
      type: "formula",
      config: { expression },
      position: i + 1,
    }));
    app.db.insert(databaseProperties).values(properties.map((property) => ({ ...property, databaseId: id }))).run();
    app.db.insert(pages).values({ id: "date.row", workspaceId, parentId: id, kind: "row", title: "Dates", props: {}, position: 0 }).run();

    const result = await owner.get(`/api/databases/${id}`);
    expect(result.statusCode, result.body).toBe(200);
    const row = (result.json() as { database: DatabaseData }).database.rows[0]!;
    expect(properties.map((property) => row.values[property.id])).toEqual(cases.map(({ value }) => value));

    // The original server returns a 500 if the formula produces an invalid instant.
    app.db.update(databaseProperties).set({ config: { expression: 'dateAdd(fromTimestamp(8640000000000000), 1, "days")' } })
      .where(eq(databaseProperties.id, properties[4]!.id)).run();
    expect((await owner.get(`/api/databases/${id}`)).statusCode).toBe(500);
  } finally {
    await app.close();
    if (priorZone === undefined) delete process.env.TZ;
    else process.env.TZ = priorZone;
  }
});
