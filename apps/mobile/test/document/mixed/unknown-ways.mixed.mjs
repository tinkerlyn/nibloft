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

  it("a block named like a part of the editor is refused, whether it is there already or comes in", async () => {
    // Tiptap's own, the page's, the shared document's.
    for (const name of ["commands", "delete", "slashCommands", "sharedDocument"]) {
      const id = await newPage(`Part ${name}`);
      const { context, page, errors } = await person();
      try {
        await start(page, id);
        await add(id, name);
        await page.locator("[role=status]", { hasText: NOTICE }).waitFor();
        await page.reload();
        await page.locator("[role=status]", { hasText: NOTICE }).waitFor();
        expect(await page.locator("[data-unknown-shown]").count(), name).toBe(0);
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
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

/** Where somebody types as the block arrives: in the line that says "the word goes on", with more lines than fit around it. */
const lines = (from, to) => Array.from({ length: to - from }, (_, i) => element("paragraph", `line ${from + i}`));
function storeLong(id) {
  const doc = new Y.Doc();
  doc.getXmlFragment("default").insert(0, [...lines(0, 30), element("paragraph", "the word goes on"), ...lines(30, 60)]);
  saveDocumentContent(app.db, id, encodeContent(doc));
  doc.destroy();
}
async function longPage(title) {
  const id = await owner.createPage(workspaceId, title);
  storeLong(id);
  return id;
}
/** Puts the block above everything, or below everything. */
const arrive = (id, name, where) => change(id, (body) => body.insert(where === "above" ? 0 : body.length, [element(name)]));
const line = (at) => at.locator("p", { hasText: /^the .* goes on$/ });
/** Waits until the server has the line with these words. */
const lineIs = (id, words) => {
  const now = () => /<paragraph[^>]*>(the [^<]*)<\/paragraph>/.exec(read(id))?.[1];
  return waitUntil(() => now() === `the ${words} goes on`, { what: `"the ${words} goes on" on the server` }).catch((error) => {
    throw new Error(`${error.message} It has "${now()}"`);
  });
};
/** Whether the keys go to this editor, which a new one gets a moment after it shows. */
const focused = (editor) => waitUntil(() => editor.evaluate((el) => el === document.activeElement), { what: "the focus in the editor", timeout: 10_000 });
const inView = (at) =>
  line(at).evaluate((el) => {
    const { top, bottom } = el.getBoundingClientRect();
    return top >= 0 && bottom <= innerHeight;
  });
async function putCursor(page, at, what) {
  await line(at).dblclick({ position: { x: 45, y: 8 } });
  expect(await page.evaluate(() => getSelection().toString().trim())).toBe("word");
  if (what === "cursor") await page.keyboard.press("ArrowRight");
}

/** Each opens a page with the line, and says where its editor is and which page holds the line. */
const PLACES = {
  "a page": async (page, title) => {
    const id = await longPage(title);
    await page.goto(`/page/${id}`);
    return { place: `${MAIN} ${EDITOR}`, id, outer: id };
  },
  "a synced block": async (page, title) => {
    const outer = await owner.createPage(workspaceId, title);
    const made = await owner.post(`/api/pages/${outer}/synced-blocks`, { content: [{ type: "paragraph", content: [{ type: "text", text: "x" }] }] });
    const id = made.json().id;
    storeLong(id);
    await owner.put(`/api/pages/${outer}/content`, {
      content: { type: "doc", content: [{ type: "syncedBlock", attrs: { sourceId: id } }, { type: "paragraph" }] },
    });
    await page.goto(`/page/${outer}`);
    return { place: `[data-synced-inner] ${EDITOR}`, id, outer };
  },
};

describe("typing goes on while a block arrives that the editor doesn't know", () => {
  const arrivals = Object.keys(PLACES).flatMap((where) =>
    ["cursor", "selection"].flatMap((what) => ["above", "below"].flatMap((side) => [1, 6].map((slow) => ({ where, what, side, slow })))),
  );
  it.concurrent.each(arrivals)("in $where, with a $what, $side it, slowed down $slow times", { timeout: 120_000 }, async ({ where, what, side, slow }) => {
    const { context, page, errors } = await person({ slow });
    try {
      const { place, id } = await PLACES[where](page, `Typing ${where} ${what} ${side} ${slow}`);
      const editor = page.locator(place);
      await line(editor).waitFor();
      await putCursor(page, editor, what);
      if (what === "cursor") await page.keyboard.type("s");
      await arrive(id, "future", side);
      await editor.locator('[data-unknown-shown="future"]').waitFor();
      await focused(editor);
      await page.keyboard.type("one");
      // Another kind, and one more at once: the editor is made again twice in a row.
      await arrive(id, "later", side);
      await arrive(id, "latest", side);
      await editor.locator('[data-unknown-shown="latest"]').waitFor();
      await focused(editor);
      await page.keyboard.type(" two");
      await lineIs(id, what === "cursor" ? "wordsone two" : "one two");
      expect(await inView(editor)).toBe(true);
      expect(await editor.locator("[data-unknown-shown]").count()).toBe(3);
      // What was typed before the editor was made again can still be undone.
      await waitUntil(async () => (await page.keyboard.press("ControlOrMeta+z"), await line(editor).innerText()) === "the word goes on", {
        what: "all of it to be undone",
      });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it.each(Object.keys(PLACES))("and nothing jumps when it can't be kept, in %s", async (where) => {
    const { context, page, errors } = await person();
    try {
      const { place, id } = await PLACES[where](page, `Refused ${where}`);
      const editor = page.locator(place);
      await line(editor).waitFor();
      await putCursor(page, editor, "cursor");
      await page.keyboard.type("s");
      await lineIs(id, "words");
      const selected = () => editor.evaluate((el) => [el.editor.state.selection.$head.parent.textContent, el.editor.state.selection.$head.parentOffset]);
      const at = await selected();
      for (const [side, name] of [
        ["above", "inline"],
        ["below", "bold"],
      ]) {
        await arrive(id, name, side);
        await page.locator("[role=status]", { hasText: NOTICE }).waitFor();
        await page.waitForTimeout(300);
        expect(await inView(editor)).toBe(true);
        expect(await selected()).toEqual(at);
      }
      await page.keyboard.type("nope");
      await page.waitForTimeout(300);
      await lineIs(id, "words");
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it.each(["future", "inline"])("in a synced block, when the page around it gets the block, named %s", async (name) => {
    const { context, page, errors } = await person();
    try {
      const { place, id, outer } = await PLACES["a synced block"](page, `Around ${name}`);
      const editor = page.locator(place);
      const shown = name === "future" ? page.locator('[data-unknown-shown="future"]') : page.locator("[role=status]", { hasText: NOTICE });
      await line(editor).waitFor();
      await putCursor(page, editor, "cursor");
      await page.keyboard.type("s");
      await arrive(outer, name, "above");
      await arrive(outer, name, "below");
      await page.keyboard.type("one", { delay: 100 });
      await page.waitForTimeout(300);
      await page.keyboard.type(" two");
      await lineIs(id, "wordsone two");
      expect(await inView(editor)).toBe(true);
      // Once somebody goes elsewhere, the page shows what came.
      await page.locator("body").click({ position: { x: 5, y: 5 } });
      await editor.evaluate((el) => el.blur());
      await shown.first().waitFor();
      await line(editor).waitFor();
      await lineIs(id, "wordsone two");
      expect(read(outer).split(`<${name} data="{}"></${name}>`).length).toBe(3);
      if (name === "future") {
        await page.locator(MAIN).locator(`${EDITOR} > p`).last().click();
        await page.keyboard.type("typed around");
        await waitUntil(() => read(outer).includes("typed around"), { what: "the page around it to take typing" });
      }
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("in a table's cell, when the page around it gets the block", async () => {
    const { context, page, errors } = await person();
    try {
      const outer = await owner.createPage(workspaceId, "Around a table");
      const table = (await owner.post("/api/databases", { workspaceId, title: "Cells" })).json().database.id;
      const column = (await owner.post(`/api/databases/${table}/properties`, { name: "Remark", type: "text" })).json().property.id;
      const row = (await owner.post(`/api/databases/${table}/rows`, { values: {} })).json().row.id;
      await owner.put(`/api/pages/${outer}/content`, {
        content: { type: "doc", content: [{ type: "databaseBlock", attrs: { pageId: table } }, { type: "paragraph" }] },
      });
      const remark = async () => (await owner.get(`/api/databases/${table}`)).json().database.rows.find(({ id }) => id === row).values[column];
      await page.goto(`/page/${outer}`);
      await page.getByRole("gridcell", { name: "Remark" }).first().click();
      await page.keyboard.type("one", { delay: 50 });
      await arrive(outer, "future", "above");
      await page.keyboard.type(" two", { delay: 100 });
      await page.waitForTimeout(300);
      await page.keyboard.type(" three");
      expect(await page.locator('[data-unknown-shown="future"]').count()).toBe(0);
      await page.keyboard.press("Enter");
      await waitUntil(async () => (await remark()) === "one two three", { what: "the cell to be saved" });
      await page.locator("body").click({ position: { x: 5, y: 5 } });
      await page.locator('[data-unknown-shown="future"]').waitFor();
      expect(read(outer).split('<future data="{}"></future>').length).toBe(2);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("but a synced block takes none once the page around it is locked, also one that takes none itself", async () => {
    const { context, page, errors } = await person();
    try {
      const { place, outer } = await PLACES["a synced block"](page, "Locked around");
      const editor = page.locator(place);
      await line(editor).waitFor();
      await arrive(outer, "inline", "below");
      await page.locator("[role=status]", { hasText: NOTICE }).first().waitFor();
      const takesTyping = () => editor.evaluate((el) => el.isContentEditable);
      await waitUntil(takesTyping, { what: "the synced block to take typing" });
      expect((await owner.patch(`/api/pages/${outer}`, { locked: true })).statusCode).toBe(200);
      await waitUntil(async () => !(await takesTyping()), { what: "the synced block to be locked with its page", timeout: 5_000 });
      expect((await owner.patch(`/api/pages/${outer}`, { locked: false })).statusCode).toBe(200);
      await waitUntil(takesTyping, { what: "the synced block to take typing again", timeout: 5_000 });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("also behind another window, and with a block selected", async () => {
    const { context, page, errors } = await person();
    try {
      const { place, id } = await PLACES["a page"](page, "Behind");
      const editor = page.locator(place);
      await line(editor).waitFor();
      await putCursor(page, editor, "cursor");
      // What the editor is told when somebody goes to another window: the document keeps its focus.
      await editor.evaluate((el) => el.dispatchEvent(new FocusEvent("blur")));
      await arrive(id, "future", "above");
      await editor.locator('[data-unknown-shown="future"]').waitFor();
      await focused(editor);
      await page.keyboard.type("s");
      await lineIs(id, "words");

      await change(id, (body) => body.insert(3, [new Y.XmlElement("horizontalRule")]));
      await editor.locator("hr").click();
      expect(await editor.evaluate((el) => el.editor.state.selection.node?.type.name)).toBe("horizontalRule");
      await arrive(id, "later", "above");
      await editor.locator('[data-unknown-shown="later"]').waitFor();
      await focused(editor);
      await page.keyboard.press("Backspace");
      await waitUntil(() => !read(id).includes("horizontalRule"), { what: "the divider to be deleted" });
      await lineIs(id, "words");
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("and the focus stays where it is, when the block comes to another place", async () => {
    const { context, page, errors } = await person();
    try {
      const [here, beside, kept] = [await longPage("Here"), await longPage("Beside"), await longPage("Kept")];
      const main = page.locator(`${MAIN} ${EDITOR}`);
      const side = page.locator(`${SIDE} ${EDITOR}`);
      await page.goto(`/page/${kept}`);
      await line(main).waitFor();
      await putCursor(page, main, "cursor");
      await inSidebar(page, here).click();
      await shows(page, here);
      await inSidebar(page, beside).click({ modifiers: ["Alt"] });
      await line(side).waitFor();
      await line(main).waitFor();
      // Both have had the cursor.
      await putCursor(page, side, "cursor");
      await putCursor(page, main, "cursor");
      await page.keyboard.type("s");
      await arrive(kept, "future", "above");
      await arrive(beside, "future", "above");
      await side.locator('[data-unknown-shown="future"]').waitFor();
      await page.waitForTimeout(300);
      await page.keyboard.type("one");
      await lineIs(here, "wordsone");
      await lineIs(beside, "word");
      // The other way round.
      await putCursor(page, side, "cursor");
      await arrive(here, "future", "above");
      await main.locator('[data-unknown-shown="future"]').waitFor();
      await page.waitForTimeout(300);
      await page.keyboard.type("s");
      await lineIs(beside, "words");
      // A field of the page itself.
      const title = page.locator(MAIN).getByRole("textbox", { name: /title/i }).first();
      await title.click();
      await page.keyboard.press("End");
      await arrive(here, "later", "below");
      await main.locator('[data-unknown-shown="later"]').waitFor({ state: "attached" });
      await page.waitForTimeout(300);
      expect(await title.evaluate((el) => el === document.activeElement || el.contains(document.activeElement))).toBe(true);
      await lineIs(here, "wordsone");
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it("in both panes that show the same page", async () => {
    const { context, page, errors } = await person();
    try {
      const { id } = await PLACES["a page"](page, "Twice");
      const [main, side] = [page.locator(`${MAIN} ${EDITOR}`), page.locator(`${SIDE} ${EDITOR}`)];
      await line(main).waitFor();
      await page.keyboard.press("ControlOrMeta+Shift+Backslash");
      await line(side).waitFor();
      let words = "word";
      for (const [editor, name] of [
        [main, "future"],
        [side, "later"],
        [main, "latest"],
      ]) {
        await line(editor).dblclick({ position: { x: 45, y: 8 } });
        await page.keyboard.press("ArrowRight");
        await arrive(id, name, "above");
        await editor.locator(`[data-unknown-shown="${name}"]`).waitFor();
        await focused(editor);
        await page.keyboard.type("s");
        await lineIs(id, (words += "s"));
      }
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
