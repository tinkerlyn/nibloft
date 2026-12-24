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

type Offer = { id: string; teamId: string; teamName: string; role: string; expiresAt: string; etag: string };
const offer: Offer = {
  id: "offer",
  teamId: "team",
  teamName: "Field Notes",
  role: "member",
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  etag: '"offer-1"',
};
const waiting = "You haven’t joined this team yet. While the invitation is listed below, you can review it and try again.";
const full = "This team is full (server text).";
const refusal = (serverCode = "team_member_limit", memberLimitMessage?: string) =>
  new ConnectionError("api_error", { status: 409, serverCode, ...(memberLimitMessage && { memberLimitMessage }) });

/** The inbox as `server.offers` lists it, and `server.accept` answering each acceptance. */
async function open() {
  const document = { nodeType: 9, addEventListener() {} };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const requireWeb = createRequire(new URL("../../../web/package.json", import.meta.url));
  const { createRoot } = requireWeb("react-dom/client") as { createRoot: (container: unknown) => { render(node: ReactNode): void; unmount(): void } };
  const root = createRoot({ nodeType: 1, tagName: "DIV", ownerDocument: document, addEventListener() {} });
  const server = {
    offers: [offer],
    submitted: [] as string[],
    accept: async (): Promise<void> => {
      throw refusal("team_member_limit", full);
    },
    inbox: async (): Promise<void> => {},
  };
  ui.request.mockImplementation(async (_path, options) => {
    if (options.method === "POST") {
      options.beforeSend.checkAtDispatch();
      server.submitted.push(options.ifMatch);
      await server.accept();
      server.offers = [];
      const membership = { teamId: "team", role: "member", episodeId: "episode", joinedAt: new Date().toISOString() };
      return { status: 201, notModified: false, data: { membership } };
    }
    await server.inbox();
    return { status: 200, notModified: false, data: { mailboxVerified: true, invitations: server.offers } };
  });
  const render = (session: string) => act(async () => root.render(<TeamInvitations key={session} identity={identity} visible online />));
  await render("first");
  const press = async (label: string) => {
    const button = ui.buttons.get(label);
    expect(button, label).toBeDefined();
    expect(button!.disabled, label).toBeFalsy();
    await act(async () => button!.onPress());
  };
  return {
    server,
    render,
    press,
    async accept() {
      await press("Review invitation");
      await press("Join team");
    },
    says: (message: string) => [...ui.text].some((text) => text.includes(message)),
    path: (online: boolean) => act(async () => ui.path(online)),
    async close() {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

it.each([
  ["the server's reason", full, full],
  ["general words when it sends none", undefined, "policy.teamMemberLimit"],
])("shows %s once the inbox lists the same offer again, and joins only when the person accepts again", async (_name, sent, shown) => {
  const view = await open();
  try {
    const { server } = view;
    const reply = Promise.withResolvers<void>();
    server.accept = async () => {
      throw refusal("team_member_limit", sent);
    };
    await view.press("Review invitation");
    server.inbox = () => reply.promise;
    await view.press("Join team");
    expect(view.says(shown)).toBe(false);
    await act(async () => reply.resolve());
    expect(view.says(shown)).toBe(true);
    expect(view.says(waiting)).toBe(true);
    // Consent ended with the refusal, and nothing is sent by itself.
    expect(ui.buttons.has("Join team")).toBe(false);
    await view.path(false);
    await view.path(true);
    expect(server.submitted).toEqual([offer.etag]);

    server.accept = async () => {};
    await view.accept();
    expect(server.submitted).toEqual([offer.etag, offer.etag]);
    expect(view.says("You joined the team.")).toBe(true);
    expect(view.says(waiting)).toBe(false);
  } finally {
    await view.close();
  }
});

it.each([
  ["changed", [{ ...offer, role: "admin", etag: '"offer-2"' }], "The invitation changed. Review the current offer before joining."],
  ["is gone", [], "This invitation is no longer available."],
])("drops the reason when the refused offer %s", async (_name, offers, shown) => {
  const view = await open();
  try {
    await view.press("Review invitation");
    view.server.offers = offers;
    await view.press("Join team");
    expect(view.says(shown)).toBe(true);
    expect(view.says(full)).toBe(false);
    expect(view.says(waiting)).toBe(false);
    expect(ui.buttons.has("Review invitation")).toBe(offers.length > 0);
  } finally {
    await view.close();
  }
});

it("withholds the reason offline and until the inbox is read again, and forgets it on Refresh", async () => {
  const view = await open();
  try {
    await view.accept();
    expect(view.says(full)).toBe(true);
    await view.path(false);
    expect(view.says(full)).toBe(false);
    view.server.inbox = async () => {
      throw new ConnectionError("server_error", { status: 503 });
    };
    await view.path(true);
    expect(view.says(full)).toBe(false);
    view.server.inbox = async () => {};
    await view.path(false);
    await view.path(true);
    expect(view.says(full)).toBe(true);
    await view.press("Refresh invitations");
    expect(view.says(full)).toBe(false);
    expect(ui.buttons.has("Review invitation")).toBe(true);
  } finally {
    await view.close();
  }
});

it("keeps the reason out of the next session, also when the refusal arrives late", async () => {
  const view = await open();
  try {
    await view.accept();
    expect(view.says(full)).toBe(true);
    await view.render("second");
    expect(view.says(full)).toBe(false);

    const reply = Promise.withResolvers<void>();
    view.server.accept = () => reply.promise;
    await view.accept();
    await view.render("third");
    await act(async () => reply.reject(refusal("team_member_limit", full)));
    expect(view.says(full)).toBe(false);
    expect(view.says(waiting)).toBe(false);
    expect(ui.buttons.has("Review invitation")).toBe(true);
  } finally {
    await view.close();
  }
});

it("treats any other conflict as a failed request", async () => {
  const view = await open();
  try {
    view.server.accept = async () => {
      throw refusal("already_member");
    };
    await view.accept();
    expect(view.says("Couldn’t complete the request.")).toBe(true);
    expect(view.says(waiting)).toBe(false);
    expect(view.says("policy.teamMemberLimit")).toBe(false);
  } finally {
    await view.close();
  }
});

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
