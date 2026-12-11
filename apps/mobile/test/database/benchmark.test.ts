import { loadavg, release } from "node:os";
import { expect, it } from "vitest";
import { dataset, device, fakeProjection, follow, selection } from "./fixture";

const measurement = () => ({ time: performance.now(), memory: process.memoryUsage(), load: loadavg() });
const mib = (bytes: number) => +(bytes / 1024 / 1024).toFixed(2);
const elapsed = (before: number, after: number) => +(after - before).toFixed(2);

it.runIf(process.env.NIBLOFT_DATABASE_BENCHMARK === "1")(
  "measures a 10,000 row × 40 property replica",
  async () => {
    const start = measurement();
    const frames = dataset(10_000, 40);
    const server = fakeProjection(frames, 500);
    const { model, close } = await device(server.transport);
    try {
      const begin = measurement();
      await follow(model);
      const applied = measurement();
      const view = model.openView(selection);
      await view.read(0, 100);
      const opened = measurement();
      expect(view.lastWork).toEqual({ evaluatedRows: 10_000, filterRows: 10_000, windowRows: 100 });

      await model.setCells(selection, "row-0", { amount: 20_000 });
      expect((await view.read(0, 100))?.rows[0]?.row.id).toBe("row-0");
      const edited = measurement();
      expect(view.lastWork).toEqual({ evaluatedRows: 1, filterRows: 1, windowRows: 100 });

      server.nextFrames(
        frames
          .filter((f) => f.type === "row")
          .slice(1, 101)
          .map((frame) => ({
            ...frame,
            row: { ...frame.row, values: { ...frame.row.values, amount: 19_000 } },
          })),
      );
      const deltaStart = measurement();
      await model.refresh(selection);
      await view.read(0, 100);
      const delta = measurement();
      expect(view.lastWork).toEqual({ evaluatedRows: 100, filterRows: 100, windowRows: 100 });

      process.stdout.write(
        JSON.stringify({
          node: process.version,
          os: release(),
          machine: process.arch,
          applyMs: elapsed(begin.time, applied.time),
          openMs: elapsed(applied.time, opened.time),
          editMs: elapsed(opened.time, edited.time),
          deltaMs: elapsed(deltaStart.time, delta.time),
          heapMiB: [start, begin, applied, opened, edited, delta].map(({ memory }) => mib(memory.heapUsed)),
          rssMiB: [start, begin, applied, opened, edited, delta].map(({ memory }) => mib(memory.rss)),
          load: [begin.load, delta.load],
        }) + "\n",
      );
      view.close();
    } finally {
      await close();
    }
  },
  60_000,
);
