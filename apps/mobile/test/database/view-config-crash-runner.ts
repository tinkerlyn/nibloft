import { createHash, randomBytes } from "node:crypto";
import { DatabaseModel } from "../../src/database/model";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine, type SyncTransport } from "../../src/sync";
import { replaceCatalog } from "../../src/sync/catalog";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";
import { at, dataset, fakeProjection, follow, generation, selection, session } from "./fixture";

async function run(directory: string, id: string) {
  const replica = await new ReplicaManager(nodeSql, nodeFiles(directory)).open(testIdentity);
  await replaceCatalog(
    replica,
    session,
    { incarnation: generation, seq: "0", proof: "0".repeat(43), frameCount: 1 },
    [{ type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null }],
    at,
  );
  const sync = SyncEngine.open(replica, {
    transport: { supportsViewCommands: () => true } as SyncTransport,
    digest: async (value: string) => createHash("sha256").update(value).digest(),
    randomBytes,
    now: () => at,
  });
  const transport = { ...fakeProjection(dataset(3, 5)).transport, supportsViews: () => true };
  const model = new DatabaseModel(replica, { accountId: testIdentity.accountId, sync, transport });
  await follow(model);
  await model.changeView(selection, { kind: "create", id, type: "list", name: "Before crash" });
  await model.changeView(selection, { kind: "update", id, patch: { name: "Recovered" } });
  process.kill(process.pid, "SIGKILL");
}

void run(process.argv[2]!, process.argv[3]!).catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
