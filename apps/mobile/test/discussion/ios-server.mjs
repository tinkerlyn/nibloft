import { createInterface } from "node:readline";
import { Client, inviteUser } from "../../../server/test/helpers.ts";
import { startConnectionServers } from "../connection/real-server.mjs";

const fixture = await startConnectionServers();
try {
  const instance = fixture.instances[0];
  const device = new Client(instance.app);
  device.cookie = instance.cookie;
  const author = await inviteUser(instance.app, device, { name: "Amara Chen", email: "amara@fixture.test", password: "fixture-password" });
  const member = await inviteUser(instance.app, device, { name: "Luca Rossi", email: "luca@fixture.test", password: "fixture-password" });
  const workspace = await author.personalWorkspace();
  const page = await author.createPage(workspace, "Field notes");
  const viewer = await author.createPage(workspace, "Read-only page");
  const deviceId = await device.id();
  for (const [id, role] of [
    [page, "commenter"],
    [viewer, "viewer"],
  ]) {
    const shared = await author.put("/api/pages/" + id + "/shares", { role, userId: deviceId });
    if (shared.statusCode !== 200) throw new Error(shared.body);
  }
  await author.put("/api/pages/" + page + "/shares", { role: "commenter", userId: await member.id() });
  const thread = (
    await author.post("/api/pages/" + page + "/comments", { body: `<@${await member.id()}> can you check the notes from the north ridge?` })
  ).json().thread;
  await member.post("/api/comments/threads/" + thread.id + "/replies", {
    body: "The trail marker and the map now agree. I added the coordinates to the notes.",
  });
  const done = (await member.post("/api/pages/" + page + "/comments", { body: "Can we move the equipment list below the map?" })).json().thread;
  await author.post("/api/comments/threads/" + done.id + "/resolve", { resolved: true });
  await author.post("/api/pages/" + viewer + "/comments", { body: "The map is ready to use during tomorrow’s field visit." });
  console.log(JSON.stringify({ issuer: instance.issuer, caPath: fixture.caPath, page, viewer }));
  const input = createInterface({ input: process.stdin });
  for await (const line of input) {
    if (line === "quit") break;
    if (line === "offline" || line === "online") instance.setOffline(line === "offline");
    if (line === "revoke") {
      const result = await author.delete("/api/pages/" + page + "/shares/" + deviceId);
      console.log(JSON.stringify({ accessRevoked: result.statusCode === 200 }));
    }
    if (line.startsWith("edit ")) {
      const [, id, ...words] = line.split(" ");
      const result = await device.patch("/api/comments/" + id, { body: words.join(" ") });
      console.log(JSON.stringify({ edited: result.statusCode === 200 }));
    }
    if (line === "state") console.log((await author.get("/api/pages/" + page + "/comments")).body);
  }
} finally {
  await fixture.close();
}
