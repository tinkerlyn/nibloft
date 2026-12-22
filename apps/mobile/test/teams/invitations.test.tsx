import { createRequire } from "node:module";
import { act, useLayoutEffect, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { TeamInvitations } from "../../src/teams/TeamInvitations";

type Button = { label: string; disabled?: boolean; onPress: () => void };
const ui = vi.hoisted(() => ({
  buttons: new Map<string, Button>(),
  text: new Set<string>(),
  path: (_online: boolean) => {},
  request: vi.fn(),
  catalog: vi.fn(async () => ({})),
}));
const identity = { issuer: "https://teams.example.test", instanceId: "a".repeat(32), userId: "member" };
function Container({ children }: { children: ReactNode }) {
  return children;
}

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  Linking: { openURL: vi.fn() },
  View: Container,
}));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ locale: "en", t: (key: string) => key }),
}));
vi.mock("../../src/account/preferences/SettingsUI", () => ({
  SettingsGroup: Container,
  SettingsButton: (button: Button) => {
    useLayoutEffect(() => {
      ui.buttons.set(button.label, button);
      return () => {
        ui.buttons.delete(button.label);
      };
    });
    return null;
  },
  SettingsText: ({ children }: { children: string }) => {
    useLayoutEffect(() => {
      ui.text.add(children);
      return () => {
        ui.text.delete(children);
      };
    }, [children]);
    return null;
  },
  styles: {},
}));
vi.mock("../../src/connection", async () => ({
  ...(await import("../../src/connection/types")),
  connection: (await import("../../src/connection/runtime")).connection,
}));
vi.mock("../../src/connection/runtime", () => ({
  connection: {
    pinAccount: async () => ({ request: ui.request }),
    getSnapshot: () => ({ accounts: [{ identity, state: "online" }] }),
  },
  onConnectionPathChanged: (listen: typeof ui.path) => {
    ui.path = listen;
    return { remove() {} };
  },
}));
vi.mock("../../src/sync/native", () => ({
  openAccountSync: async () => ({ refreshSpaceCatalog: ui.catalog }),
}));

it("discards the reviewed consent after a conflict or disconnect and never posts again after a lost response", async () => {
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
  const { createRoot } = requireWeb("react-dom/client") as { createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void } };
  const root = createRoot({ nodeType: 1, tagName: "DIV", ownerDocument: document, addEventListener() {} });
  let version = 1;
  let consumed = false;
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const submitted: string[] = [];
  ui.request.mockImplementation(async (_path, options) => {
    if (options.method === "POST") {
      options.beforeSend.checkAtDispatch();
      submitted.push(options.ifMatch);
      if (version === 1) {
        version = 2;
        throw new ConnectionError("api_error", { status: 412, serverCode: "invitation_revision_conflict" });
      }
      consumed = true;
      throw new ConnectionError("timeout", { delivery: "unknown" });
    }
    return {
      status: 200,
      notModified: false,
      data: {
        mailboxVerified: true,
        invitations: consumed
          ? []
          : [{ id: "offer", teamId: "team", teamName: "Field Notes", role: version === 1 ? "member" : "admin", expiresAt, etag: `"offer-${version}"` }],
      },
    };
  });
  async function press(label: string) {
    const button = ui.buttons.get(label);
    expect(button?.disabled).toBeFalsy();
    expect(button).toBeDefined();
    await act(async () => button!.onPress());
  }
  try {
    await act(async () => root.render(<TeamInvitations identity={identity} visible online />));
    expect(ui.buttons.has("Join team")).toBe(false);
    await press("Review invitation");
    expect(submitted).toEqual([]);
    await press("Join team");
    expect(submitted).toEqual(['"offer-1"']);
    expect(ui.buttons.has("Join team")).toBe(false);
    expect([...ui.text].some((text) => text.startsWith("admin.admin · Expires"))).toBe(true);

    await press("Review invitation");
    const previousJoin = ui.buttons.get("Join team")!;
    await act(async () => {
      ui.path(false);
      previousJoin.onPress();
    });
    expect(submitted).toHaveLength(1);
    await act(async () => ui.path(true));
    expect(ui.buttons.has("Join team")).toBe(false);
    await press("Review invitation");
    await press("Join team");
    expect(submitted).toEqual(['"offer-1"', '"offer-2"']);
    expect(ui.catalog).toHaveBeenCalledWith(true);
    expect(ui.buttons.has("Join team")).toBe(false);
    expect(ui.text.has("The server didn’t confirm whether you joined. Check the refreshed inbox and your teams.")).toBe(true);
    expect(ui.text.has("You have no pending team invitations.")).toBe(true);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
