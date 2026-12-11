import { createHash, randomBytes } from "node:crypto";
import type { ClockReading } from "../../src/connection/credentials";
import { TimerController } from "../../src/plugins/timer/core/controller";
import type { AccountIdentity } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import type { SyncServices } from "../../src/sync/types";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const [, , directory, identity, reading] = process.argv;
const driver: typeof nodeSql = {
  ...nodeSql,
  async open(directory) {
    const db = await nodeSql.open(directory);
    return {
      ...db,
      async run(sql, args) {
        const result = await db.run(sql, args);
        if (sql.startsWith("INSERT INTO timer_log_claims")) {
          if (!(await db.inTransaction())) throw new Error("Claim outside a SQLite transaction.");
          process.stderr.write("Timer claim written in transaction\n", () => process.kill(process.pid, "SIGKILL"));
          await new Promise(() => undefined);
        }
        return result;
      },
    };
  },
};

async function run() {
  const replica = await new ReplicaManager(driver, nodeFiles(directory!)).open(JSON.parse(identity!) as AccountIdentity);
  const transport = {
    personal: { support: () => ({ timer: true, timerSync: true, timerTracking: true }) },
  } as SyncServices["transport"];
  const controller = new TimerController(
    replica,
    SyncEngine.open(replica, { transport, randomBytes, digest: async (value) => createHash("sha256").update(value).digest() }),
    {
      readClock: () => JSON.parse(reading!) as ClockReading,
      alerts: { scheduleTimerAlert: async () => {}, cancelTimerAlert: async () => {}, completeTimerAlert: async () => true },
      phaseEnded: () => {},
    },
  );
  await controller.setForeground(true);
  controller.dispose();
  await replica.close();
  throw new Error("The completion claim was not reached.");
}

void run().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
