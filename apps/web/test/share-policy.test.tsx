import { IsRestoringProvider, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { t, type PageDetail, type PublicLinkInfo } from "@nibloft/shared";
import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/lib/api";
import { acceptAuthorization, authorizationGeneration, beginAuthorization, endAuthorization, invalidateWorkspaceAuthorization } from "../src/lib/offline-authorization";
import type { ShareTeam, TeamDiscovery } from "../src/team-workspaces/client";
import { teamDirectoryKey, teamWorkspacesKey } from "../src/team-workspaces/queries";
import { ShareDialog } from "../src/components/ShareDialog";

const settings = vi.hoisted(() => ({ features: {} as { publicLinks?: boolean; guests?: boolean }, accountId: "alice" }));
const shareControls = vi.hoisted(() => ({ copy: undefined as (() => Promise<void>) | undefined }));
vi.mock("../src/lib/client-policy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/client-policy")>()),
  useWorkspacePolicy: () => ({ features: settings.features }),
}));
vi.mock("../src/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/api")>()),
  // Static rendering has no window to subscribe to for connectivity.
  useOnline: () => true,
}));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: settings.accountId, role: "member" } }) }));
vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }) }));
vi.mock("../src/components/ui", async (importOriginal) => {
  const ui = await importOriginal<typeof import("../src/components/ui")>();
  return {
    ...ui,
    Modal: ({ children }: { children: ReactNode }) => <>{children}</>,
    Button: (props: Parameters<typeof ui.Button>[0]) => {
      if (props.title === t("common.copy")) shareControls.copy = props.onClick as (() => Promise<void>) | undefined;
      return <ui.Button {...props} />;
    },
  };
});

afterEach(() => {
  endAuthorization();
  shareControls.copy = undefined;
  vi.unstubAllGlobals();
});

const scopeFor = (id: string) => JSON.stringify([globalThis.location?.origin, id, "", authorizationGeneration()]);
const team = { id: "team", name: "Research", role: "member", workspaceIds: ["space"] } satisfies NonNullable<TeamDiscovery>[number];
const hint = { id: team.id, grantsOnly: true } satisfies ShareTeam;
const directory = {
  members: [{ id: "colleague", name: "Team Person" }],
  groups: [{ id: "team-group", name: "Team Group" }],
};

const publicLink: PublicLinkInfo = {
  token: "public",
  url: "https://example.test/public",
  includeSubpages: true,
  wholeDatabases: false,
  databases: [{ id: "page", title: "Roadmap", icon: null, views: [{ id: "view", name: "Launch plan", type: "table", published: true }] }],
  hasPassword: false,
  expiresAt: null,
  expired: false,
};

function fixture({ existingLink = false, guestsAllowed = true, teams = null, shareTeam }: {
  existingLink?: boolean;
  guestsAllowed?: boolean;
  teams?: TeamDiscovery;
  shareTeam?: ShareTeam;
} = {}) {
  const client = new QueryClient();
  const scope = scopeFor("alice");
  client.setQueryData(["users"], [{ id: "outside", name: "Instance Person", email: "outside@example.test" }]);
  client.setQueryData(["groups"], [{ id: "outside-group", name: "Instance Group", memberCount: 1 }]);
  client.setQueryData([...teamWorkspacesKey, scope], teams);
  client.setQueryData([...teamDirectoryKey, scope, team.id], directory);
  client.setQueryData(["shares", "page", scope], {
    shares: [{ userId: "guest", name: "Guest", email: "guest@example.test", guest: true, role: "viewer" }],
    groupShares: [],
    pendingGuests: [],
    guestsAllowed,
    team: shareTeam,
  });
  client.setQueryData(["public-link", "page", scope], existingLink ? publicLink : null);
  return {
    client,
    render(features: typeof settings.features = {}, accountId = "alice", settled = true) {
      settings.features = features;
      settings.accountId = accountId;
      const page = { id: "page", workspaceId: "space", role: "full" } as PageDetail;
      return renderToStaticMarkup(
        <QueryClientProvider client={client}>
          {/* Render the settled query snapshot without optimistic fetches that cannot run during static rendering, or as they start. */}
          <IsRestoringProvider value={settled}>
            <ShareDialog page={page} onClose={() => {}} />
          </IsRestoringProvider>
        </QueryClientProvider>,
      );
    },
  };
}

