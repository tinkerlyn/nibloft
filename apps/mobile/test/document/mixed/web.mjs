import { appendFileSync } from "node:fs";
import { chromium } from "playwright-core";
import { limited, waitUntil, within } from "./wait.mjs";

/**
 * The real web client: the built web app in headless Chromium, signed in with a session cookie, typing into the real
 * TipTap editor with key events and read back from the page. The browser process is started here and stopped here,
 * by its process ID; `NIBLOFT_MIXED_PID_LOG` names a file each browser's process ID is appended to.
 */

/** Whether a process with this ID still exists. */
export function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

export async function launchBrowser() {
  let server;
  try {
    server = await within(chromium.launchServer({ headless: true }), "Chromium to start");
  } catch (error) {
    throw new Error(
      `Chromium could not start. Install Playwright's browser with \`pnpm --filter @nibloft/mobile exec playwright-core install --only-shell chromium\`.\n${error.message}`,
    );
  }
  const pid = server.process().pid;
  if (process.env.NIBLOFT_MIXED_PID_LOG) appendFileSync(process.env.NIBLOFT_MIXED_PID_LOG, `${pid}\n`);
  const browser = await within(chromium.connect(server.wsEndpoint()), "the connection to Chromium");
  return {
    browser,
    pid,
    async close() {
      await within(browser.close(), "the browser to close").catch(() => undefined);
      await within(server.close(), `browser process ${pid} to stop`);
      await waitUntil(() => !running(pid), { what: `browser process ${pid} to exit`, timeout: 10_000 });
    },
  };
}

