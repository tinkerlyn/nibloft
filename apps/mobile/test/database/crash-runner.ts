import { DatabaseReplica } from "../../src/database/model/replica";
import { mobileDatabaseFrameKey } from "../../src/reuse/database";
import { ReplicaManager } from "../../src/storage/manager";
import { dataset, fakeProjection, selection } from "./fixture";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";

const [, , directory, mode, step] = process.argv;
const frames = dataset(3, 5);
const stream = fakeProjection(frames);
const [removed, next] = frames.flatMap((f) => (f.type === "row" ? [f] : []));
stream.next([
  { op: "remove", key: mobileDatabaseFrameKey(removed!) },
  { op: "upsert", key: mobileDatabaseFrameKey(next!), frame: { ...next!, after: null } },
]);
let armed = false;
let writes = 0;
const driver: typeof nodeSql = {
  ...nodeSql,
  async open(directory) {
    const db = await nodeSql.open(directory);
    return {
      ...db,
      async run(sql, args) {
        const result = await db.run(sql, args);
        if (
          armed &&
          /^(INSERT INTO database_frames|DELETE FROM database_frames|UPDATE database_selections SET session)/.test(sql) &&
          ++writes === Number(step)
        ) {
          if (!(await db.inTransaction())) throw new Error("Process kill reached outside a SQLite transaction.");
          process.kill(process.pid, "SIGKILL");
        }
        return result;
      },
    };
  },
};

async function run() {
  const replica = await new ReplicaManager(driver, nodeFiles(directory!)).open(testIdentity);
  const model = new DatabaseReplica(replica, stream.transport);
  await model.follow(selection);
  if (mode === "delta") await model.refresh(selection);
  armed = true;
  await model.refresh(selection);
  await replica.close();
  throw new Error("Requested kill point was never reached.");
}

void run().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
