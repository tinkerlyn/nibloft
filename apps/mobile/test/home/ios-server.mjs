// A local Nibloft for checking Home on the iPad simulator, seeded like a real account: three spaces, recently visited
// pages, favorites, dated to-dos, an agenda database on the Upcoming events widget and a reading list widget.
//
//   node --import ./apps/server/node_modules/tsx/dist/loader.mjs apps/mobile/test/home/ios-server.mjs [webDir]
//
// Prints {"issuer","caPath","web"} once seeded. The web build (if given) is also served over plain HTTP on
// 127.0.0.1:3103 for side-by-side screenshots; open /__home/sign-in there to get the owner's browser session.
// Standard input accepts `offline`, `online` and `quit`, as the sync fixture does.
import { createServer } from "node:http";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { startConnectionServers } from "../connection/real-server.mjs";

const webDir = process.argv[2];
const fixture = await startConnectionServers({ webDir });

function json(response, status = 200) {
  if (response.status !== status) throw new Error(`${response.status}: ${response.body}`);
  return response.body ? JSON.parse(response.body) : undefined;
}

const day = (offset, time) => {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  const text = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  return time ? `${text}T${time}` : text;
};

const paragraph = (text) => ({ type: "paragraph", content: [{ type: "text", text }] });
const todo = (text, date, checked = false) => ({
  type: "taskItem",
  attrs: { checked },
  content: [{ type: "paragraph", content: [{ type: "text", text: text + " " }, ...(date ? [{ type: "dateMention", attrs: { date } }] : [])] }],
});