/** Page-side helpers, installed in every page as `window.__mixed`. They only read the editor, never change it. */
function pageHelpers() {
  const editor = () => document.querySelector(".ProseMirror")?.editor;
  const extension = (name) => editor()?.extensionManager.extensions.find((item) => item.name === name);
  const doc = () => extension("collaboration")?.options.document;
  const provider = () => extension("collaborationCaret")?.options.provider;
  /** Plain text of a Yjs XML tree: text inserts in order, a line break after each element that holds text. */
  const plain = (type) => {
    let text = "";
    for (const child of type.toArray()) {
      if (typeof child.toDelta === "function") {
        for (const op of child.toDelta()) if (typeof op.insert === "string") text += op.insert;
      } else {
        const inner = plain(child);
        text += inner;
        if (inner && !inner.endsWith("\n")) text += "\n";
      }
    }
    return text;
  };
  window.__mixed = {
    ready: () => {
      const current = provider();
      return !!editor() && !!current && current.isSynced && !current.hasUnsyncedChanges;
    },
    xml: () => doc().getXmlFragment("default").toString(),
    plain: () => plain(doc().getXmlFragment("default")),
    dom: () => document.querySelector(".ProseMirror")?.innerText ?? "",
    /** The text the page draws, without what the editor adds to it: a to-do's checkbox label, other people's names. */
    drawn: () => {
      const copy = document.querySelector(".ProseMirror")?.cloneNode(true);
      for (const added of copy?.querySelectorAll("label, .collaboration-carets__label") ?? []) added.remove();
      return copy?.textContent ?? "";
    },
    /** Whom the badges above the page name, by their titles. */
    people: () => [...document.querySelectorAll('[title$=" is on the page"]')].map((badge) => badge.title.slice(0, -" is on the page".length)),
    /** Other people's carets in the text: the name each shows, and the text of its block before it. */
    carets: () =>
      [...document.querySelectorAll(".ProseMirror .collaboration-carets__caret")].map((caret) => {
        const range = document.createRange();
        range.setStart(caret.closest("p, h1, h2, h3, li"), 0);
        range.setEndBefore(caret);
        return { name: caret.textContent.replaceAll("\u2060", ""), after: range.toString().replaceAll("\u2060", "") };
      }),
    json: () => editor().getJSON(),
    editable: () => editor().isEditable,
    clientID: () => doc().clientID,
    /** The state vector, read from the store: client ID to the next clock. */
    stateVector: () =>
      Object.fromEntries(
        [...doc().store.clients].map(([client, structs]) => {
          const last = structs[structs.length - 1];
          return [client, last.id.clock + last.length];
        }),
      ),
    /** The state vector and the deleted ranges, as `seen` in model.mjs computes them. */
    seen: () => {
      const vector = {};
      const deleted = {};
      for (const [client, structs] of doc().store.clients) {
        const last = structs[structs.length - 1];
        vector[String(client)] = last.id.clock + last.length;
        const ranges = [];
        for (const struct of structs) {
          if (!struct.deleted) continue;
          const previous = ranges[ranges.length - 1];
          if (previous && previous[0] + previous[1] === struct.id.clock) previous[1] += struct.length;
          else ranges.push([struct.id.clock, struct.length]);
        }
        if (ranges.length) deleted[String(client)] = ranges;
      }
      return { vector, deleted };
    },
    /** Whether this browser's own client wrote anything into the document. */
    wrote: () => doc().store.clients.has(doc().clientID),
    /** The ProseMirror position right after the first occurrence of `needle` in a text node, or before it. */
    position: (needle, before, after = 0) => {
      let found = null;
      editor().state.doc.descendants((node, pos) => {
        if (found !== null || !node.isText) return found === null;
        const at = node.text.indexOf(needle, Math.max(0, after - pos));
        if (at >= 0) found = pos + at + (before ? 0 : needle.length);
        return false;
      });
      return found;
    },
    /** The ProseMirror position at the end of the text of the top-level block at `index`. */
    blockEnd: (index) => {
      let found = null;
      editor().state.doc.forEach((node, offset, at) => {
        if (at === index) found = offset + node.nodeSize - 1;
      });
      return found;
    },
    /** The text of the block the selection ends in, with `|` at each end of the selection. */
    selection: () => {
      const { from, to, empty, $head } = editor().state.selection;
      const [start, text] = [$head.start(), $head.parent.textContent];
      return `${text.slice(0, from - start)}|${empty ? "" : `${text.slice(from - start, to - start)}|`}${text.slice(to - start)}`;
    },
    /** The end of the top-level block above the one holding `needle`. */
    endAbove: (needle) => {
      let found = null;
      editor().state.doc.forEach((node, offset) => {
        if (found === null && offset && node.textContent.includes(needle)) found = offset - 1;
      });
      return found;
    },
    select: (from, to = from) => {
      const current = editor();
      // The DOM focus at once: TipTap's focus command waits for a frame, and keys typed meanwhile would go nowhere.
      current.view.focus();
      current.commands.setTextSelection({ from, to });
      return document.activeElement === current.view.dom && current.state.selection.from === from && current.state.selection.to === to;
    },
    /**
     * Inserts blocks (ProseMirror JSON) after the top-level block holding `needle`, through the editor's own schema
     * and commands, as a slash command would. Returns whether the editor took them.
     */
    insertAfter: (needle, content) => {
      const current = editor();
      let at = null;
      current.state.doc.forEach((node, offset) => {
        if (at === null && node.textContent.includes(needle)) at = offset + node.nodeSize;
      });
      if (at === null) return false;
      return current.chain().insertContentAt(at, content).run();
    },
    /** Replaces the whole document with ProseMirror JSON through the editor's own schema and commands. */
    setContent: (content) => editor().commands.setContent(content),
    /**
     * Pastes `text`, and `html` when given, at the current selection, as the browser would: a paste event holding both.
     * The Mac's clipboard is not touched, so runs side by side cannot mix.
     */
    paste: (text, html) => {
      const data = new DataTransfer();
      data.setData("text/plain", text);
      if (html) data.setData("text/html", html);
      const { dom } = editor().view;
      return !dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    },
    /** What the editor puts on the clipboard for the current selection, which `cut` deletes as well. */
    copy: (cut) => {
      const data = new DataTransfer();
      editor().view.dom.dispatchEvent(new ClipboardEvent(cut ? "cut" : "copy", { clipboardData: data, bubbles: true, cancelable: true }));
      return { text: data.getData("text/plain"), html: data.getData("text/html") };
    },
    /** Sets attributes of the first node of type `name` whose text holds `needle`, as the block's own menu or view does. */
    setAttributes: (name, needle, attrs) => {
      const { state, view } = editor();
      let at = null;
      state.doc.descendants((node, pos) => {
        if (at === null && node.type.name === name && node.textContent.includes(needle)) at = pos;
        return at === null;
      });
      if (at === null) return false;
      view.dispatch(Object.entries(attrs).reduce((tr, [key, value]) => tr.setNodeAttribute(at, key, value), state.tr));
      return true;
    },
    /** Selects the divider right before the top-level block holding `needle`, as a click on it does. */
    selectDividerBefore: (needle) => {
      const current = editor();
      let at = null;
      current.state.doc.forEach((node, offset, index) => {
        if (at !== null || !node.textContent.includes(needle) || !index) return;
        const before = current.state.doc.child(index - 1);
        if (before.type.name === "horizontalRule") at = offset - before.nodeSize;
      });
      if (at === null) return false;
      current.view.focus();
      return current.commands.setNodeSelection(at) && document.activeElement === current.view.dom;
    },
    /** Runs one of the editor's own commands (as its menus and shortcuts do) at the current selection. */
    command: (name, ...args) => editor().commands[name](...args),
    /** The top-level blocks as the editor's schema reads them: node name and text. */
    blocks: () => {
      const result = [];
      editor().state.doc.forEach((node) => result.push([node.type.name, node.textContent]));
      return result;
    },
    /** Comment highlights in the editor: thread ID to the text the browser shows highlighted. */
    highlights: () => {
      const result = {};
      for (const element of document.querySelectorAll(".ProseMirror [data-comment-thread]")) {
        const id = element.getAttribute("data-comment-thread");
        result[id] = (result[id] ?? "") + element.textContent;
      }
      return result;
    },
  };
}

