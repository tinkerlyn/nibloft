import { once } from "node:events";
import { createServer } from "node:net";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import * as Y from "yjs";
import { removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { encodeContent, saveDocumentContent } from "../../../../server/src/collab.ts";
import { makeApp, setupAdmin } from "../../../../server/test/helpers.ts";
import { waitUntil, within } from "./wait.mjs";
import { launchBrowser } from "./web.mjs";

// Not about the iPad: every way a Document gets on screen in the web app, with a block that the web editor doesn't know.
// What such a page shows depended on which came first, its text or its editor. Each case also runs in a slowed-down
// browser. On plain HTTP at localhost, as `sign-in.mixed.mjs`: starting offline needs the real service worker.

/** What the page holds between two lines of text, and what the editor makes of it. */
const STATES = {
  known: { block: undefined },
  able: { block: "future", placeholder: true },
  refused: { block: "inline", notice: true },
  // Refused for a name that isn't in the schema: an extension's.
  taken: { block: "collaboration", notice: true },
};

let app, owner, launched, base, workspaceId;
beforeAll(async () => {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  base = `http://localhost:${port}`;
  app = await within(makeApp(undefined, { WEB_DIR: inject("mixedWebDir"), APP_URL: base }), "the server to start");
  owner = await setupAdmin(app);
  await owner.patch("/api/auth/me", { locale: "en" });
  app.server.listen(port, "127.0.0.1");
  await once(app.server, "listening");
  workspaceId = await owner.personalWorkspace();
  launched = await launchBrowser();
});
afterAll(async () => {
  await launched?.close();
  app.server.closeAllConnections();
  await app.close();
  app.db.$client.close();
  await removeTestTempDir(app.config.dataDir);
});

const element = (name, text) => {
  const el = new Y.XmlElement(name);
  if (text) el.insert(0, [new Y.XmlText(text)]);
  else el.setAttribute("data", "{}");
  return el;
};
/** A page with two lines, and the block between them. The page that a case is about has words of its own. */
function store(id, block, words = "it") {
  const doc = new Y.Doc();
  doc.getXmlFragment("default").insert(0, [element("paragraph", `above ${words}`), ...(block ? [element(block)] : []), element("paragraph", `below ${words}`)]);
  saveDocumentContent(app.db, id, encodeContent(doc));
  doc.destroy();
}
async function newPage(title, block, words) {
  const id = await owner.createPage(workspaceId, title);
  store(id, block, words);
  return id;
}
/** Somebody else puts the block into the open page. */
async function add(id, block) {
  if (!block) return;
  const other = await app.collab.openDirectConnection(id);
  await other.transact((doc) => doc.getXmlFragment("default").insert(1, [element(block)]));
  await other.disconnect();
}
/** The page as the server has it: open, or stored. */
function body(id) {
  const room = app.collab.documents.get(id);
  if (room) return Y.encodeStateAsUpdate(room);
  return new Uint8Array(app.db.$client.prepare("SELECT content_state AS state FROM pages WHERE id = ?").get(id).state);
}
const read = (id) => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, body(id));
  return doc.getXmlFragment("default").toString();
};

async function person({ slow = 1, worker = false } = {}) {
  const context = await within(
    launched.browser.newContext({ baseURL: base, locale: "en-US", viewport: { width: 1500, height: 900 }, serviceWorkers: worker ? "allow" : "block" }),
    "a new browser profile",
  );
  context.setDefaultTimeout(30_000);
  const [name, value] = owner.cookie.split(/=(.*)/s, 2);
  await context.addCookies([{ name, value, url: base }]);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  if (slow > 1) await (await context.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: slow });
  return { context, page, errors };
}
const inSidebar = (page, id) => page.locator(`aside a[href="/page/${id}"]`).first();
const shows = (page, id) => page.waitForURL(`**/page/${id}`);
/** Ready for a pointer or a key: the page before it is on screen. */
async function start(page, id) {
  await page.goto(`/page/${id}`);
  await page.locator(".nibloft-content", { hasText: "above" }).first().waitFor();
}
const EDITOR = ".nibloft-content";
const MAIN = '[data-pane="main"]';
const SIDE = '[data-pane="side"]';

