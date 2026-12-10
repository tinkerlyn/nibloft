import { createInterface } from "node:readline";
import { Client } from "../../../server/test/helpers.ts";
import { startConnectionServers } from "../connection/real-server.mjs";

const fixture = await startConnectionServers();
try {
  const instance = fixture.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  const page = await browser.createPage(await browser.personalWorkspace(), "R02 test page");
  const db = instance.app.db.$client;
  console.log(JSON.stringify({ issuer: instance.issuer, caPath: fixture.caPath, page }));
  const input = createInterface({ input: process.stdin });
  for await (const line of input) {
    switch (line.trim()) {
      case "offline":
        instance.setOffline(true);
        console.log("Closed network connections for mobile API");
        break;
      case "online":
        instance.setOffline(false);
        console.log("Opened network connections for mobile API");
        break;
      case "state":
        console.log(
          JSON.stringify({
            page: db.prepare("SELECT id, title FROM pages WHERE id = ?").get(page),
            receipts: db.prepare("SELECT count(*) AS count FROM mobile_command_receipts").get().count,
          }),
        );
        break;
      case "revoke": {
        const session = db.prepare("SELECT id FROM mobile_device_sessions LIMIT 1").get()?.id;
        if (!session) throw new Error("The iPad fixture did not sign in.");
        const ended = await browser.delete("/api/mobile/v1/sessions/" + session);
        if (ended.statusCode !== 204) throw new Error("Session revoke failed: " + ended.body);
        console.log("Local fixture device revoked");
        break;
      }
      case "quit":
        input.close();
        break;
    }
  }
} finally {
  await fixture.close();
}
