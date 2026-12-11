import { randomBytes, randomUUID } from "node:crypto";
import { createUser } from "../../../../../server/src/users.ts";
import { startConnectionServers } from "../../../../test/connection/real-server.mjs";

export async function deletionServer(options) {
  const local = await startConnectionServers(options);
  const instance = local.instances[0];
  const { issuer, app } = instance;
  const db = app.db.$client;
  const admin = db.prepare("SELECT id FROM users WHERE role = 'admin'").get().id;
  const user = async (label = "Throwaway") => {
    const input = {
      name: label,
      email: randomUUID() + "@example.test",
      password: randomBytes(18).toString("base64url"),
      locale: "en",
      role: "member",
    };
    return { ...input, ...(await createUser(app.db, input)) };
  };
  function block(account) {
    const id = randomUUID();
    const name = "Shared, with other members";
    db.prepare("INSERT INTO workspaces (id, name, kind) VALUES (?, ?, 'shared')").run(id, name);
    const add = db.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)");
    add.run(id, account.id, "owner");
    add.run(id, admin, "editor");
    return { id, name };
  }
  async function send(path, { method = "POST", body, browser, headers } = {}) {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const response = await local.transport({
      url: issuer + path,
      method,
      headers: {
        origin: issuer,
        ...(payload !== undefined && { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }),
        ...(browser?.size && { cookie: Array.from(browser, ([key, value]) => key + "=" + value).join("; ") }),
        ...headers,
      },
      body: payload,
    });
    for (const header of response.headers["set-cookie"] ?? []) {
      const match = /^([^=]+)=([^;]*)/.exec(header);
      if (browser && match) {
        if (match[2]) browser.set(match[1], match[2]);
        else browser.delete(match[1]);
      }
    }
    const json = response.headers["content-type"]?.startsWith("application/json");
    return { ...response, data: json && response.body ? JSON.parse(response.body) : undefined };
  }
  return { ...local, ...instance, db, admin, user, block, send };
}
