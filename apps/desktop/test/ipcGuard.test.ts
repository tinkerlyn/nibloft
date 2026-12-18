import { describe, expect, it } from "vitest";

import { isAllowedSender, trustedSenderKind, type FrameLike, type MainContentsLike } from "../src/ipc/guard.js";
import { LAUNCHER_URL } from "../src/origins.js";

const server = "https://notes.example.org";

function mainWindow(url: string): MainContentsLike & { mainFrame: { url: string } } {
  return { id: 1, mainFrame: { url } };
}

describe("IPC sender checks", () => {
  it("accepts the main window's top frame on the picker or the server", () => {
    const launcher = mainWindow(LAUNCHER_URL);
    expect(trustedSenderKind({ sender: { id: 1 }, senderFrame: launcher.mainFrame }, launcher, null)).toBe("launcher");
    const app = mainWindow(`${server}/page/1`);
    expect(trustedSenderKind({ sender: { id: 1 }, senderFrame: app.mainFrame }, app, server)).toBe("server");
  });

  it("refuses other web contents: child windows, closed windows", () => {
    const app = mainWindow(`${server}/`);
    const child = { url: `${server}/page/2` };
    expect(trustedSenderKind({ sender: { id: 2 }, senderFrame: child }, app, server)).toBeNull();
    expect(trustedSenderKind({ sender: { id: 1 }, senderFrame: app.mainFrame }, null, server)).toBeNull();
  });

  it("refuses frames inside the page, even of the server's origin", () => {
    const app = mainWindow(`${server}/`);
    const iframe: FrameLike = { url: `${server}/embed` };
    expect(trustedSenderKind({ sender: { id: 1 }, senderFrame: iframe }, app, server)).toBeNull();
  });

  it("refuses frames that are gone", () => {
    const app = mainWindow(`${server}/`);
    expect(trustedSenderKind({ sender: { id: 1 }, senderFrame: null }, app, server)).toBeNull();
    const destroyed = {
      get url(): string {
        throw new Error("Render frame was disposed");
      },
    };
    expect(trustedSenderKind({ sender: { id: 1 }, senderFrame: destroyed }, { id: 1, mainFrame: destroyed }, server)).toBeNull();
  });

  it("refuses the main window while it shows another site (an identity provider)", () => {
    const signIn = mainWindow("https://login.example.com/authorize");
    expect(trustedSenderKind({ sender: { id: 1 }, senderFrame: signIn.mainFrame }, signIn, server)).toBeNull();
    // The server the window was connected to before doesn't count once the picker took over.
    const app = mainWindow(`${server}/`);
    expect(trustedSenderKind({ sender: { id: 1 }, senderFrame: app.mainFrame }, app, null)).toBeNull();
  });

  it("keeps the picker's channels to the picker", () => {
    const app = mainWindow(`${server}/`);
    const event = { sender: { id: 1 }, senderFrame: app.mainFrame };
    expect(isAllowedSender(event, app, server, ["launcher"])).toBe(false);
    expect(isAllowedSender(event, app, server, ["launcher", "server"])).toBe(true);
    const launcher = mainWindow(LAUNCHER_URL);
    expect(isAllowedSender({ sender: { id: 1 }, senderFrame: launcher.mainFrame }, launcher, null, ["launcher"])).toBe(true);
  });

  it("keeps the sign-in channels to the connected server's pages", () => {
    const allowed = ["server"] as const;
    const app = mainWindow(`${server}/login`);
    expect(isAllowedSender({ sender: { id: 1 }, senderFrame: app.mainFrame }, app, server, allowed)).toBe(true);
    const launcher = mainWindow(LAUNCHER_URL);
    expect(isAllowedSender({ sender: { id: 1 }, senderFrame: launcher.mainFrame }, launcher, null, allowed)).toBe(false);
    // An identity provider's page in the window, another server's page, a frame, a child window.
    const idp = mainWindow("https://login.example.com/authorize");
    expect(isAllowedSender({ sender: { id: 1 }, senderFrame: idp.mainFrame }, idp, server, allowed)).toBe(false);
    const other = mainWindow("https://other.example.org/login");
    expect(isAllowedSender({ sender: { id: 1 }, senderFrame: other.mainFrame }, other, server, allowed)).toBe(false);
    expect(isAllowedSender({ sender: { id: 1 }, senderFrame: { url: `${server}/embed` } }, app, server, allowed)).toBe(false);
    expect(isAllowedSender({ sender: { id: 2 }, senderFrame: { url: `${server}/login` } }, app, server, allowed)).toBe(false);
  });
});
