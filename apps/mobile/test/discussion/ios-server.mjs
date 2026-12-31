import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { Client, inviteUser } from "../../../server/test/helpers.ts";
import { startConnectionServers } from "../connection/real-server.mjs";

const sharp = createRequire(new URL("../../../server/package.json", import.meta.url))("sharp");
// `NIBLOFT_FIXTURE_WEB`: the folder of the built web app, served too, to compare. Its cookie is printed then.
const webDir = process.env.NIBLOFT_FIXTURE_WEB;
const fixture = await startConnectionServers({ webDir });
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
  // A comment with all that one can have: marks, a link to an item, code, a picture in the text, a file under it, reactions.
  const upload = async (name, bytes, type) => {
    const mark = "----comment-file";
    const head = `--${mark}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`;
    const payload = Buffer.concat([Buffer.from(head), bytes, Buffer.from(`\r\n--${mark}--\r\n`)]);
    const sent = await author.request("POST", "/api/pages/" + page + "/comments/files", payload, { "content-type": `multipart/form-data; boundary=${mark}` });
    if (sent.statusCode !== 200) throw new Error(sent.body);
    return sent.json().file.id;
  };
  const ridge = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><rect width="1600" height="900" fill="#bcd9ee"/>
    <circle cx="1240" cy="200" r="90" fill="#f7d774"/><path d="M0 900 420 300 760 700 1080 380 1600 900Z" fill="#4d7358"/><path d="M420 300 340 414 500 394Z" fill="#fff"/></svg>`);
  const files = [await upload("ridge.png", await sharp(ridge).png().toBuffer(), "image/png"), await upload("route.txt", Buffer.from("North ridge, then the hut.\n"), "text/plain")];
  const { database } = (await author.post("/api/databases", { workspaceId: workspace, title: "Field tasks" })).json();
  await author.post("/api/databases/" + database.id + "/properties", { name: "Ref", type: "unique_id", config: { prefix: "FIELD" } });
  const { row } = (await author.post("/api/databases/" + database.id + "/rows", { title: "Check the marker" })).json();
  await author.put("/api/pages/" + database.id + "/shares", { role: "commenter", userId: deviceId });
  // Its items have their comments on the page.
  const section = (kind) => ({ id: kind, kind, title: "", folded: false });
  const layouts = [{ id: "all", name: "", tabs: [{ id: "tab", name: "", main: ["text", "comments"].map(section), side: [] }] }];
  await author.put("/api/databases/" + database.id + "/presentation", { baseVersion: 0, document: { format: 1, layouts, properties: {} } });
  const said = await author.post("/api/pages/" + page + "/comments", {
    format: "markdown",
    files,
    body: `**Please look** at [@](/page/${row.id}) and *the photo*:\n\n![@](/api/comments/files/${files[0]})\n\n1. Compare \`N 46.2\` with [the map](https://maps.example/ridge)\n2. Write it down\n\n> As agreed on Monday\n\n\`\`\`\nlat = 46.2\nlon = 10.1  # a long line that goes on past the edge of a narrow column\n\`\`\``,
  });
  if (said.statusCode !== 200) throw new Error(said.body);
  const full = said.json().thread.comments[0].id;
  const react = (who, sign, given = true) => who[given ? "put" : "delete"]("/api/comments/" + full + "/reactions/" + sign, given ? {} : undefined);
  for (const [who, sign] of [[author, "thumbs_up"], [member, "thumbs_up"], [member, "rocket"]]) await react(who, sign);
  console.log(JSON.stringify({ issuer: instance.issuer, caPath: fixture.caPath, page, viewer, full, cookie: webDir && instance.cookie }));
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
    // `react heart` and `unreact heart`: what Luca gives the comment with the picture.
    if (/^(un)?react /.test(line)) console.log((await react(member, line.split(" ")[1], !line.startsWith("un"))).statusCode);
    if (line === "state") console.log((await author.get("/api/pages/" + page + "/comments")).body);
  }
} finally {
  await fixture.close();
}
