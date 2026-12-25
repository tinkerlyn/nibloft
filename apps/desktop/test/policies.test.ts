import { EventEmitter } from "node:events";

import type { BrowserWindow, HandlerDetails, WindowOpenHandlerResponse } from "electron";
import { describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({
  Menu: { buildFromTemplate: vi.fn() },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  ipcRenderer: { sendSync: vi.fn() },
  contextBridge: { exposeInMainWorld: vi.fn() },
}));
vi.mock("electron", () => electron);
vi.mock("../src/updates/index.js", () => ({ setPageListeners: vi.fn(), updateIpcHandlers: {} }));

import { MAIN_STRINGS } from "../src/i18n/main.js";
import { IPC } from "../src/ipc/channels.js";
import { registerIpc, type IpcDeps } from "../src/ipc/register.js";
import { externalGate } from "../src/security/navigation.js";
import { applyWebPolicies, type PolicyContext } from "../src/window/policies.js";

const server = "https://notes.example.org";

/** Just enough of a BrowserWindow and its webContents for `applyWebPolicies`. */
function fakeWindow(url: string) {
  const contents = Object.assign(new EventEmitter(), {
    url,
    getURL: () => contents.url,
    openHandler: null as ((details: HandlerDetails) => WindowOpenHandlerResponse) | null,
    setWindowOpenHandler(handler: (details: HandlerDetails) => WindowOpenHandlerResponse) {
      contents.openHandler = handler;
    },
  });
  const win = Object.assign(new EventEmitter(), {
    webContents: contents,
    focused: true,
    title: "",
    isFocused: () => win.focused,
    isDestroyed: () => false,
    setTitle: (title: string) => void (win.title = title),
    getSize: () => [1200, 800],
    getPosition: () => [10, 10],
    getBackgroundColor: () => "#ffffff",
  });
  return win;
}

function setup(url = `${server}/page/1`, child = false) {
  const win = fakeWindow(url);
  const openExternal = vi.fn();
  const onLoopbackRefused = vi.fn();
  const context: PolicyContext = { mayOpenExternal: externalGate(), children: new Set() };
  applyWebPolicies(
    win as unknown as BrowserWindow,
    { serverOrigin: () => server, openExternal, copyText: vi.fn(), strings: MAIN_STRINGS.en, isDev: false, onLoopbackRefused },
    context,
    child,
  );
  const open = (target: string, referrer = "") =>
    win.webContents.openHandler!({ url: target, referrer: { url: referrer, policy: "strict-origin-when-cross-origin" } } as HandlerDetails);
  return { win, openExternal, context, open, onLoopbackRefused };
}

