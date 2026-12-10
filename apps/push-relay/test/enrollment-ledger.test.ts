import { setImmediate as yieldTurn } from "node:timers/promises";
import { expect, it } from "vitest";
import { createRelayHttpServer } from "../src/http.js";
import { createEnrolledRelay } from "../src/index.js";
import { closeHttp, listen, setupEnrolled } from "./enrollment-support.js";

it("purges expired budget rows in separate worker batches and admits a send between batches", async () => {
  const relay = await setupEnrolled({ limits: { alertRateRows: 32 } });
  const admission = createEnrolledRelay(relay.config, { role: "admission", now: relay.now });
  const ingress = createRelayHttpServer(admission.delivery);
  try {
    const origin = await listen(ingress);
    const active = await relay.enroll();
    await relay.until(() => relay.relay.store.sizes("challenge").pending === 0);
    const db = relay.relay.store.db;
    const time = relay.seconds();
    const expired = () => db.prepare("SELECT COUNT(*) AS n FROM delivery_usage WHERE space = 'admitAlert' AND until <= ?").get(time)!.n as number;
    db.prepare(
      `
      WITH RECURSIVE rows(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM rows WHERE i < 2600)
      INSERT INTO delivery_usage(space, scope, at, until, seq)
      SELECT 'admitAlert', printf('%080x', i), ?, ?, 1 FROM rows
    `,
    ).run(time - 3601, time - 1);
    expect(db.prepare("PRAGMA auto_vacuum").get()!.auto_vacuum).toBe(2);
    const originalPages = Number(db.prepare("PRAGMA page_count").get()!.page_count);
    expect(expired()).toBe(2600);

    relay.relay.delivery.tick();
    expect(expired()).toBe(2100);
    const send = relay.sendBody(active.capability);
    const response = await relay.signed(origin, "/v1/send", active.server, {
      action: "send",
      body: { ...send, instanceHandle: active.server.instanceHandle },
    });
    expect(response).toMatchObject({ code: 202, data: { status: "accepted" } });
    // The second connection committed while the worker still had a backlog.
    expect(expired()).toBe(2100);
    expect(db.prepare("SELECT COUNT(*) AS n FROM delivery_usage WHERE space = 'admitAlert' AND until > ?").get(time)!.n).toBe(4);

    const counts = [];
    for (let i = 0; i < 5; i++) {
      await yieldTurn();
      relay.relay.delivery.tick();
      counts.push(expired());
    }
    expect(counts).toEqual([1600, 1100, 600, 100, 0]);
    expect(Number(db.prepare("PRAGMA page_count").get()!.page_count)).toBeLessThan(originalPages);
  } finally {
    await closeHttp(ingress);
    await admission.delivery.stop();
    admission.store.close();
    await relay.close();
  }
});