describe("sharing policy controls", () => {
  it("uses only the scoped directory for a team page and retains the instance chooser on older servers", () => {
    const scoped = fixture({ teams: [team] }).render();
    expect(scoped).toContain("Team Person");
    expect(scoped).toContain("Team Group");
    expect(scoped).not.toContain("Instance Person");
    expect(scoped).not.toContain("Instance Group");
    expect(scoped).not.toContain(t("share.byEmail"));
    const pageOnlyTeam = { ...team, workspaceIds: [] };
    const withoutHint = fixture({ teams: [pageOnlyTeam] }).render();
    expect(withoutHint).not.toContain("Instance Person");
    expect(withoutHint).not.toContain("Team Person");
    expect(withoutHint).toContain("data-invite-guest");
    const pageOnly = fixture({ teams: [pageOnlyTeam], shareTeam: hint }).render();
    expect(pageOnly).toContain("Team Person");
    expect(pageOnly).toContain("Team Group");
    expect(pageOnly).not.toContain("Instance Person");
    expect(pageOnly).not.toContain("Instance Group");
    expect(pageOnly).not.toContain(t("share.byEmail"));
    expect(pageOnly).toContain("data-invite-guest");
    const legacy = fixture().render();
    expect(legacy).toContain("Instance Person");
    expect(legacy).toContain("Instance Group");
    expect(legacy).toContain(t("share.byEmail"));
    const unrestrictedTeam = fixture({ shareTeam: { ...hint, grantsOnly: false } }).render();
    expect(unrestrictedTeam).toContain("Team Group");
    expect(unrestrictedTeam).toContain("Instance Group");
  });

  it("says that others have access through pages above, instead of that nobody has", () => {
    const { client, render } = fixture();
    const key = ["shares", "page", scopeFor("alice")];
    const alone = { shares: [], groupShares: [], pendingGuests: [], guestsAllowed: true };
    client.setQueryData(key, alone);
    expect(render()).toContain("Subpages inherit shares.");
    expect(render()).not.toContain(t("share.othersAbove"));
    client.setQueryData(key, { ...alone, othersAbove: true });
    expect(render()).toContain(t("share.othersAbove"));
    expect(render()).not.toContain("Subpages inherit shares.");
  });

  it("hides stale entries on directory refusal and never falls back to the instance picker for a restricted page", async () => {
    const { client, render } = fixture({ shareTeam: hint });
    await expect(client.fetchQuery({
      queryKey: [...teamDirectoryKey, scopeFor("alice"), team.id],
      queryFn: async () => { throw new ApiError(404, "not_found", "Unavailable"); },
      retry: false,
    })).rejects.toMatchObject({ status: 404 });
    const html = render();
    expect(html).not.toMatch(/Team Person|Team Group|Instance Person|Instance Group/);
    expect(html).not.toContain(t("share.byEmail"));
    expect(html).toContain("data-invite-guest");
  });

  it("keeps the invitation form and the public link while they are read again, and drops them when that is refused", async () => {
    const { client, render } = fixture({ existingLink: true, shareTeam: { ...hint, grantsOnly: false } });
    const reading = render({}, "alice", false);
    expect(reading).toContain("Instance Person");
    expect(reading).toContain("data-public-link-url");
    expect(reading).not.toContain(t("common.loading"));
    // Nothing is changed from what may be out of date.
    expect(reading.match(/<input[^>]*type="checkbox"[^>]*>/)?.[0]).toContain("disabled");
    for (const queryKey of [["shares", "page"], ["public-link", "page"]]) {
      const query = client.getQueryCache().find({ queryKey, exact: false })!;
      query.setState({ ...query.state, status: "error", error: new ApiError(403, "forbidden", "Refused") });
    }
    expect(render()).not.toMatch(/Instance Person|guest@example\.test|data-public-link-url|data-invite-guest/);
  });

  it("does not render a previous account's shares, directory or public link", () => {
    const html = fixture({ shareTeam: hint, existingLink: true }).render({}, "bob");
    expect(html).not.toMatch(/guest@example\.test|Team Person|Team Group|Instance Person|Instance Group/);
    expect(html).not.toContain("data-invite-guest");
    expect(html).not.toContain("data-public-link-url");
  });

  it("disables public-link creation and guest invitations when the workspace exposes denials", () => {
    const html = fixture().render({ publicLinks: false, guests: false });
    expect(html).toContain(t("policy.publicLinksOff"));
    expect(html).toContain(t("policy.guestsOff"));
    expect(html.match(/<input[^>]*type="checkbox"[^>]*>/)?.[0]).toContain("disabled");
    expect(html).not.toContain("data-invite-guest");
    // The state of the space, not something that went wrong; and there is no link to speak of.
    expect(html).not.toContain("text-red-600");
    expect(html).toContain(t("plugins.disabled"));
    expect(html).not.toContain(t("share.linkPaused").split("'")[0]);
  });

  it("keeps the existing link's removal and guest revocation available", () => {
    const html = fixture({ existingLink: true }).render({ publicLinks: false, guests: false });
    expect(html.match(/<input[^>]*type="checkbox"[^>]*>/)?.[0]).toContain("checked");
    expect(html.match(/<input[^>]*type="checkbox"[^>]*>/)?.[0]).not.toContain("disabled");
    expect(html).toContain(t("share.removeAccess"));
    // Neither "on" beside a text that says it is off, nor removed without being told what that does.
    expect(html).toContain(t("share.paused"));
    expect(html).toContain(t("share.linkPaused").split("'")[0]);
    expect(html).not.toContain("data-public-link-url");
    expect(html).not.toContain("data-published-views");
  });

  it("keeps existing permission controls when the policy endpoint yields no features", () => {
    const html = fixture({ existingLink: true }).render();
    expect(html).toContain("data-invite-guest");
    expect(html).toContain("data-public-link-url");
    expect(html).toContain("data-published-views");
    expect(html).toContain("Launch plan");
    expect(fixture({ guestsAllowed: false }).render()).not.toContain("data-invite-guest");
  });

  it("blocks a stale share-link copy and its clipboard fallback after the workspace grant is revoked", async () => {
    const stored = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
    });
    const execCommand = vi.fn();
    vi.stubGlobal("document", { execCommand });
    let rejectClipboard!: (error: Error) => void;
    const writeText = vi.fn(async (_value: string) => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    beginAuthorization("alice", false, false);
    acceptAuthorization(undefined, "unsupported");
    acceptAuthorization("space", "unsupported");
    expect(fixture({ existingLink: true }).render()).toContain("data-public-link-url");
    const clickCopy = shareControls.copy!;
    await clickCopy();
    expect(writeText).toHaveBeenLastCalledWith("https://example.test/public");

    writeText.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectClipboard = reject; }));
    const pending = clickCopy();
    invalidateWorkspaceAuthorization("space");
    rejectClipboard(new Error("Clipboard unavailable"));
    await pending;
    await clickCopy();
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(execCommand).not.toHaveBeenCalled();
  });
});