let webServer;
const upgraded = new Set();
try {
  const instance = fixture.instances[0];
  const send = instance.browser;
  const call = async (method, path, body, status) => json(await send(method, path, body), status);
  const me = (await call("GET", "/api/auth/me")).user;
  await call("PATCH", "/api/auth/me", { name: "Mira" });
  const personal = (await call("GET", "/api/workspaces")).workspaces.find(({ kind }) => kind === "personal").id;
  const space = async (name, icon) => {
    const { workspace } = await call("POST", "/api/workspaces", { name });
    await call("PATCH", `/api/workspaces/${workspace.id}`, { icon });
    return workspace.id;
  };
  const studies = await space("Studies", "🎓");
  const home = await space("Home life", "🏡");

  const page = async (workspaceId, title, icon, content, parentId = null) => {
    const { page } = await call("POST", "/api/pages", { workspaceId, title, parentId });
    if (icon) await call("PATCH", `/api/pages/${page.id}`, { icon });
    if (content) await call("PUT", `/api/pages/${page.id}/content`, { content: { type: "doc", content } });
    return page.id;
  };

  const thesis = await page(studies, "Thesis outline", "📘", [
    paragraph("Chapters and their state."),
    {
      type: "taskList",
      content: [todo("Send chapter 2 to Prof. Laine", day(1)), todo("Fix the figure numbering", day(-1)), todo("Read the reviewer notes", null)],
    },
  ]);
  const biology = await page(studies, "Cell biology lecture notes", "🧬", [paragraph("Mitochondria, membranes and transport.")]);
  const exam = await page(studies, "Exam revision plan", "🗓️", [
    { type: "taskList", content: [todo("Past paper 2024", day(3)), todo("Flashcards: enzymes", day(0)), todo("Book the study room", day(6))] },
  ]);
  const groceries = await page(home, "Groceries", "🛒", [
    { type: "taskList", content: [todo("Oat milk", null), todo("Coffee beans", day(2)), todo("Bread", null, true)] },
  ]);
  const trip = await page(home, "Lisbon trip", "✈️", [paragraph("Flights, places to stay, things to see.")]);
  const recipes = await page(home, "Recipes to try", "🍲", [paragraph("Shakshuka, dal, focaccia.")]);
  const journal = await page(personal, "Journal", "📓", [paragraph("Morning pages.")]);
  const ideas = await page(personal, "Ideas", "💡", [paragraph("Small projects for the winter.")]);
  const budget = await page(personal, "Budget 2027", "💶", [{ type: "taskList", content: [todo("Renew the insurance", day(9))] }]);

  // Databases: an agenda for the Upcoming events widget and a reading list for the Database rows widget.
  const database = async (workspaceId, title, icon, columns) => {
    const { database } = await call("POST", "/api/databases", { workspaceId, title });
    await call("PATCH", `/api/pages/${database.id}`, { icon });
    const ids = {};
    for (const [name, type] of columns) ids[name] = (await call("POST", `/api/databases/${database.id}/properties`, { name, type })).property.id;
    return { id: database.id, ids };
  };
  const agenda = await database(studies, "Agenda", "📅", [["When", "date"]]);
  for (const [title, when] of [
    ["Seminar: protein folding", day(0, "14:00")],
    ["Lab session", day(1, "09:30")],
    ["Supervisor meeting", day(2, "11:00")],
    ["Library books due", day(5)],
    ["Conference abstract deadline", day(12)],
    ["Old lecture", day(-3)],
  ])
    await call("POST", `/api/databases/${agenda.id}/rows`, { title, values: { [agenda.ids.When]: { start: when, end: null } } });
  const reading = await database(personal, "Reading list", "📚", [["Read", "checkbox"]]);
  for (const [title, read] of [
    ["The Song of the Cell", false],
    ["Thinking in Systems", true],
    ["A Pattern Language", false],
    ["Braiding Sweetgrass", false],
    ["The Overstory", false],
    ["Middlemarch", false],
    ["Gödel, Escher, Bach", false],
  ])
    await call("POST", `/api/databases/${reading.id}/rows`, { title, values: { [reading.ids.Read]: read } });

  // The home page, made as on a first web visit, with its Upcoming widget pointed at the agenda and a reading list
  // below the favorites, as a user would arrange it.
  const { pageId: homePage } = await call("GET", "/api/home");
  await call("PUT", `/api/pages/${homePage}/content`, {
    content: {
      type: "doc",
      content: [
        { type: "recentPages" },
        { type: "tasksList", attrs: { limit: 5 } },
        { type: "upcomingEvents", attrs: { sources: [{ databaseId: agenda.id, propertyId: null, color: "red" }], days: 14 } },
        { type: "favoritesList" },
        { type: "databaseRows", attrs: { databaseId: reading.id, viewId: null, limit: 5 } },
        { type: "paragraph" },
      ],
    },
  });

  for (const id of [thesis, exam, journal, budget, agenda.id]) await call("PUT", `/api/favorites/${id}`, {});
  // Visits, oldest first, so the thesis is the most recent.
  for (const id of [ideas, recipes, budget, trip, groceries, journal, biology, agenda.id, exam, thesis]) await call("GET", `/api/pages/${id}`);

  let web;
  if (webDir) {
    const session = instance.cookie.split("=", 2)[1];
    const server = (webServer = createServer((req, res) => {
      if (req.url === "/__home/sign-in") {
        res.writeHead(302, { "set-cookie": `nibloft_session=${session}; Path=/; HttpOnly; SameSite=Lax`, location: "/" });
        res.end();
        return;
      }
      instance.app.server.emit("request", req, res);
    }));
    // The web editor's collaboration socket.
    server.on("upgrade", (req, socket, head) => {
      upgraded.add(socket);
      socket.on("close", () => upgraded.delete(socket));
      instance.app.server.emit("upgrade", req, socket, head);
    });
    server.listen(3103, "127.0.0.1");
    await once(server, "listening");
    web = "http://127.0.0.1:3103";
  }
  console.log(JSON.stringify({ issuer: instance.issuer, caPath: fixture.caPath, web, user: me.id }));

  const input = createInterface({ input: process.stdin });
  for await (const line of input) {
    const command = line.trim();
    if (command === "offline" || command === "online") {
      instance.setOffline(command === "offline");
      console.log(command === "offline" ? "Closed network connections for mobile API" : "Opened network connections for mobile API");
    } else if (command === "quit") input.close();
  }
} finally {
  webServer?.closeAllConnections();
  webServer?.close();
  for (const socket of upgraded) socket.destroy();
  await fixture.close();
}
