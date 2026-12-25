import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { t } from "@nibloft/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import { AccountPage } from "../src/pages/AccountPage";
import { invitationText } from "../src/team-invitations/messages";

const server = vi.hoisted(() => ({ hasTeams: false, teams: [] as object[] }));
const none = vi.hoisted(() => ({ data: [], isPending: false, isSuccess: true }));
vi.mock("../src/lib/session", () => ({ useSession: () => ({ user: { id: "alice", name: "Alice", role: "member" } }), getSessionUser: () => null }));
vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }) }));
vi.mock("../src/lib/theme", () => ({ getTheme: () => "system", setTheme: () => {} }));
vi.mock("../src/lib/i18n", () => ({ setLocale: () => {} }));
vi.mock("../src/lib/client-policy", async (original) => ({ ...(await original<object>()), useServerHasTeams: () => server.hasTeams }));
vi.mock("../src/team-workspaces/queries", () => ({ useTeamWorkspaces: () => ({ discovery: { ...none, data: server.teams }, scope: "" }) }));
vi.mock("../src/plugins/registry", () => ({
  pluginAccountSections: () => [],
  pluginSidebarItems: () => [],
  useAppPluginsVersion: () => 0,
  usePlugins: () => none,
}));
vi.mock("../src/components/ConnectedServices", () => ({ useConnectedServices: () => none, ConnectedServices: () => null }));
vi.mock("../src/components/UpdateNotice", () => ({ useVersion: () => null }));
vi.mock("../src/components/ReadingSettings", () => ({ ReadingSettings: () => null }));
vi.mock("../src/components/CaptureSettings", () => ({ CaptureSettings: () => null }));
vi.mock("../src/components/NotionImport", () => ({ NotionImport: () => null }));
vi.mock("../src/components/FileImport", () => ({ FileImportSection: () => null }));
vi.mock("../src/components/ApiTokens", () => ({ AgentActivityList: () => null, ApiTokens: () => null, McpConnect: () => null }));
vi.mock("../src/components/SidebarToolbar", () => ({ useShortcutIds: () => [] }));
vi.mock("../src/components/SidebarShortcutsSetting", () => ({ SidebarShortcutsSetting: () => null }));
vi.mock("../src/team-draft-recovery/DraftRecoverySettings", () => ({ DraftRecoverySettings: () => null }));
vi.mock("../src/team-invitations/TeamInvitations", () => ({ TeamInvitations: () => null }));
vi.mock("../src/editor/upload", () => ({ pickFiles: () => {} }));

const menu = (section = "capture") =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[`/account/${section}`]}>
        <Routes>
          <Route path="/account/:section" element={<AccountPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

beforeEach(() => Object.assign(server, { hasTeams: false, teams: [] }));

it("leaves the settings about teams out on a server without teams", () => {
  expect(menu()).toContain(t("account.nav.security"));
  expect(menu()).not.toContain(t("teamDraft.title"));
  expect(menu()).not.toContain(invitationText("title"));
});

it("shows them once the server has teams, also to someone who is in none yet", () => {
  server.hasTeams = true;
  expect(menu()).toContain(t("teamDraft.title"));
  expect(menu()).toContain(invitationText("title"));
});

it("opens the one a link leads to in any case", () => {
  expect(menu("team-invitations")).toContain(invitationText("title"));
  expect(menu("team-invitations")).not.toContain(t("teamDraft.title"));
});
