import { createHash, randomBytes } from "node:crypto";
import { DatabaseModel } from "../../src/database/model/index";
import { commitDatabaseCell } from "../../src/database/writes";
import { ratingEdit } from "../../src/plugins/rating/value";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const [directory, serialized] = process.argv.slice(2);
const { identity, selection, rowId, ratingId, plugins } = JSON.parse(serialized);
const replica = await new ReplicaManager(nodeSql, nodeFiles(directory)).open(identity);
const offline = async (): Promise<never> => {
  throw new Error("Offline device");
};
const engine = SyncEngine.open(replica, {
  transport: { session: offline, snapshot: offline, changes: offline, commands: offline, revisions: offline },
  digest: async (bytes) => createHash("sha256").update(bytes).digest(),
  randomBytes,
});
const model = new DatabaseModel(replica, {
  accountId: identity.accountId,
  sync: engine,
  transport: { session: offline, page: offline },
  plugins: () => plugins,
});
const next = ratingEdit("3", { tap: 4 });
if (next !== "4") throw new Error("Unexpected native rating value");
const view = model.openView(selection);
const window = await view.readRowWindow(rowId);
if (!window) throw new Error("Rating row is unavailable");
const property = window.info.schema.properties.find((prop) => prop.id === ratingId)!;
await commitDatabaseCell(model, selection, window.info, true, rowId, property, next, undefined, "3");
const [{ id: command }] = await replica.read<{ id: string }>("SELECT id FROM sync_outbox");
const projected = await view.readRow(rowId);
if (projected?.row.values[ratingId] !== next) throw new Error("Local rating was not applied");
process.stdout.write(command + "\n", () => process.kill(process.pid, "SIGKILL"));
