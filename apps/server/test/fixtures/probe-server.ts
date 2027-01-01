/**
 * Loaded before src/index.ts in a process of its own (feature-work-restart.test.ts): gives the server the probe, whose work takes a
 * moment and writes into the table `probe_done` that it was done.
 */
import { setTimeout as wait } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { SPACE_FEATURES, type SpaceFeature } from "../../src/space-features.js";
import type { Delivery } from "../../src/event-delivery.js";
import { probe } from "../space-feature-fixture.js";

type Tx = Parameters<Parameters<Delivery["once"]>[1]>[0];
const work = async ({ once, event }: Pick<Delivery<never>, "once" | "event">, more?: (tx: Tx) => void) => {
  await wait(20);
  once("note", (tx) => {
    tx.run(sql`INSERT INTO probe_done (kind, page) VALUES (${event.kind}, ${event.pageId})`);
    more?.(tx);
  });
  await wait(5);
};
const feature: SpaceFeature = probe({
  ...{ routes: [], rounds: [], delivered: [] },
  // Each change of an item leads to a job about it.
  deliver: (delivery, { workspaceId }) => work(delivery as never, (tx) => start(tx, { workspaceId }, delivery.event.pageId!)),
  job: (delivery) => work(delivery as never),
  round: (_, delivery) => work(delivery as never),
});
let start: (tx: Tx, input: unknown, pageId: string) => void = () => undefined;
(SPACE_FEATURES as SpaceFeature[]).push({
  ...feature,
  handlers: (app) => {
    start = (tx, input, pageId) => void app.spaceFeatures.startJob(tx, "probe", "probe-job", input, { pageId });
    return feature.handlers!(app);
  },
});