/** Each opens `id`, whose block is there already unless the way adds it, and says where its editors are. */
const WAYS = {
  "a plain load": async ({ page, id }) => {
    await page.goto(`/page/${id}`);
    return [MAIN];
  },
  "a link that was pointed at first": async ({ page, id, from }) => {
    await start(page, from);
    await inSidebar(page, id).hover();
    // Loaded ahead: the server has it open, and a moment later the browser has it whole.
    await waitUntil(() => app.collab.documents.get(id)?.getConnectionsCount(), { what: "the page to load ahead" });
    await page.waitForTimeout(400);
    await inSidebar(page, id).click();
    return [MAIN];
  },
  "a link that is clicked at once": async ({ page, id, from }) => {
    await start(page, from);
    await inSidebar(page, id).evaluate((link) => link.click());
    return [MAIN];
  },
  "Back to a page kept open, which gained the block meanwhile": async ({ page, id, from, block }) => {
    store(id);
    await start(page, id);
    await inSidebar(page, from).click();
    await shows(page, from);
    await page.locator(MAIN).locator(EDITOR, { hasText: "above elsewhere" }).waitFor();
    await add(id, block);
    await page.waitForTimeout(300);
    await page.goBack();
    return [MAIN];
  },
  "both panes of the split view": async ({ page, id }) => {
    await start(page, id);
    await page.keyboard.press("ControlOrMeta+Shift+Backslash");
    return [MAIN, SIDE];
  },
  "the side pane": async ({ page, id, from }) => {
    await start(page, from);
    await inSidebar(page, id).click({ modifiers: ["Alt"] });
    return [SIDE];
  },
  "a synced block": async ({ page, id, from, block }) => {
    const made = await owner.post(`/api/pages/${from}/synced-blocks`, { content: [{ type: "paragraph", content: [{ type: "text", text: "x" }] }] });
    const synced = made.json().id;
    store(synced, block);
    await owner.put(`/api/pages/${id}/content`, {
      content: { type: "doc", content: [{ type: "syncedBlock", attrs: { sourceId: synced } }, { type: "paragraph" }] },
    });
    await page.goto(`/page/${id}`);
    return { places: ["[data-synced-inner]"], id: synced };
  },
  "an offline start": async ({ page, id, context }) => {
    await start(page, id);
    // As the app does once it has loaded (main.tsx). This harness's build, made under Vitest, leaves that out.
    await page.evaluate(() => navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready.then(() => undefined)));
    await page.waitForFunction(() => navigator.serviceWorker.controller);
    // Once more with the worker, which then has what the app is made of.
    await page.reload();
    await page.locator(EDITOR, { hasText: "above it" }).waitFor();
    await page.waitForTimeout(1500);
    await context.setOffline(true);
    await page.reload();
    return { places: [MAIN], online: () => context.setOffline(false) };
  },
  "text that comes late": async ({ page, id, context }) => {
    let release;
    const held = new Promise((resolve) => (release = resolve));
    await context.routeWebSocket(/collab/, (socket) => {
      const server = socket.connectToServer();
      server.onMessage(async (message) => {
        await held;
        socket.send(message);
      });
    });
    await page.goto(`/page/${id}`);
    await page.locator("aside").first().waitFor();
    await page.waitForTimeout(700);
    release();
    return [MAIN];
  },
  "a block that comes into the open page": async ({ page, id, block }) => {
    store(id);
    await start(page, id);
    await add(id, block);
    return [MAIN];
  },
  "a page switched while another loads": async ({ page, id, from, other }) => {
    await start(page, from);
    await inSidebar(page, id).waitFor();
    await page.evaluate((ids) => ids.forEach((id) => document.querySelector(`aside a[href="/page/${id}"]`).click()), [id, other, id]);
    return [MAIN];
  },
  "a page switched to and fro as it loads": async ({ page, id, from, other }) => {
    await start(page, from);
    for (const next of [id, other, id]) {
      await inSidebar(page, next).evaluate((link) => link.click());
      await page.waitForTimeout(40);
    }
    // The screen comes after the address, and a slow one may still show the first visit.
    await page.evaluate(() => new Promise((resolve) => requestIdleCallback(() => requestIdleCallback(() => resolve()))));
    return { places: [MAIN], leaves: true };
  },
};

