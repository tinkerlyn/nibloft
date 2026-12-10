import { statSync } from "node:fs";
import { expect, it } from "vitest";
import { kit } from "../review/kit.js";

it("I1 idle worker performs only coarse clock checkpoints and does not take a write lock each tick", async () => {
  const k = await kit();
  try {
    const { delivery, store } = k.build();
    delivery.tick();
    const before = Number(store.db.prepare("SELECT total_changes() AS c").get()!.c);
    const mtimes = new Set<number>();
    let writeTransactions = 0;
    const exec = store.db.exec.bind(store.db);
    store.db.exec = (sql) => {
      if (sql === "BEGIN IMMEDIATE") writeTransactions++;
      return exec(sql);
    };
    const started = performance.now();
    for (let i = 0; i < 100; i++) {
      k.advance(50);
      delivery.tick();
      mtimes.add(statSync(k.path).mtimeMs);
    }
    const after = Number(store.db.prepare("SELECT total_changes() AS c").get()!.c);
    console.log("I1 idle worker", {
      ticks: 100,
      rowChanges: after - before,
      writeTransactions,
      distinctFileMtimes: mtimes.size,
      msPerTick: (performance.now() - started) / 100,
    });
    expect(after - before).toBe(1);
    expect(writeTransactions).toBe(1);
    expect(store.relayTime()).toBe(k.now());
  } finally {
    await k.close();
  }
});
