import * as Y from "yjs";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";

process.once(
  "message",
  async ({
    file,
    env,
    authorization,
    payload,
  }: {
    file: string;
    env: Record<string, string>;
    authorization: string;
    payload: { id: string; incarnation: string; updates: { id: string; update: string }[] };
  }) => {
    const app = await buildApp({ db: openDb(file), config: loadConfig(env) });
    await app.ready();
    app.collab.configuration.debounce = 60_000;
    app.collab.configuration.maxDebounce = 60_000;
    const room = await app.collab.openDirectConnection(payload.id);
    // A browser has the same update in memory, but it has not reached the debounce.
    await room.transact((doc) => Y.applyUpdate(doc, Buffer.from(payload.updates[0]!.update, "base64url")));
    const reply = await app.inject({ method: "POST", url: "/api/mobile/v1/documents/updates", headers: { authorization }, payload });
    process.send!({ status: reply.statusCode, body: reply.body }, () => process.exit(0));
  },
);