const cases = Object.keys(WAYS).flatMap((way) => Object.keys(STATES).flatMap((state) => [1, 6].map((slow) => ({ way, state, slow }))));
/** More rounds find what depends on timing: `MIXED_ROUNDS=5`. */
const rounds = Array.from({ length: Number(process.env.MIXED_ROUNDS ?? 1) }, (_, i) => i + 1);

describe.each(rounds)("round %i", (round) => {
  it.concurrent.each(cases)("$way, $state, slowed down $slow times", { timeout: 120_000 }, async ({ way, state, slow }) => {
    const { block, placeholder = false, notice = false } = STATES[state];
    const title = `${round} ${way} ${state} ${slow}`;
    const [from, other, id] = [
      await newPage(`From ${title}`, undefined, "elsewhere"),
      await newPage(`Other ${title}`, undefined, "somewhere"),
      await newPage(`Page ${title}`, block),
    ];
    const { context, page, errors } = await person({ slow, worker: way === "an offline start" });
    try {
      const opened = await WAYS[way]({ page, context, id, from, other, block });
      const { places, online, leaves = false, id: shown = id } = Array.isArray(opened) ? { places: opened } : opened;
      const look = async (place) => {
        const at = page.locator(place);
        const editor = at.locator(EDITOR).first();
        await editor.locator("p", { hasText: "below it" }).waitFor();
        // What stays while the page does, also when its editor is made again.
        const visit = leaves && (await editor.evaluateHandle((el) => el.parentElement?.parentElement ?? el));
        if (placeholder) await at.locator(`[data-unknown-shown="${block}"]`).waitFor();
        if (notice) await at.locator("[role=status]", { hasText: "can't be edited here" }).waitFor();
        await waitUntil(async () => (await editor.getAttribute("contenteditable")) === String(!notice), {
          what: `the editor to be ${notice ? "read-only" : "open"}`,
        });
        // What it says stays said.
        await page.waitForTimeout(250);
        const says = {
          placeholders: await at.locator("[data-unknown-shown]").count(),
          notices: await at.locator("[role=status]", { hasText: "can't be edited here" }).count(),
          lines: await editor.locator("p", { hasText: "above it" }).count(),
        };
        // An earlier visit, which the app has left since: the one that counts is still to come.
        if (visit && !(await visit.evaluate((el) => el.isConnected))) return look(place);
        expect(says).toEqual({ placeholders: placeholder ? 1 : 0, notices: notice ? 1 : 0, lines: 1 });
      };
      for (const place of places) await look(place);
      const editor = page.locator(places.at(-1)).locator(EDITOR).first();
      const before = Buffer.from(body(shown));
      await editor.locator("p", { hasText: "below it" }).click();
      await page.keyboard.press("End");
      await page.keyboard.type(" typed");
      if (notice) {
        await page.waitForTimeout(400);
        await online?.();
        expect(Buffer.from(body(shown)).equals(before)).toBe(true);
      } else {
        await editor.locator("p", { hasText: "below it typed" }).waitFor();
        await online?.();
        // After a while offline, a browser takes up to half a minute to connect again.
        await waitUntil(() => read(shown).includes("below it typed"), { what: "the server to have what was typed", timeout: 60_000 });
        if (block) expect(read(shown)).toContain(`<${block} data="{}"></${block}>`);
      }
      expect(errors).toEqual([]);
    } finally {
      await within(context.close(), "the browser profile to close");
    }
  });
});

const NOTICE = "can't be edited here";
/** Somebody else changes the open page, as any client can. */
async function change(id, edit) {
  const other = await app.collab.openDirectConnection(id);
  await other.transact((doc) => edit(doc.getXmlFragment("default")));
  await other.disconnect();
}

