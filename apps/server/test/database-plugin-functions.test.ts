import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { registerFormulaFunction } from "@nibloft/shared";
import { databaseProperties, pages } from "../src/db/schema.js";
import { makeApp, setupAdmin } from "./helpers.js";

it("retries a previously unavailable formula function after its plugin activates", async () => {
  const app = await makeApp();
  let unregister: (() => void) | undefined;
  try {
    const owner = await setupAdmin(app);
    const workspaceId = await owner.personalWorkspace();
    const res = await owner.post("/api/databases", { workspaceId, title: "Plugin formulas" });
    expect(res.statusCode, res.body).toBe(200);
    const databaseId = res.json().database.id as string;
    app.db.delete(databaseProperties).where(eq(databaseProperties.databaseId, databaseId)).run();
    app.db
      .insert(databaseProperties)
      .values([
        { id: "title", name: "Title", type: "title", databaseId, position: 0 },
        { id: "n", name: "N", type: "number", databaseId, position: 1 },
        { id: "f", name: "F", type: "formula", databaseId, position: 2, config: { expression: 'lateEvaluationFn(prop("N"))' } },
      ])
      .run();
    app.db
      .insert(pages)
      .values({ id: "row", kind: "row", parentId: databaseId, workspaceId, title: "Row", props: { n: 2 } })
      .run();
    const read = async () => {
      const result = await owner.get(`/api/databases/${databaseId}`);
      expect(result.statusCode, result.body).toBe(200);
      return result.json().database.rows[0].values.f;
    };
    expect(await read()).toMatchObject({ kind: "error", value: expect.stringContaining("lateEvaluationFn") });
    unregister = registerFormulaFunction("lateEvaluationFn", {
      min: 1,
      max: 1,
      help: "",
      run: ([value]) => (typeof value === "number" ? value * 10 : null),
    });
    expect(await read()).toEqual({ kind: "number", value: 20 });
    unregister();
    expect(await read()).toMatchObject({ kind: "error", value: expect.stringContaining("lateEvaluationFn") });
  } finally {
    unregister?.();
    await app.close();
  }
});
