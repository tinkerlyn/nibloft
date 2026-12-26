import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AUDIT_ACTIONS, LOCALES, setLocaleResolver, t, type AuditEvent, type InstanceSettings, type Locale } from "@nibloft/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditLogAdmin } from "../src/pages/AuditLogAdmin";

vi.mock("../src/lib/branding", () => ({ useBranding: () => ({ name: "Nibloft" }) }));

let locale: Locale = "en";
setLocaleResolver(() => locale);
afterEach(() => void (locale = "en"));

let n = 0;
const event = (action: string, target: [type: string, label: string | null] | null = null, details: Record<string, unknown> | null = null): AuditEvent => ({
  id: `event-${++n}`,
  createdAt: "2026-01-01T00:00:00.000Z",
  actor: { id: "ada", name: "Ada", email: "ada@example.com" },
  action,
  target: target && { type: target[0], id: "target-id", label: target[1] },
  details,
  ip: "192.0.2.1",
});

/** The activity page with these lines, as the browser draws it. */
function page(...events: AuditEvent[]) {
  const client = new QueryClient();
  client.setQueryData(["admin", "settings"], { auditRetentionDays: 365 } as InstanceSettings);
  client.setQueryData(["admin", "audit", "actors"], [{ id: "ada", name: "Ada", email: "ada@example.com" }]);
  client.setQueryData(["admin", "audit", { category: "", actorId: "", q: "", from: "", to: "" }], { pages: [{ events, next: null }], pageParams: [""] });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AuditLogAdmin />
      </MemoryRouter>
    </QueryClientProvider>,
  ).replaceAll("&#x27;", "'");
}
const lines = (html: string) => html.match(/data-audit-event=/g)?.length ?? 0;

/** What the server stores today, one line of each shape. */
const STORED = [
  ...AUDIT_ACTIONS.map((action) => event(action)),
  event("account.created", null, { via: "setup", role: "admin" }),
  event("auth.login", null, { method: "password_2fa", client: "ipad" }),
  event("auth.login", null, { method: "desktop_browser", client: "desktop", device: "Laptop", platform: "darwin" }),
  { ...event("auth.login_failed", null, { email: "eve@example.com", reason: "bad_credentials" }), actor: null },
  { ...event("auth.login_failed", ["user", null], { method: "desktop_browser", reason: "code_reused", sessionEnded: true }), actor: null },
  event("auth.login_failed", null, { email: "eve@example.com", method: "sso", reason: "failed" }),
  event("account.device_session_created", ["session", null]),
  { ...event("account.device_session_revoked", ["session", null], { userId: "ada", reason: "oauth_revoked" }), actor: null },
  event("account.device_refresh_reused", ["session", null], { userId: "ada", reason: "refresh_reused" }),
  event("account.passkey_added", null, { name: "Laptop", synced: true }),
  event("account.token_created", ["token", "Script"], { readOnly: true, spaces: 2 }),
  event("page.trashed", ["page", "Plans"], { token: "Script" }),
  event("page.deleted", ["page", "Plans"], { pages: 3 }),
  event("page.file_created", ["page", null]),
  event("page.public_link_created", ["page", "Plans"], { includeSubpages: true, password: true, expiresAt: null }),
  event("page.public_link_changed", ["page", "Plans"], { includeSubpages: true, password: false, expiresAt: "2026-02-01T00:00:00.000Z" }),
  event("page.shared", ["page", "Plans"], { with: "Bo <bo@example.com>", from: "viewer", role: "editor" }),
  event("settings.changed", ["settings", "server"], { keys: ["pageTypes"], values: { pageTypes: { file: true } } }),
  event("settings.changed", ["settings", "plugins:example"], { keys: ["enabled"] }),
  event("settings.changed", ["settings", "mail"], { removed: true }),
  event("team_invitation.closed", ["invitation", null], { teamId: "team", role: "member", reason: "joined", memberRole: "admin" }),
  event("team_draft_recovery.requested", ["page", null]),
];

describe("the activity page", () => {
  it.each(LOCALES)("shows a line of every stored kind (%s)", (code) => {
    locale = code;
    const html = page(...STORED);
    expect(lines(html)).toBe(STORED.length);
    // In words: the codes of today's reasons and ways to sign in are never shown.
    expect(html.replace(/data-audit-event="[^"]*"/g, "")).not.toMatch(
      /oauth_revoked|refresh_reused|desktop_browser|code_reused|audit\.(reason|method|via|section|detail)\./,
    );
    expect(html).toContain(t("audit.reason.oauth_revoked"));
  });

  it.each(LOCALES)("shows what this version doesn't know as it was stored (%s)", (code) => {
    locale = code;
    const html = page(
      event("future.happening", ["gadget", "Thing"], { method: "telepathy", via: "owl", reason: "because", role: "wizard", from: "apprentice" }),
      event("settings.changed", ["settings", "retired-section"], { keys: ["enabled"] }),
      event("settings.changed", ["settings", null]),
      event("page.public_link_created", ["page", "Plans"], { expiresAt: "some day" }),
    );
    expect(lines(html)).toBe(4);
    for (const shown of ["future.happening", "Thing", "telepathy", "owl", "because", "wizard", "retired-section", "target-id", "some day"])
      expect(html).toContain(shown);
    expect(html).not.toMatch(/audit\.(reason|method|via|section)\./);
  });

  // Each alone, so that one line's fault can't hide another's. JSON may hold an object no text can be made of.
  const odd = { toString: null, code: 7 };
  it.each<[string, Partial<AuditEvent>, string[]]>([
    ["a time that can't be read", { createdAt: "some time" }, ["some time"]],
    ["an object as the reason", { details: { reason: odd } }, ['{"toString":null,"code":7}']],
    ["a number as the reason", { details: { reason: 42 } }, ["42"]],
    ["nothing as the reason", { details: { reason: null } }, []],
    ["an object as the way to sign in", { details: { method: odd } }, ['"code":7']],
    ["objects, numbers and nothing among the settings", { details: { keys: [odd, 5, null, "name"] } }, ['"code":7', "5, null, name"]],
    ["a text in place of the settings", { details: { keys: "name" } }, ["name"]],
    ["an object in place of the settings", { details: { keys: odd } }, ['"code":7']],
    ["nothing in place of the settings", { details: { keys: null } }, []],
    ["objects as roles and people", { details: { from: odd, to: odd, with: odd, member: odd, group: odd, token: odd } }, ['"code":7']],
    ["a number as the end date", { details: { expiresAt: 12345 } }, ["12345"]],
    ["a list in place of the details", { details: ["loose"] as unknown as AuditEvent["details"] }, ['["loose"]']],
  ])("shows a line with %s", (_, stored, shown) => {
    const html = page({ ...event("settings.changed", ["settings", "server"]), ...stored }).replaceAll("&quot;", '"');
    expect(lines(html)).toBe(1);
    for (const value of shown) expect(html).toContain(value);
    expect(html).not.toContain("[object Object]");
  });
});