describe("what another client writes", () => {
  it.each(["future", "pageLink"])("an attribute without end, on a %s, neither empties the window nor the page", async (name) => {
    for (const early of [true, false]) {
      const id = await newPage(`Attribute ${name} ${early}`);
      const { context, page, errors } = await person();
      try {
        const write = () =>
          change(id, (body) => {
            const block = element(name);
            // A shared type, which leads back to the whole document.
            block.setAttribute("odd", new Y.Map([["a", 1]]));
            body.insert(1, [block]);
          });
        if (early) await write();
        await start(page, id);
        if (!early) await write();
        await page.locator("[role=status]", { hasText: NOTICE }).waitFor();
        expect(await page.locator(EDITOR).first().innerText()).toMatch(/above it\s+below it/);
        const before = Buffer.from(body(id));
        await page.locator(EDITOR).locator("p", { hasText: "below it" }).click();
        await page.keyboard.type("nope");
        await page.waitForTimeout(400);
        expect(Buffer.from(body(id)).equals(before)).toBe(true);
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  });

  it("what an unknown block holds stays, in a shape that this version would tidy up", async () => {
    const id = await newPage("Inside");
    await change(id, (body) => {
      const block = element("future");
      block.insert(0, [element("paragraph", "kept"), new Y.XmlElement("bulletList")]);
      body.insert(1, [block]);
    });
    const { context, page } = await person();
    try {
      await start(page, id);
      await page.locator('[data-unknown-shown="future"]').waitFor();
      await page.locator("[role=status]", { hasText: NOTICE }).waitFor();
      await page.waitForTimeout(400);
      expect(read(id)).toContain('<future data="{}"><paragraph>kept</paragraph><bulletlist></bulletlist></future>');
    } finally {
      await context.close();
    }
  });

  it.each(["unknownBlock", "unknownInline"])("a block that calls itself %s doesn't blank a published page or an older version", async (name) => {
    const id = await newPage(`Named ${name}`, name);
    const link = JSON.stringify((await owner.put(`/api/pages/${id}/public-link`, {})).json());
    const token = /"(?:token|url)":"(?:[^"]*\/)?([\w-]+)"/.exec(link)[1];
    // The version with the block is kept as this one takes its place.
    await owner.put(`/api/pages/${id}/content`, {
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "above, later" }] }] },
    });
    const version = (await owner.get(`/api/pages/${id}/history`)).json().versions.at(-1).id;
    await owner.post(`/api/pages/${id}/history/${version}/restore`);
    const { context, page, errors } = await person();
    try {
      const whole = async (at) => {
        await at.locator(EDITOR, { hasText: "below it" }).waitFor();
        expect(await at.locator(EDITOR).locator("[data-unknown-shown]").count()).toBe(1);
      };
      await page.goto(`/p/${token}`);
      await whole(page);
      await start(page, id);
      await page.getByRole("button", { name: "Page history" }).click();
      const dialog = page.locator("[data-history]");
      await dialog.locator("input[type=checkbox]").uncheck();
      await dialog.locator("[data-version]").last().click();
      await whole(dialog);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

it("an unknown block that was cut can't be pasted on another page, which says so, but later in its own", async () => {
  const [id, elsewhere] = [await newPage("Cut from", "future"), await newPage("Pasted on", undefined, "elsewhere")];
  const { context, page, errors } = await person();
  const paste = async (words) => {
    await page.locator(EDITOR).locator("p", { hasText: words }).click();
    await page.keyboard.press("End");
    await page.keyboard.press("ControlOrMeta+v");
  };
  const lost = page.getByText("A block could not be pasted here.");
  try {
    await start(page, id);
    await page.locator("[data-unknown-shown]").click();
    await page.keyboard.press("ControlOrMeta+x");
    await waitUntil(() => !read(id).includes("future"), { what: "the block to be cut" });

    await inSidebar(page, elsewhere).click();
    await page.locator(EDITOR, { hasText: "above elsewhere" }).waitFor();
    await paste("below elsewhere");
    await lost.waitFor();
    // The page that was left is no longer kept open: it is loaded anew.
    await page.evaluate(() => dispatchEvent(new Event("offline")));
    await waitUntil(() => !app.collab.documents.get(id)?.getConnectionsCount(), { what: "the first page to be let go" });
    await lost.waitFor({ state: "detached" });

    await inSidebar(page, id).click();
    await page.locator(EDITOR, { hasText: "above it" }).waitFor();
    await paste("below it");
    await page.locator('[data-unknown-shown="future"]').waitFor();
    await waitUntil(() => read(id).includes('<future data="{}"></future>'), { what: "the block to be back" });
    expect(await lost.count()).toBe(0);
    expect(read(elsewhere)).not.toContain("future");
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
