import { beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { zonedInstant } from "@nibloft/shared";
import { automationRuns, automations, pages, rowCreationEvents, users } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let ws: string;
let db: string;
let statut: string;
let payeLe: string;
let echeance: string;
let note: string;

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  ws = await boris.personalWorkspace();
  db = (await boris.post("/api/databases", { workspaceId: ws, parentId: null, title: "Factures" })).json().database.id;
  const prop = async (name: string, type: string, config = {}) =>
    (await boris.post(`/api/databases/${db}/properties`, { name, type, config })).json().property.id;
  statut = await prop("Statut", "select", {
    options: [
      { id: "a", name: "À payer" },
      { id: "b", name: "Payé" },
    ],
  });
  payeLe = await prop("Payé le", "date");
  echeance = await prop("Échéance", "date");
  note = await prop("Note", "text");
});

const addRow = async (title: string, values: Record<string, unknown> = {}) =>
  (await boris.post(`/api/databases/${db}/rows`, { title, values })).json().row.id as string;
const values = async (row: string) => (await boris.get(`/api/databases/${db}/rows/${row}`)).json().row.values;
const automation = (body: unknown) => boris.post(`/api/databases/${db}/automations`, body);
const settle = () => app.automations.idle();
const readAutomations = async () => (await boris.get(`/api/databases/${db}/automations`)).json().automations;

async function inviteEditor() {
  const editor = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  const id = await editor.id();
  expect((await boris.put(`/api/pages/${db}/shares`, { userId: id, role: "editor" })).statusCode).toBe(200);
  return { editor, id };
}

