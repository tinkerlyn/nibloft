import { randomBytes } from "node:crypto";
import { mobileActionPayloads, mobileActionRevisionSchema, mobileCommandResultsSchema } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { describe, expect, it, vi } from "vitest";
import { localNow } from "../src/automations.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

function uuid(time: number) {
  const clock = time.toString(16).padStart(12, "0");
  const random = randomBytes(9).toString("hex");
  return `${clock.slice(0, 8)}-${clock.slice(8)}-7${random.slice(0, 3)}-8${random.slice(3, 6)}-${random.slice(6)}`;
}

const clockCases = [
  ["button east of UTC", "button.press", "2026-12-11T00:30:00+01:00", "2026-12-10T23:30:00Z", "2026-12-11T00:30"],
  ["form west of UTC", "form.submit", "2026-12-10T23:30:00-08:00", "2026-12-11T07:30:00Z", "2026-12-10T23:30"],
  ["future press fallback", "button.press", "2026-12-11T00:30:00+01:00", "2026-12-10T23:10:00Z", "2026-12-11T00:10"],
  ["old press fallback", "form.submit", "2026-12-10T23:20:00-08:00", "2026-12-11T07:30:00Z", "2026-12-10T23:30"],
] as const;

describe.each(["UTC", "America/Los_Angeles"])("mobile action wall clock with server TZ %s", (zone) => {
  it.each(clockCases)("matches web results for a %s", async (_label, type, now, applyTime, wallClock) => {
    vi.stubEnv("TZ", zone);
    vi.useFakeTimers({ toFake: ["Date"] });
    const instant = new Date(applyTime);
    vi.setSystemTime(instant);
    let app: FastifyInstance | undefined;
    try {
      expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(zone);
      app = await makeApp();
      const web = await setupAdmin(app);
      const device = new Client(app);
      const credentials = bearer((await signInDevice(device, web)).access_token);
      const workspaceId = await web.personalWorkspace();
      const database = ok(await web.post("/api/databases", { workspaceId, title: "Dates" })).database.id;
      const title = ok(await web.get(`/api/databases/${database}`)).database.properties.find((property: { type: string }) => property.type === "title").id;
      const due = ok(await web.post(`/api/databases/${database}/properties`, { name: "Due", type: "date" })).property.id;
      const automationClock = ok(await web.post(`/api/databases/${database}/properties`, { name: "Automation clock", type: "text" })).property.id;

      const automation = ok(
        await web.post(`/api/databases/${database}/automations`, {
          trigger: { type: "row_added" },
          steps: [{ type: "update_row", values: { [automationClock]: "{{now}}" } }],
        }),
      ).automation.id;

      const pageId = await web.createPage(workspaceId, "Press");
      const source = { kind: "block", pageId, blockId: "clock" };
      ok(
        await web.put(`/api/pages/${pageId}/content`, {
          content: {
            type: "doc",
            content: [
              {
                type: "buttonBlock",
                attrs: {
                  id: source.blockId,
                  config: {
                    form: type === "form.submit" ? { fields: [{ type: "text", id: "answer", label: "Answer" }] } : null,
                    steps: [
                      {
                        type: "add_row",
                        databaseId: database,
                        values: {
                          [title]: '{{today}} | {{now}} | {{= formatDate(today(), "YYYY-MM-DD")}} | {{= formatDate(now(), "YYYY-MM-DD HH:mm")}}',
                          [due]: "today",
                        },
                      },
                    ],
                  },
                },
              },
            ],
          },
        }),
      );

      async function revision(source: Record<string, string>) {
        return mobileActionRevisionSchema.parse(
          ok(await device.request("GET", `/api/mobile/v1/actions/revisions?${new URLSearchParams(source)}`, undefined, credentials)),
        );
      }
      const { incarnation, revision: definitionRevision } = await revision(source);
      const form = {};
      const webResult = ok(await web.post("/api/buttons/run", { source, now: wallClock, form }));
      const command = { id: uuid(instant.getTime()), type, base: {}, dependsOn: [], payload: { source, now, form, definitionRevision } };
      const [outcome] = mobileCommandResultsSchema.parse(
        ok(
          await device.post(
            "/api/mobile/v1/commands",
            {
              incarnation,
              commands: [command],
            },
            credentials,
          ),
        ),
      ).outcomes;
      expect(outcome).toMatchObject({ outcome: "applied", action: { now: wallClock } });
      if (outcome?.outcome !== "applied") throw new Error("Action did not apply");
      const row = app.db.$client.prepare("SELECT title, props FROM pages WHERE id = ?");
      const mobileRowId = outcome.action!.created[0]!.id;
      const saved = row.get(mobileRowId) as { title: string; props: string };
      expect(saved).toEqual(row.get(webResult.created[0].id));
      const serverClock = localNow(instant);
      const day = wallClock.slice(0, 10);
      expect(saved.title).toBe(`${day} | ${wallClock} | ${serverClock.slice(0, 10)} | ${serverClock.replace("T", " ")}`);
      expect(JSON.parse(saved.props)).toMatchObject({ [due]: { start: day }, [automationClock]: serverClock });

      const run = await revision({ kind: "automation", databaseId: database, automationId: automation });
      const resumed = mobileCommandResultsSchema.parse(
        ok(
          await device.post(
            "/api/mobile/v1/commands",
            {
              incarnation,
              commands: [
                {
                  id: uuid(instant.getTime()),
                  type: "automation.run",
                  base: {},
                  dependsOn: [],
                  payload: { databaseId: database, automationId: automation, rowId: mobileRowId, now, definitionRevision: run.revision },
                },
              ],
            },
            credentials,
          ),
        ),
      ).outcomes;
      expect(resumed).toMatchObject([{ outcome: "applied", action: { now: serverClock } }]);
    } finally {
      await app?.close();
      app?.db.$client.close();
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });
});

it.each(["button.press", "form.submit"] as const)("%s requires an explicit offset no larger than fourteen hours", (type) => {
  const schema = mobileActionPayloads[type].shape.now;
  for (const suffix of ["Z", "+00:00", "-08:00", "+13:59", "-13:59", "+14:00", "-14:00"]) {
    expect(schema.safeParse(`2026-12-11T00:30:00${suffix}`).success, suffix).toBe(true);
  }
  for (const suffix of ["", ":00", ":00+14:01", ":00-14:01", ":00+15:00", ":00-15:00", ":00+00:60"]) {
    expect(schema.safeParse(`2026-12-11T00:30${suffix}`).success, suffix).toBe(false);
  }
});
