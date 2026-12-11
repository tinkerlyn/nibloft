import { createInterface } from "node:readline";
import { Client } from "../../../server/test/helpers.ts";
import { startConnectionServers } from "../connection/real-server.mjs";
import { initialState, start } from "../../src/plugins/timer/core/clock.ts";

const fixture = await startConnectionServers();
try {
  const instance = fixture.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  console.log(JSON.stringify({ issuer: instance.issuer, caPath: fixture.caPath }));
  const input = createInterface({ input: process.stdin });
  for await (const line of input) {
    const action = line.trim();
    if (action === "quit") {
      input.close();
      break;
    }
    const { state: current } = (await browser.get("/api/plugins/timer/state")).json();
    if (action === "state") {
      console.log(JSON.stringify(current));
      continue;
    }
    if (!["tracked", "idle", "focus"].includes(action)) continue;
    const now = Date.now();
    const state = action === "idle" ? initialState() : start({ ...initialState(), trackerId: action === "tracked" ? "test-tracker" : null }, now);
    const reply = await browser.put("/api/plugins/timer/state", { baseRev: current.rev, state });
    console.log(JSON.stringify({ status: reply.statusCode, state: reply.json().state }));
  }
} finally {
  await fixture.close();
}
