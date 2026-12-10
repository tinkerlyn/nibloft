import { parentPort, workerData } from "node:worker_threads";
import type { MobileCommandBatch } from "@nibloft/shared";
import { openDb } from "../src/db/index.js";
import { createCommandStore } from "../src/mobile/commands/store.js";
import { actionHandler } from "../src/mobile/parity/actions/execute.js";
import { deviceCredential } from "../src/mobile/sessions/store.js";

const { file, secret, gate, batch, access, appUrl } = workerData as {
  file: string;
  secret: string;
  gate: SharedArrayBuffer;
  batch: MobileCommandBatch;
  access: string;
  appUrl?: string;
};

const db = openDb(file);
parentPort!.postMessage("ready");
Atomics.wait(new Int32Array(gate), 0, 0);
try {
  const action = appUrl ? actionHandler({ config: { appSecret: secret, appUrl }, collab: null }) : undefined;
  const result = createCommandStore(db, secret, action).execute(batch, (tx) => {
    const found = deviceCredential(tx, access);
    if (found.error) throw new Error(found.error);
    return { userId: found.principal.user.id, sessionId: found.principal.sessionId };
  });
  parentPort!.postMessage(result);
} finally {
  db.$client.close();
}