describe("web policies", () => {
  const idpPage = "https://login.example.com/authorize";
  const callback = "http://127.0.0.1:53682/callback?code=x&state=y&iss=https%3A%2F%2Fevil.example";
  const event = (url: string, isMainFrame = true) => ({ url, isMainFrame, preventDefault: vi.fn() });

  it("refuses a redirect to this computer, and moves the window on when it isn't on the server's pages", () => {
    const { win, onLoopbackRefused } = setup(idpPage);
    const redirect = event(callback);
    win.webContents.emit("will-redirect", redirect);
    expect(redirect.preventDefault).toHaveBeenCalledOnce();
    expect(onLoopbackRefused).toHaveBeenCalledWith(callback);
    const navigation = event("http://localhost:8080/");
    win.webContents.emit("will-navigate", navigation);
    expect(navigation.preventDefault).toHaveBeenCalledOnce();
    expect(onLoopbackRefused).toHaveBeenCalledTimes(2);
  });

  it("leaves the window on the server's page it shows when a navigation from it is refused", () => {
    const { win, onLoopbackRefused } = setup();
    const redirect = event(callback);
    win.webContents.emit("will-redirect", redirect);
    expect(redirect.preventDefault).toHaveBeenCalledOnce();
    expect(onLoopbackRefused).not.toHaveBeenCalled();
  });

  it("only moves the main window on, and only for this computer", () => {
    const child = setup(idpPage, true);
    child.win.webContents.emit("will-redirect", event(callback));
    expect(child.onLoopbackRefused).not.toHaveBeenCalled();
    const main = setup(idpPage);
    const other = event("file:///etc/passwd");
    main.win.webContents.emit("will-redirect", other);
    expect(other.preventDefault).toHaveBeenCalledOnce();
    const frame = event(callback, false);
    main.win.webContents.emit("will-redirect", frame);
    expect(frame.preventDefault).not.toHaveBeenCalled();
    expect(main.onLoopbackRefused).not.toHaveBeenCalled();
  });

  it("never lets a page keep the window from closing or loading another page", () => {
    const { win } = setup();
    const event = { preventDefault: vi.fn() };
    win.webContents.emit("will-prevent-unload", event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  it("hands a page's links to the system at most once a second, and never while the window is in the background", () => {
    const { open, openExternal } = setup();
    for (let i = 0; i < 50; i++) expect(open(`https://example.org/${i}`, "https://cdpn.example.io/pen")).toEqual({ action: "deny" });
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith("https://example.org/0");

    const later = setup();
    later.win.focused = false;
    later.open("mailto:a@example.org");
    expect(later.openExternal).not.toHaveBeenCalled();
  });

  it("hands the fixed account management link to the system browser without opening an app window", () => {
    const { open, openExternal, context } = setup(`${server}/account/profile`);
    const destination = "https://accounts.example.org/manage";
    expect(open(destination)).toEqual({ action: "deny" });
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(destination);
    expect(context.children.size).toBe(0);
  });

  it.each([true, false])("advertises account management to the connected preload only for direct distribution = %s", async (directDistribution) => {
    vi.resetModules();
    electron.ipcMain.on.mockClear();
    electron.contextBridge.exposeInMainWorld.mockClear();
    const main = { id: 1, mainFrame: { url: `${server}/account/profile` } };
    registerIpc({
      shell: { server: { url: server } },
      mainContents: () => main,
      directDistribution,
      platform: "darwin",
      appVersion: "0.2.0",
      signIn: { start: vi.fn(), cancel: vi.fn() },
    } as unknown as IpcDeps);
    const answer = electron.ipcMain.on.mock.calls.find(([channel]) => channel === IPC.bridgeInfo)?.[1];
    expect(answer).toBeTypeOf("function");
    const child = { sender: { id: 2 }, senderFrame: main.mainFrame, returnValue: undefined };
    answer(child);
    expect(child.returnValue).toBeNull();
    const event = { sender: main, senderFrame: main.mainFrame, returnValue: undefined };
    electron.ipcRenderer.sendSync.mockImplementation((channel: string) => {
      expect(channel).toBe(IPC.bridgeInfo);
      answer(event);
      return event.returnValue;
    });
    await import("../src/preload.js");
    expect(electron.contextBridge.exposeInMainWorld).toHaveBeenCalledExactlyOnceWith(
      "nibloftDesktop",
      expect.objectContaining({ externalAccountManagement: directDistribution ? true : undefined }),
    );
  });

  it("opens the server's pages in app windows, with the same rules, up to the limit", () => {
    const { win, open, context } = setup();
    expect(open(`${server}/api/attachments/1`, `${server}/page/1`)).toMatchObject({ action: "allow" });
    expect(open(`${server}/page/2`, "https://cdpn.example.io/pen")).toEqual({ action: "deny" });

    const child = fakeWindow(`${server}/api/attachments/1`);
    win.webContents.emit("did-create-window", child);
    expect(context.children.size).toBe(1);
    // The child got the policies too.
    const event = { preventDefault: vi.fn() };
    child.webContents.emit("will-prevent-unload", event);
    expect(event.preventDefault).toHaveBeenCalled();
    child.emit("closed");
    expect(context.children.size).toBe(0);
  });

  it("in an app window, titles another site with its address and sends its links to the browser", () => {
    const { win, openExternal } = setup();
    const child = fakeWindow(`${server}/api/attachments/1`);
    win.webContents.emit("did-create-window", child);

    // The server redirected the attachment to its storage bucket.
    child.webContents.url = "https://bucket.s3.example.net/a.pdf";
    child.webContents.emit("did-navigate", {}, child.webContents.url);
    expect(child.title).toBe("bucket.s3.example.net");
    const title = { preventDefault: vi.fn() };
    child.emit("page-title-updated", title, "Sign in to Nibloft");
    expect(title.preventDefault).toHaveBeenCalled();

    const navigation = { url: "https://phishing.example/login", preventDefault: vi.fn() };
    child.webContents.emit("will-navigate", navigation);
    expect(navigation.preventDefault).toHaveBeenCalled();
    expect(openExternal).toHaveBeenCalledWith("https://phishing.example/login");

    // On the server's own pages, the page's title stays.
    child.webContents.url = `${server}/page/2`;
    const own = { preventDefault: vi.fn() };
    child.emit("page-title-updated", own, "A page");
    expect(own.preventDefault).not.toHaveBeenCalled();
  });
});