/**
 * A person signed in to the web app in a browser context of their own (its own cookies and IndexedDB), with pages
 * open in tabs.
 */
export async function webPerson(launched, issuer, cookie) {
  const context = limited(
    await within(launched.browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: "block", baseURL: issuer }), "a new browser profile"),
    "the browser profile",
  );
  const [name, value] = cookie.split(/=(.*)/s, 2);
  await context.addCookies([{ name, value, url: issuer, secure: true, httpOnly: true, sameSite: "Lax" }]);
  await context.addInitScript(pageHelpers);
  const errors = [];

  /** A tab showing the page in the real editor, once the server's copy is in. */
  async function open(pageId) {
    // Every call on the page, its keyboard and its locators has a limit: `page.evaluate` and key events have none.
    const page = limited(await context.newPage(), "the browser's page", { deep: ["keyboard"], chained: true });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`/page/${pageId}`);
    const tab = webTab(page);
    await tab.ready();
    return tab;
  }

  return {
    context,
    errors,
    open,
    close: () => context.close(),
  };
}

function webTab(page) {
  const call = (name, ...args) =>
    within(
      page.evaluate(([name, args]) => window.__mixed[name](...args), [name, args]),
      `the page helper "${name}" in the browser`,
    );
  const tab = {
    page,
    /** Waits until the editor shows, its provider has synced and nothing it holds is unsent. */
    ready: () => waitUntil(() => call("ready"), { what: "the browser's editor to sync with the server", timeout: 30_000 }),
    xml: () => call("xml"),
    plain: () => call("plain"),
    dom: () => call("dom"),
    drawn: () => call("drawn"),
    people: () => call("people"),
    carets: () => call("carets"),
    json: () => call("json"),
    editable: () => call("editable"),
    stateVector: () => call("stateVector"),
    seen: () => call("seen"),
    wrote: () => call("wrote"),
    highlights: () => call("highlights"),
    selection: () => call("selection"),
    /** Puts the caret right after `needle` (before it with `before`), then types `text` with key events. */
    async typeAt(needle, text, { before = false } = {}) {
      const at = await call("position", needle, before);
      if (at === null) throw new Error(`The browser's document has no "${needle}"`);
      if (!(await call("select", at))) throw new Error(`The browser could not place the caret at ${at}`);
      await page.keyboard.type(text);
    },
    /** Puts the caret at the end of the top-level block at `index`, then types `text` with key events. */
    async typeEnd(index, text) {
      const at = await call("blockEnd", index);
      if (at === null || !(await call("select", at))) throw new Error(`The browser could not place the caret in block ${index}`);
      await page.keyboard.type(text);
    },
    /** The browser's Yjs client ID for this page: a new one each time the page loads. */
    clientID: () => call("clientID"),
    /** Loads the page again, as a new tab would, and waits until it has synced. */
    async reload() {
      await page.reload();
      await tab.ready();
    },
    /** Selects from the start of `from` to the end of `to`. */
    async selectText(from, to) {
      const start = await call("position", from, true);
      const end = start === null ? null : await call("position", to, false, start);
      if (start === null || end === null || !(await call("select", start, end))) throw new Error(`The browser could not select "${from}" to "${to}"`);
    },
    /** Selects from right after `from` to right before `to`. */
    async selectBetween(from, to) {
      const start = await call("position", from, false);
      const end = start === null ? null : await call("position", to, true, start);
      if (start === null || end === null || !(await call("select", start, end))) throw new Error(`The browser could not select between "${from}" and "${to}"`);
    },
    /** Places the caret at the start of `needle` (`atStart`) or right after it. */
    async caret(needle, atStart) {
      const position = await call("position", needle, atStart);
      if (position === null || !(await call("select", position))) throw new Error(`The browser could not place the caret at "${needle}"`);
    },
    /**
     * Places the caret at the end of the block above the one holding `needle`. An arrow key would not do before a paste:
     * the browser moves the caret, and the editor hears of it only later.
     */
    async caretAbove(needle) {
      const at = await call("endAbove", needle);
      if (at === null || !(await call("select", at))) throw new Error(`The browser could not place the caret above "${needle}"`);
    },
    /** Opens every closed toggle with a click on its arrow, those inside another one too. */
    async openToggles() {
      const closed = page.locator('.ProseMirror [data-type="details"]:not(.is-open) > button');
      while (await closed.count()) await closed.first().click();
    },
    /** Runs one of the editor's own commands at the current selection; returns whether it applied. */
    command: (name, ...args) => call("command", name, ...args),
    /** Replaces the whole document with ProseMirror JSON, as the editor's schema parses it. */
    async setContent(content) {
      if (!(await call("setContent", content))) throw new Error("The browser did not take the content");
    },
    /** Inserts blocks (ProseMirror JSON) after the top-level block holding `needle`. */
    async insertAfter(needle, content) {
      if (!(await call("insertAfter", needle, content))) throw new Error(`The browser could not insert after "${needle}"`);
    },
    blocks: () => call("blocks"),
    /** Selects the divider right before the top-level block holding `needle`. */
    async selectDividerBefore(needle) {
      if (!(await call("selectDividerBefore", needle))) throw new Error(`The browser could not select a divider before "${needle}"`);
    },
    /** Pastes text (and HTML) at the caret; fails when the editor did not take the paste. */
    async paste(text, html) {
      if (!(await call("paste", text, html))) throw new Error("The browser's editor did not take the paste");
    },
    /** Copies the selection, or cuts it: the text and the HTML the editor puts on the clipboard. */
    async copy({ cut = false } = {}) {
      const copied = await call("copy", cut);
      if (!copied.html) throw new Error("The browser's editor copied nothing");
      return copied;
    },
    /** Sets attributes of the first node of type `name` whose text holds `needle`. */
    async setAttributes(name, needle, attrs) {
      if (!(await call("setAttributes", name, needle, attrs))) throw new Error(`The browser has no ${name} with "${needle}"`);
    },
    /**
     * Comments on the passage from the start of `from` to the end of `to` as a person does: selects it, clicks the
     * bubble's Comment button, writes `body` in the draft and presses Return.
     */
    async comment(from, to, body) {
      await tab.selectText(from, to);
      await page.locator("[data-comment-button]").click();
      // A plain field stands there until the editor for comments is loaded, and that takes its place.
      const box = page.locator('[data-comment-draft] [data-comment-input][contenteditable="true"]');
      await box.fill(body);
      await box.press("Enter");
      await page.locator("[data-comment-draft]").waitFor({ state: "detached" });
    },
    /** A request the web app makes, from the page with its session cookie: `/api` is prefixed to `path`. */
    api: (method, path, body) =>
      page.evaluate(
        async ([method, path, body]) => {
          const response = await fetch(`/api${path}`, {
            method,
            headers: body === undefined ? {} : { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          });
          return { status: response.status, body: await response.text() };
        },
        [method, path, body],
      ),
    /** Presses a key or a chord, as `page.keyboard.press` names it. */
    press: (key) => page.keyboard.press(key),
    /** Waits until the browser's document holds `needle` (or not). */
    waitFor: (needle, present = true) =>
      waitUntil(async () => (await call("plain")).includes(needle) === present, { what: `the browser to ${present ? "show" : "drop"} "${needle}"` }),
    close: () => page.close(),
  };
  return tab;
}