describe("automations", () => {
  it.each(["resuming", "editing"] as const)("%s an automation makes it run as the editor", async (action) => {
    const { editor } = await inviteEditor();
    const target = (await boris.post("/api/databases", { workspaceId: ws, parentId: null, title: "Privé" })).json().database.id;
    expect((await editor.get(`/api/databases/${target}`)).statusCode).toBe(404);
    const steps = [
      { type: "update_row", values: { [note]: "{{user}}" } },
      { type: "add_row", databaseId: target, values: {} },
    ];
    const rowAdded = { type: "row_added" };
    const trigger = action === "resuming" ? rowAdded : { type: "property_changed", propertyId: note };
    const made = await automation({ enabled: false, trigger, steps });
    expect(made.statusCode).toBe(200);
    const path = `/api/automations/${made.json().automation.id}`;
    const changed =
      action === "resuming"
        ? await editor.post(`${path}/enabled`, { enabled: true })
        : await editor.put(path, { enabled: true, trigger: rowAdded, steps: [{ ...steps[0], values: { [note]: "Edited by {{user}}" } }, steps[1]] });
    expect(changed.statusCode).toBe(200);
    const row = await addRow("Source");
    await settle();
    expect((await values(row))[note]).toBe(action === "resuming" ? "Alice" : "Edited by Alice");
    expect((await boris.get(`/api/databases/${target}`)).json().database.rows).toHaveLength(0);
    expect(await readAutomations()).toMatchObject([{ enabled: true, createdByName: "Alice", runs: [{ rowId: row, error: expect.any(String) }] }]);
  });

  it("allows the author and an administrator to resume, and preserves the run account when paused", async () => {
    const { editor } = await inviteEditor();
    const made = await editor.post(`/api/databases/${db}/automations`, {
      enabled: false,
      trigger: { type: "row_added" },
      steps: [{ type: "update_row", values: { [note]: "{{user}}" } }],
    });
    expect(made.statusCode).toBe(200);
    const path = `/api/automations/${made.json().automation.id}/enabled`;
    expect((await editor.post(path, { enabled: true })).json().automation).toMatchObject({ enabled: true, createdByName: "Alice" });
    expect((await boris.post(path, { enabled: true })).json().automation).toMatchObject({ enabled: true, createdByName: "Alice" });
    expect((await boris.post(path, { enabled: false })).json().automation).toMatchObject({ enabled: false, createdByName: "Alice" });
    expect((await boris.post(path, { enabled: true })).json().automation).toMatchObject({ enabled: true, createdByName: "Boris" });
    expect((await values(await addRow("Source")))[note]).toBe("Boris");
  });

  it("checks a scoped token's access to targets before resuming", async () => {
    const shared = (await boris.post("/api/workspaces", { name: "Shared" })).json().workspace.id;
    const target = (await boris.post("/api/databases", { workspaceId: shared, parentId: null, title: "Target" })).json().database.id;
    const issued = await boris.post("/api/tokens", { name: "Source only", workspaceIds: [ws], readOnly: false, expiresInDays: null });
    expect(issued.statusCode, issued.body).toBe(200);
    const { token } = issued.json();
    const made = await automation({ enabled: false, trigger: { type: "row_added" }, steps: [{ type: "add_row", databaseId: target, values: {} }] });
    expect(made.statusCode).toBe(200);
    const path = `/api/automations/${made.json().automation.id}/enabled`;
    expect((await boris.post(path, { enabled: true }, { authorization: `Bearer ${token}` })).statusCode).toBe(404);
    expect(await readAutomations()).toMatchObject([{ enabled: false }]);
  });

  it.each(["disabled", "demoted to viewer"] as const)("pauses and records a reason when the author is %s", async (status) => {
    const { editor, id } = await inviteEditor();
    const made = await editor.post(`/api/databases/${db}/automations`, {
      trigger: { type: "row_added" },
      steps: [{ type: "update_row", values: { [note]: "Ran" } }],
    });
    expect(made.statusCode).toBe(200);
    const changed =
      status === "disabled"
        ? await boris.patch(`/api/admin/users/${id}`, { disabled: true })
        : await boris.put(`/api/pages/${db}/shares`, { userId: id, role: "viewer" });
    expect(changed.statusCode).toBe(200);
    const row = await addRow("Source");
    await settle();
    expect((await values(row))[note]).toBeNull();
    await addRow("Another row");
    const [paused] = await readAutomations();
    expect(paused).toMatchObject({ enabled: false, createdByName: "Alice", runs: [{ rowId: row, error: expect.stringMatching(/mise en pause/i) }] });
  });

  it("discards queued runs after their automation has been replaced", async () => {
    const { id } = await inviteEditor();
    const row = await addRow("Source");
    const made = await automation({ trigger: { type: "row_added" }, steps: [{ type: "update_row", values: { [note]: "{{user}}" } }] });
    expect(made.statusCode).toBe(200);
    const pending = app.automations.rowChanged({ databaseId: db, rowId: row, before: null, after: {} });
    // Replace the run account after matching the trigger and before the queue starts the run.
    app.db.update(automations).set({ createdBy: id }).where(eq(automations.id, made.json().automation.id)).run();
    await pending;
    expect((await values(row))[note]).toBeNull();
    expect(await readAutomations()).toMatchObject([{ enabled: true, createdByName: "Alice", runs: [] }]);
  });

  it("discards queued runs when deleting the author removes the automation", async () => {
    const { editor, id } = await inviteEditor();
    const row = await addRow("Source");
    const config = { trigger: { type: "row_added" }, steps: [{ type: "update_row", values: { [note]: "{{user}}" } }] };
    expect((await editor.post(`/api/databases/${db}/automations`, config)).statusCode).toBe(200);
    const pending = app.automations.rowChanged({ databaseId: db, rowId: row, before: null, after: {} });
    app.db.delete(users).where(eq(users.id, id)).run();
    await pending;
    expect((await values(row))[note]).toBeNull();
    expect(await readAutomations()).toEqual([]);
    expect((await automation(config)).statusCode).toBe(200);
    expect((await values(await addRow("Another row")))[note]).toBe("Boris");
  });

  it("runs steps on the row when one is added, or when a column takes a value", async () => {
    expect(
      (await automation({ name: "Nouvelle", trigger: { type: "row_added" }, steps: [{ type: "update_row", values: { [statut]: "À payer" } }] })).statusCode,
    ).toBe(200);
    const paid = (
      await automation({
        name: "Payée",
        trigger: { type: "property_changed", propertyId: statut, to: "payé" },
        steps: [{ type: "update_row", values: { [payeLe]: "2026-11-02", [note]: "{{row.title}} réglée" } }],
      })
    ).json().automation;
    // Its own changes set nothing off: this one would loop otherwise.
    await automation({ trigger: { type: "property_changed", propertyId: note, to: null }, steps: [{ type: "update_row", values: { [note]: "boucle" } }] });

    const row = await addRow("EDF");
    await settle();
    expect(await values(row)).toMatchObject({ [statut]: "a", [payeLe]: null });

    // Another value doesn't count; "Payé" does.
    await boris.patch(`/api/databases/${db}/rows/${row}`, { values: { [statut]: "a" } });
    await settle();
    expect((await values(row))[payeLe]).toBeNull();
    // The answer already holds what the automation changed.
    const res = await boris.patch(`/api/databases/${db}/rows/${row}`, { values: { [statut]: "b" } });
    expect(res.json().row.values[payeLe]).toEqual({ start: "2026-11-02", end: null });
    await settle();
    expect(await values(row)).toMatchObject({ [payeLe]: { start: "2026-11-02", end: null }, [note]: "EDF réglée" });

    const list = (await boris.get(`/api/databases/${db}/automations`)).json().automations;
    expect(list.find((a: { id: string }) => a.id === paid.id).runs).toMatchObject([{ rowId: row, rowTitle: "EDF", error: null }]);
    // The loop one never ran: changes made by automations don't count.
    expect(list[2].runs).toEqual([]);

    // Paused, it does nothing.
    await boris.post(`/api/automations/${paid.id}/enabled`, { enabled: false });
    const other = await addRow("Eau");
    await boris.patch(`/api/databases/${db}/rows/${other}`, { values: { [statut]: "b" } });
    await settle();
    expect((await values(other))[payeLe]).toBeNull();
  });

  it("computes formulas in step values: a task that repeats once done", async () => {
    // When the status becomes "Payé", the due date moves forward a month and the status resets.
    await automation({
      name: "Mensuelle",
      trigger: { type: "property_changed", propertyId: statut, to: "Payé" },
      steps: [
        {
          type: "update_row",
          values: {
            [echeance]: '{{= dateAdd(prop("Échéance"), 1, "mois")}}',
            [statut]: "À payer",
            [note]: '{{=prop("Note") + "+"}}{{row.title}}',
          },
        },
      ],
    });
    const row = await addRow("Loyer", { [echeance]: { start: "2027-01-31", end: null }, [statut]: "a" });
    await boris.patch(`/api/databases/${db}/rows/${row}`, { values: { [statut]: "b" } });
    await settle();
    expect(await values(row)).toMatchObject({ [echeance]: { start: "2027-02-28", end: null }, [statut]: "a", [note]: "+Loyer" });
    await boris.patch(`/api/databases/${db}/rows/${row}`, { values: { [statut]: "b" } });
    await settle();
    expect(await values(row)).toMatchObject({ [echeance]: { start: "2027-03-28", end: null }, [note]: "+Loyer+Loyer" });

    // A time stays the same local time.
    await boris.patch(`/api/databases/${db}/rows/${row}`, { values: { [echeance]: { start: "2027-03-28T09:30", end: null } } });
    await boris.patch(`/api/databases/${db}/rows/${row}`, { values: { [statut]: "b" } });
    await settle();
    expect((await values(row))[echeance]).toEqual({ start: "2027-04-28T09:30", end: null });

    // A formula that fails is logged as the run's error, and changes nothing.
    const broken = (
      await automation({
        trigger: { type: "property_changed", propertyId: note, to: "boom" },
        steps: [{ type: "update_row", values: { [payeLe]: '{{= prop("Nope")}}' } }],
      })
    ).json().automation;
    await boris.patch(`/api/databases/${db}/rows/${row}`, { values: { [note]: "boom" } });
    await settle();
    const runs = (await boris.get(`/api/databases/${db}/automations`)).json().automations.find((a: { id: string }) => a.id === broken.id).runs;
    expect(runs[0].error).toMatch(/Nope/);
    expect((await values(row))[payeLe]).toBeNull();
  });

  it("keeps double braces in a row's text as they are, with a formula as with a variable", async () => {
    const [byVariable, byFormula] = await Promise.all(
      ["Par variable", "Par formule"].map(async (name) => (await boris.post(`/api/databases/${db}/properties`, { name, type: "text" })).json().property.id),
    );
    const text = "{{user}} {{user.email}} {{me}} {{row.title}} {{= 1 + 1}}";
    await automation({
      trigger: { type: "row_added" },
      steps: [
        { type: "update_row", values: { [byVariable]: "{{row.Note}}", [byFormula]: '{{= prop("Note")}}' } },
        { type: "create_page", title: '{{= prop("Note")}}', content: '{{= prop("Note")}}' },
      ],
    });
    const row = await addRow("Idée", { [note]: text });
    await settle();
    expect(await values(row)).toMatchObject({ [byVariable]: text, [byFormula]: text });
    const made = app.db.select().from(pages).where(eq(pages.parentId, row)).get()!;
    expect(made.title).toBe(text);
    expect((await boris.get(`/api/pages/${made.id}/content`)).json().markdown).not.toMatch(/Boris|boris@/);
  });

  it("runs on a schedule, once per time, from when it was made until its last day", async () => {
    const pad = (n: number) => String(n).padStart(2, "0");
    const day = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    // Days ahead, so that the time of day the test runs at doesn't matter.
    const first = new Date(Date.now() + 10 * 86_400_000);
    const schedule = {
      type: "schedule",
      frequency: "daily",
      time: "08:00",
      timeZone: "Europe/Paris",
      startDate: day(first),
      endDate: day(new Date(first.getTime() + 86_400_000)),
    };
    // No row to change on a schedule.
    const noRow = await automation({ trigger: schedule, steps: [{ type: "update_row", values: { [note]: "x" } }] });
    expect(noRow.statusCode).toBe(400);
    expect((await automation({ trigger: { ...schedule, endDate: "2000-01-01" }, steps: [{ type: "add_row", databaseId: db, values: {} }] })).statusCode).toBe(
      400,
    );

    const daily = (
      await automation({
        name: "Quotidienne",
        trigger: schedule,
        steps: [{ type: "add_row", databaseId: db, values: { [note]: "Arroser {{today}}", [echeance]: '{{= dateAdd(today(), 1, "jour")}}' } }],
      })
    ).json().automation;
    expect(daily.trigger).toMatchObject({ type: "schedule", interval: 1, endDate: schedule.endDate });
    const rows = async () => (await boris.get(`/api/databases/${db}`)).json().database.rows as { title: string; values: Record<string, unknown> }[];

    // Before its time on its first day, nothing; at 8:00 (Paris) it runs once, however often the clock ticks.
    const at = (d: Date, hh: number, mm: number) => zonedInstant(d.getFullYear(), d.getMonth() + 1, d.getDate(), hh, mm, "Europe/Paris");
    await app.automations.tick(at(first, 7, 59));
    expect(await rows()).toHaveLength(0);
    await app.automations.tick(at(first, 8, 0));
    await app.automations.tick(at(first, 9, 30));
    const made = await rows();
    expect(made).toHaveLength(1);
    expect(made[0]!.values[note]).toMatch(/^Arroser \d{4}-\d{2}-\d{2}$/);
    expect(made[0]!.values[echeance]).toMatchObject({ start: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    const runs = (await boris.get(`/api/databases/${db}/automations`)).json().automations.find((a: { id: string }) => a.id === daily.id).runs;
    expect(runs).toMatchObject([{ rowId: null, error: null }]);

    // Past its last day, it stops.
    const later = new Date(first.getTime() + 3 * 86_400_000);
    await app.automations.tick(at(later, 8, 5));
    expect(await rows()).toHaveLength(1);
  });

  it("goes off once when a date arrives", async () => {
    await automation({
      name: "Relance",
      trigger: { type: "date_reached", propertyId: echeance },
      steps: [{ type: "update_row", values: { [note]: "À relancer" } }],
    });
    const pad = (n: number) => String(n).padStart(2, "0");
    const day = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const now = new Date(Date.now() + 2 * 86_400_000);
    now.setHours(10, 0, 0, 0);
    const due = await addRow("Loyer", { [echeance]: { start: day(now), end: null } });
    const later = await addRow("Assurance", { [echeance]: { start: `${day(now)}T11:30`, end: null } });
    await app.automations.tick(now);
    await app.automations.tick(now);
    expect((await values(due))[note]).toBe("À relancer");
    expect((await values(later))[note]).toBeNull();
    const runs = (await boris.get(`/api/databases/${db}/automations`)).json().automations[0].runs;
    expect(runs).toHaveLength(1);

    // Moving the date sets it off again, once it arrives.
    await boris.patch(`/api/databases/${db}/rows/${due}`, { values: { [note]: "", [echeance]: { start: `${day(now)}T09:45`, end: null } } });
    await app.automations.tick(now);
    expect((await values(due))[note]).toBe("À relancer");
  });

  it("logs failed steps, checks the trigger, and is only for the database's editors", async () => {
    const failing = (await automation({ trigger: { type: "row_added" }, steps: [{ type: "update_row", values: { [payeLe]: "pas une date" } }] })).json()
      .automation;
    await addRow("Gaz");
    await settle();
    const [run] = (await boris.get(`/api/databases/${db}/automations`)).json().automations[0].runs;
    expect(run.error).toMatch(/pas une date/);

    expect((await automation({ trigger: { type: "date_reached", propertyId: note }, steps: [{ type: "update_row", values: {} }] })).statusCode).toBe(400);
    expect(
      (await automation({ trigger: { type: "property_changed", propertyId: "nope", to: null }, steps: [{ type: "update_row", values: {} }] })).statusCode,
    ).toBe(400);
    expect((await automation({ trigger: { type: "row_added" }, steps: [] })).statusCode).toBe(400);

    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    await boris.put(`/api/pages/${db}/shares`, { userId: await alice.id(), role: "viewer" });
    expect((await alice.get(`/api/databases/${db}/automations`)).statusCode).toBe(404);
    expect((await alice.delete(`/api/automations/${failing.id}`)).statusCode).toBe(404);
    // Rows Alice can't edit stay out of her reach through an automation she can't set up.
    expect((await boris.delete(`/api/automations/${failing.id}`)).statusCode).toBe(200);
    expect((await boris.get(`/api/databases/${db}/automations`)).json().automations).toEqual([]);
  });
  it("keeps only the latest runs of a row-added automation once their rows' events are handled", async () => {
    const made = (await automation({ trigger: { type: "row_added" }, steps: [{ type: "update_row", values: { [note]: "Seen" } }] })).json().automation;
    const rows: string[] = [];
    for (let i = 0; i < 23; i++) rows.push(await addRow(`Row ${i}`));
    await app.automations.drainRowCreations();
    await settle();
    expect(app.db.select().from(rowCreationEvents).all()).toEqual([]);
    expect((await values(rows.at(-1)!))[note]).toBe("Seen");
    const runs = app.db.select().from(automationRuns).where(eq(automationRuns.automationId, made.id)).all();
    expect(runs).toHaveLength(20);
    expect(runs.map((r) => r.rowId)).toContain(rows.at(-1));
  });
});
