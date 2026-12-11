import { CaptureQueue } from "../../src/capture/queue";
import { ReplicaManager } from "../../src/storage/manager";
import { identity } from "../downloads/fixtures";
import { nodeFiles, nodeSql } from "../storage/node-driver";

async function main() {
  const root = process.argv[2]!;
  const replica = await new ReplicaManager(nodeSql, nodeFiles(root)).open(identity);
  await new CaptureQueue(replica).confirm({ text: "The process died after Add" }, "confirmed");
  process.kill(process.pid, "SIGKILL");
}

void main();
