import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { dateTimeFormat, t } from "@nibloft/shared";
import { createMachineKeysClient } from "../src/machine-keys/client";
import { createMachineKeysController } from "../src/machine-keys/controller";
import { MachineKeysView, scopeLabel } from "../src/machine-keys/MachineKeysView";
import { NOW, SECRET, createFakeServer, makeEntry, makeKey, person, secretFor, wire, type FakeServer } from "./machineKeysHarness";
import { button, byAttr, change, click, expand, field, find, findAll, hasButton, must, submit, text, within, type El, type Item } from "./machineKeysTree";

vi.mock("../src/lib/branding", () => ({ BrandLogo: () => null, useBranding: () => ({ name: "Nibloft", customName: false, logoUrl: null }) }));
vi.mock("../src/components/ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/components/ui")>()),
  // The dialog without its focus handling, which needs a browser; what is inside it is what's under test.
  Modal: ({ title, locked, children }: { title: string; locked?: boolean; children: ReactNode }) => (
    <div role="dialog" aria-label={title} aria-modal="true" data-locked={locked ? "true" : undefined}>
      {children}
    </div>
  ),
}));

const DAY = 86_400_000;
const iso = (offsetMs: number) => new Date(NOW.getTime() + offsetMs).toISOString();
const stamp = (when: string) => dateTimeFormat({ dateStyle: "medium", timeStyle: "short" }).format(new Date(when));
const day = (when: Date) => dateTimeFormat({ dateStyle: "medium" }).format(when);

function mount(server: FakeServer = createFakeServer()) {
  const copy = vi.fn(async (_text: string) => true);
  const controller = createMachineKeysController({ client: createMachineKeysClient(server.fetch), copy, now: () => NOW });
  const element = () => <MachineKeysView state={controller.getState()} controller={controller} now={NOW} />;
  const ui = () => expand(element());
  const html = () => renderToStaticMarkup(element());
  const settle = async () => {
    await vi.waitFor(() => expect(controller.getState().busy).toBeNull());
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  /** Presses a button by its label and waits for what it set going. */
  const press = async (label: string, scope?: (items: Item[]) => Item[]) => {
    click(button(scope ? scope(ui()) : ui(), label));
    await settle();
  };
  return { controller, server, copy, ui, html, press, settle };
}
type Mounted = ReturnType<typeof mount>;

const dialog = (items: Item[]) => find(items, (el) => el.props.role === "dialog");
const listItem = (items: Item[], id: string) => must(items, (el) => el.tag === "li" && el.props["data-machine-key"] === id, `key ${id}`);

async function loaded(keys = [makeKey("a", { name: "Sync" })], extra: Partial<Parameters<typeof createFakeServer>[0]> = {}) {
  const m = mount(createFakeServer({ keys, ...extra }));
  await m.controller.load();
  return m;
}

async function fillAndIssue(m: Mounted, { name = "Directory sync", actions = ["usage:read"] }: { name?: string; actions?: string[] } = {}) {
  await m.press(t("machineKeys.issue"));
  change(field(m.ui(), t("machineKeys.form.name")), name);
  for (const action of actions) change(field(m.ui(), action), true);
  submit(must(m.ui(), (el) => el.tag === "form" && el.props["data-machine-key-form"] === true, "issue form"));
  await m.settle();
}

describe("the list", () => {
  it("explains that nothing is enabled until a key is issued", async () => {
    const m = await loaded([]);
    expect(text(m.ui())).toContain(t("machineKeys.empty"));
    expect(text(m.ui())).toContain(t("machineKeys.intro"));
    expect(hasButton(m.ui(), t("machineKeys.issue"))).toBe(true);
  });

  it("shows each key's status, binding, actions, last use and expiry, and only offers what its status allows", async () => {
    const m = await loaded([
      makeKey("act", { name: "Active", prefix: "nmk_act001", actions: ["policy:read", "policy:write"], expiresAt: iso(60 * DAY), lastUsedAt: iso(-3600_000) }),
      makeKey("soon", { name: "Soon", scope: { kind: "team", id: "team_a" }, actions: ["members:read"], expiresAt: iso(3 * DAY) }),
      makeKey("acct", { name: "Per account", scope: { kind: "account", id: "ada" }, actions: ["usage:read"] }),
      makeKey("late", { name: "Late", expiresAt: iso(-1000) }),
      makeKey("gone", { name: "Gone", status: "revoked", revokedAt: iso(-DAY) }),
    ]);
    const tree = m.ui();
    const status = (id: string) => text(must(listItem(tree, id).children, byAttr("data-key-status"), "status"));
    expect(status("act")).toBe(t("machineKeys.status.active"));
    expect(status("late")).toBe(t("machineKeys.status.expired"));
    expect(status("gone")).toBe(t("machineKeys.status.revoked"));
    expect(text(listItem(tree, "soon"))).toContain(t("machineKeys.scope.team", { id: "team_a" }));
    expect(text(listItem(tree, "acct"))).toContain(t("machineKeys.scope.account", { name: "Ada Lovelace (ada@example.test)" }));
    expect(text(listItem(tree, "act"))).toContain(t("machineKeys.scope.instance"));
    expect(text(listItem(tree, "act"))).toContain("policy:write");
    expect(text(listItem(tree, "act"))).toContain("nmk_act001…");
    expect(text(listItem(tree, "gone"))).toContain(t("machineKeys.revokedOn", { date: stamp(iso(-DAY)) }));
    expect(text(listItem(tree, "act"))).not.toContain(t("tokens.neverUsed"));
    expect(text(listItem(tree, "acct"))).toContain(t("tokens.neverUsed"));
    expect(text(listItem(tree, "acct"))).toContain(t("machineKeys.noExpiry"));
    // Expiring within a week is marked, and so is an expired key; a revoked one is not offered anything but its activity.
    const expiry = (id: string) => must(listItem(tree, id).children, byAttr("data-key-expiry"), "expiry");
    expect(expiry("soon").props.className).toContain("amber");
    expect(expiry("late").props.className).toContain("amber");
    expect(expiry("act").props.className).not.toContain("amber");
    for (const id of ["act", "soon", "acct"]) {
      expect(
        hasButton(listItem(tree, id).children, t("machineKeys.rotateKey", { name: id === "act" ? "Active" : id === "soon" ? "Soon" : "Per account" })),
      ).toBe(true);
    }
    for (const id of ["late", "gone"]) {
      const name = id === "late" ? "Late" : "Gone";
      expect(hasButton(listItem(tree, id).children, t("machineKeys.rotateKey", { name }))).toBe(false);
      expect(hasButton(listItem(tree, id).children, t("machineKeys.revokeKey", { name }))).toBe(false);
      expect(hasButton(listItem(tree, id).children, t("machineKeys.activityOf", { name }))).toBe(true);
    }
  });

  it("names the account or team a key is bound to, and falls back to the id", () => {
    expect(scopeLabel({ kind: "instance", id: null }, [])).toBe(t("machineKeys.scope.instance"));
    expect(scopeLabel({ kind: "account", id: "ghost" }, [])).toBe(t("machineKeys.scope.account", { name: "ghost" }));
    expect(scopeLabel({ kind: "team", id: "team_a" }, [])).toBe(t("machineKeys.scope.team", { id: "team_a" }));
  });

  it("shows a failed load with a way to try again, keeping what was shown", async () => {
    const m = await loaded([makeKey("a", { name: "Sync" })]);
    m.server.failOnce("GET /api/admin/machine-keys", { status: 403, body: { error: "forbidden" } });
    await m.controller.load();
    const alert = must(m.ui(), (el) => el.props.role === "alert", "alert");
    expect(text(alert)).toContain(t("machineKeys.loadError"));
    expect(text(alert)).toContain(t("machineKeys.error.forbidden"));
    expect(text(m.ui())).toContain("Sync");
    await m.press(t("machineKeys.reload"));
    expect(find(m.ui(), (el) => el.props.role === "alert")).toBeUndefined();
  });
});

describe("issuing a key", () => {
  it("opens a form with nothing allowed, a clear binding and a lifetime, and no purchase or upgrade prompt anywhere", async () => {
    const m = await loaded([]);
    await m.press(t("machineKeys.issue"));
    const tree = m.ui();
    const form = must(tree, (el) => el.tag === "form", "form").children;
    expect(field(form, t("machineKeys.form.name")).props.value).toBe("");
    expect(findAll(form, (el) => el.props.type === "checkbox").every((el) => el.props.checked === false)).toBe(true);
    expect(findAll(form, (el) => el.props.type === "checkbox")).toHaveLength(16);
    expect(text(form)).toContain(t("machineKeys.action.policyWrite"));
    expect(text(form)).toContain(t("machineKeys.action.accountsIdentityCheck"));
    expect(text(form)).toContain(t("machineKeys.action.aiVerifyActor"));
    expect(text(form)).not.toContain("groups:read");
    expect(text(form)).not.toContain("groups:write");
    expect(text(form)).not.toContain("members:match");
    expect(findAll(form, (el) => el.tag === "span" && text(el) === t("machineKeys.form.changesData"))).toHaveLength(8);
    const scopes = findAll(form, (el) => el.props.type === "radio");
    expect(scopes.map((el) => [el.props.value, el.props.checked])).toEqual([
      ["instance", true],
      ["team", false],
      ["account", false],
    ]);
    expect(field(form, t("tokens.expires")).props.value).toBe("90");
    expect(text(form)).toContain(t("machineKeys.expiry.on", { date: day(new Date(NOW.getTime() + 90 * DAY)) }));
    expect(text(m.ui()).toLowerCase()).not.toMatch(/upgrade|plan|pricing|purchase|buy|billing|cloud/);
    // There is no "select everything" shortcut.
    expect(hasButton(tree, "Select all")).toBe(false);
  });

  it("offers each scope only the actions it can hold, and a team or account to bind to", async () => {
    const m = await loaded([]);
    await m.press(t("machineKeys.issue"));
    change(field(m.ui(), "accounts:write"), true);
    change(field(m.ui(), "accounts:identity-check"), true);
    change(field(m.ui(), "ai:verify-actor"), true);
    change(field(m.ui(), "policy:read"), true);
    change(field(m.ui(), t("machineKeys.form.scopeTeam")), true);
    let form = must(m.ui(), (el) => el.tag === "form", "form").children;
    const boxes = findAll(form, (el) => el.props.type === "checkbox");
    expect(boxes).toHaveLength(11);
    expect(text(form)).not.toContain("accounts:write");
    expect(text(form)).not.toContain("accounts:identity-check");
    expect(text(form)).not.toContain("teams:write");
    expect(text(form)).not.toContain("ai:verify-actor");
    expect(field(form, "policy:write").props.checked).toBe(false);
    expect(text(form)).toContain("members:write");
    expect(text(form)).toContain(t("machineKeys.action.groupsRead"));
    expect(text(form)).toContain(t("machineKeys.action.groupsWrite"));
    change(field(form, "groups:write"), true);
    expect(field(m.ui(), "groups:read").props.checked).toBe(false);
    expect(field(m.ui(), "groups:write").props.checked).toBe(true);
    expect(text(form)).toContain(t("machineKeys.form.dropped"));
    expect(field(form, "policy:read").props.checked).toBe(true);
    expect(field(form, t("machineKeys.form.teamId")).props.value).toBe("");
    change(field(form, t("machineKeys.form.scopeAccount")), true);
    form = must(m.ui(), (el) => el.tag === "form", "form").children;
    expect(findAll(form, (el) => el.props.type === "checkbox")).toHaveLength(7);
    expect(text(form)).not.toContain("members:write");
    expect(text(form)).not.toContain("groups:write");
    expect(text(form)).not.toContain("ai:verify-actor");
    expect(field(form, "accounts:identity-check").props.checked).toBe(false);
    expect(field(form, "policy:write").props.checked).toBe(false);
    const options = findAll(form, (el) => el.tag === "option").map((o) => text(o));
    expect(options).toContain(t("machineKeys.form.chooseAccount"));
    expect(options).toContain("Ada Lovelace (ada@example.test)");
    expect(options.join()).not.toContain("Disabled");
    expect(options.join()).not.toContain("Guest");
  });

  it("offers matching waiting requests on a team key only, on its own and explained, and never ticks it itself", async () => {
    const m = await loaded([
      makeKey("old", { name: "Older", scope: { kind: "team", id: "team_a" }, actions: ["members:read", "members:write"] }),
      makeKey("next", { actions: ["members:read", "future:action"] }),
    ]);
    // Keys from before this action, or with one this screen doesn't know, are listed as they are.
    expect(text(listItem(m.ui(), "old"))).not.toContain("members:match");
    expect(text(listItem(m.ui(), "next"))).toContain("future:action");
    await m.press(t("machineKeys.issue"));
    change(field(m.ui(), t("machineKeys.form.name")), "Matching requests");
    change(field(m.ui(), t("machineKeys.form.scopeTeam")), true);
    change(field(m.ui(), t("machineKeys.form.teamId")), "team_a");
    change(field(m.ui(), "members:read"), true);
    expect(field(m.ui(), "members:match").props.checked).toBe(false);
    const option = must(m.ui(), (el) => el.tag === "label" && text(el).startsWith("members:match"), "members:match");
    // It only reads, so it isn't marked as changing data.
    expect(text(option)).toBe(`members:match${t("machineKeys.action.membersMatch")}`);
    change(field(m.ui(), "members:match"), true);
    submit(must(m.ui(), (el) => el.tag === "form", "issue form"));
    await m.settle();
    expect(m.server.keys()[0]).toMatchObject({ scope: { kind: "team", id: "team_a" }, actions: ["members:read", "members:match"] });
    m.controller.discardSecret();

    // Rotating the older key sends no actions, and it gets none.
    await m.press(t("machineKeys.rotateKey", { name: "Older" }));
    submit(must(m.ui(), byAttr("data-rotate-form"), "rotate form"));
    await m.settle();
    expect(m.server.calls.find((call) => call.path.endsWith("/rotate"))!.body).toEqual({ overlapMinutes: 60, expiresInDays: 90 });
    expect(m.server.keys()[0]).toMatchObject({ rotatedFrom: "old", actions: ["members:read", "members:write"] });
  });

  it("labels the exact pending member and keeps identity verification separate from policy actions", async () => {
    const m = await loaded([], {
      users: [
        person("active", "Alex"),
        person("pending", "Alex", { disabled: true, pendingActivation: true }),
        person("disabled", "Disabled", { disabled: true }),
        person("canceled", "Canceled", { disabled: true, provisioningState: "revoked" }),
      ],
    });
    await m.press(t("machineKeys.issue"));
    change(field(m.ui(), t("machineKeys.form.scopeAccount")), true);
    const account = () => field(m.ui(), t("machineKeys.form.account"));
    expect(findAll(account().children, (el) => el.tag === "option").map((el) => [el.props.value, text(el)])).toEqual([
      ["", t("machineKeys.form.chooseAccount")],
      ["active", "Alex (active@example.test)"],
      ["pending", t("machineKeys.accountPendingActivation", { name: "Alex (pending@example.test)" })],
    ]);

    change(account(), "active");
    change(field(m.ui(), "accounts:identity-check"), true);
    change(field(m.ui(), "policy:read"), true);
    change(field(m.ui(), "usage:read"), true);
    change(account(), "pending");
    const boxes = () => findAll(m.ui(), (el) => el.props.type === "checkbox");
    expect(boxes()).toHaveLength(3);
    expect(boxes().every((el) => el.props.checked === false)).toBe(true);
    expect(account().props.value).toBe("pending");
    expect(text(m.ui())).toContain(t("machineKeys.form.pendingActionsHelp"));
    expect(text(m.ui())).toContain(t("machineKeys.form.dropped"));

    change(field(m.ui(), "accounts:identity-check"), true);
    expect(field(m.ui(), "policy:read").props.disabled).toBe(true);
    expect(field(m.ui(), "policy:write").props.disabled).toBe(true);
    m.controller.toggleAction("policy:read", true);
    m.controller.toggleAction("usage:read", true);
    expect(m.controller.getState().form?.actions).toEqual(["accounts:identity-check"]);

    change(field(m.ui(), "accounts:identity-check"), false);
    change(field(m.ui(), "policy:read"), true);
    change(field(m.ui(), "policy:write"), true);
    expect(field(m.ui(), "accounts:identity-check").props.disabled).toBe(true);
    change(account(), "active");
    expect(boxes()).toHaveLength(7);
    expect(field(m.ui(), "accounts:identity-check").props.disabled).toBe(false);
    expect(field(m.ui(), "usage:read").props.checked).toBe(false);
    expect(m.controller.getState().form?.actions).toEqual(["policy:read", "policy:write"]);
  });

  it.each([
    { scope: { kind: "instance" }, action: "backup:read" },
    { scope: { kind: "instance" }, action: "scoped-backups:run" },
    { scope: { kind: "team", id: "team_a" }, action: "backup:run" },
    { scope: { kind: "account", id: "ada" }, action: "backup:read" },
  ] as const)("issues only the selected backup grant for $scope.kind and revokes it without exposing the secret", async ({ scope, action }) => {
    const m = await loaded([]);
    const name = "Backup integration";
    await m.press(t("machineKeys.issue"));
    if (scope.kind === "team") {
      change(field(m.ui(), t("machineKeys.form.scopeTeam")), true);
      change(field(m.ui(), t("machineKeys.form.teamId")), scope.id);
    } else if (scope.kind === "account") {
      change(field(m.ui(), t("machineKeys.form.scopeAccount")), true);
      change(field(m.ui(), t("machineKeys.form.account")), scope.id);
    }
    change(field(m.ui(), t("machineKeys.form.name")), name);
    const backupOption = (grant: string) => must(m.ui(), (el) => el.tag === "label" && text(el).startsWith(grant), grant);
    expect(text(backupOption("backup:read"))).toBe(`backup:read${t("machineKeys.action.backupRead")}`);
    expect(text(backupOption("backup:run"))).toBe(`backup:run${t("machineKeys.form.changesData")}${t("machineKeys.action.backupRun")}`);
    expect(field(m.ui(), "backup:read").props.checked).toBe(false);
    expect(field(m.ui(), "backup:run").props.checked).toBe(false);
    // For every account and team at once: only an instance key is offered it.
    const wide = `scoped-backups:run${t("machineKeys.form.changesData")}${t("machineKeys.action.scopedBackupsRun")}`;
    expect(text(must(m.ui(), byAttr("data-machine-key-form"), "issue form")).includes(wide)).toBe(scope.kind === "instance");
    change(field(m.ui(), action), true);
    expect(findAll(m.ui(), (el) => el.props.type === "checkbox" && el.props.checked)).toHaveLength(1);
    submit(must(m.ui(), byAttr("data-machine-key-form"), "issue form"));
    await m.settle();
    expect(m.server.calls.find((call) => call.method === "POST")?.body).toEqual({ name, scope, actions: [action], expiresInDays: 90 });
    expect(text(listItem(m.ui(), "new1"))).toContain(action);
    expect(m.html()).not.toContain(secretFor(1));
    click(button(m.ui(), t("machineKeys.secret.show")));
    expect(m.html()).toContain(secretFor(1));
    click(button(m.ui(), t("machineKeys.secret.done")));
    click(must(m.ui(), byAttr("data-close-anyway"), "close anyway"));

    await m.press(t("machineKeys.revokeKey", { name }));
    expect(text(dialog(m.ui())!).includes(t("machineKeys.revoke.backupRun"))).toBe(action !== "backup:read");
    expect(m.server.count("DELETE /api/admin/machine-keys/new1")).toBe(0);
    await m.press(t("machineKeys.revoke.confirm"));
    expect(m.server.count("DELETE /api/admin/machine-keys/new1")).toBe(1);
    expect(text(listItem(m.ui(), "new1"))).toContain(t("machineKeys.status.revoked"));
    expect(m.html()).not.toContain(secretFor(1));
    expect(wire(m.server)).not.toContain(secretFor(1));
    expect(m.copy).not.toHaveBeenCalled();
    expect(m.server.calls.every(({ path }) => path.startsWith("/api/admin/"))).toBe(true);
  });

  it("issues team groups and inference grants on independent keys and refreshes the list after each", async () => {
    const m = await loaded([]);
    await m.press(t("machineKeys.issue"));
    change(field(m.ui(), t("machineKeys.form.name")), "Directory groups");
    change(field(m.ui(), t("machineKeys.form.scopeTeam")), true);
    change(field(m.ui(), t("machineKeys.form.teamId")), "team_a");
    change(field(m.ui(), "groups:read"), true);
    change(field(m.ui(), "groups:write"), true);
    submit(must(m.ui(), (el) => el.tag === "form", "issue form"));
    await m.settle();
    expect(text(listItem(m.ui(), "new1"))).toContain("groups:write");
    m.controller.discardSecret();

    await fillAndIssue(m, { name: "Inference provider", actions: ["ai:verify-actor"] });
    expect(m.server.calls.filter((call) => call.method === "POST").map((call) => call.body)).toEqual([
      { name: "Directory groups", scope: { kind: "team", id: "team_a" }, actions: ["groups:read", "groups:write"], expiresInDays: 90 },
      { name: "Inference provider", scope: { kind: "instance" }, actions: ["ai:verify-actor"], expiresInDays: 90 },
    ]);
    expect(text(listItem(m.ui(), "new2"))).toContain("ai:verify-actor");
    expect(text(listItem(m.ui(), "new1"))).toContain("groups:read");
    expect(m.server.count("GET /api/admin/machine-keys")).toBe(3);
  });

  it.each([
    ["team", "machineKeys.form.scopeTeam", "machineKeys.form.teamId", "team_a"],
    ["account", "machineKeys.form.scopeAccount", "machineKeys.form.account", "ada"],
  ] as const)("warns about policy writes before issuing a %s key with only that action", async (kind, scope, target, id) => {
    const m = await loaded([]);
    await m.press(t("machineKeys.issue"));
    change(field(m.ui(), t("machineKeys.form.name")), "Policy update");
    change(field(m.ui(), t(scope)), true);
    change(field(m.ui(), t(target)), id);
    const warning = t("machineKeys.form.policyWriteWarning");
    expect(text(m.ui())).not.toContain(warning);
    change(field(m.ui(), "policy:write"), true);
    expect(text(m.ui())).toContain(warning);
    change(field(m.ui(), "policy:write"), false);
    expect(text(m.ui())).not.toContain(warning);
    change(field(m.ui(), "policy:write"), true);
    submit(must(m.ui(), (el) => el.tag === "form", "issue form"));
    await m.settle();
    expect(m.server.keys()[0]).toMatchObject({ scope: { kind, id }, actions: ["policy:write"] });
  });

  it("offers confirming identities for the whole instance only, with a warning of what it allows", async () => {
    const m = await loaded([]);
    await m.press(t("machineKeys.issue"));
    const warning = t("machineKeys.form.identityConfirmWarning");
    expect(text(m.ui())).toContain(t("machineKeys.action.accountsIdentityConfirm"));
    change(field(m.ui(), "accounts:write"), true);
    expect(field(m.ui(), "accounts:identity-confirm").props.checked).toBe(false);
    expect(text(m.ui())).not.toContain(warning);
    change(field(m.ui(), "accounts:identity-confirm"), true);
    expect(text(m.ui())).toContain(warning);
    for (const scope of ["machineKeys.form.scopeTeam", "machineKeys.form.scopeAccount"] as const) {
      change(field(m.ui(), t(scope)), true);
      expect(m.controller.getState().form!.actions).toEqual([]);
      expect(text(m.ui())).not.toContain("accounts:identity-confirm");
      expect(text(m.ui())).not.toContain(warning);
    }
  });

  it("offers making team keys for the whole instance only, with a warning of what it allows", async () => {
    const m = await loaded([]);
    await m.press(t("machineKeys.issue"));
    const warning = t("machineKeys.form.teamKeysWarning");
    expect(text(m.ui())).toContain(t("machineKeys.action.teamKeysWrite"));
    expect(field(m.ui(), "team-keys:write").props.checked).toBe(false);
    expect(text(m.ui())).not.toContain(warning);
    change(field(m.ui(), "team-keys:write"), true);
    expect(text(m.ui())).toContain(warning);
    for (const scope of ["machineKeys.form.scopeTeam", "machineKeys.form.scopeAccount"] as const) {
      change(field(m.ui(), t(scope)), true);
      expect(m.controller.getState().form!.actions).toEqual([]);
      expect(text(m.ui())).not.toContain("team-keys:write");
      expect(text(m.ui())).not.toContain(warning);
    }
  });

  it("names the key that made a team key, and shows that it stopped with that key", async () => {
    const m = await loaded([
      makeKey("setup", { name: "Setup", actions: ["teams:write", "team-keys:write"] }),
      makeKey("child", { name: "Members", scope: { kind: "team", id: "team_a" }, actions: ["members:read"], issuedBy: "setup" }),
      makeKey("plain", { name: "Plain" }),
    ]);
    const by = t("machineKeys.issuedBy", { name: "Setup" });
    expect(text(listItem(m.ui(), "child"))).toContain(by);
    expect(text(listItem(m.ui(), "plain"))).not.toContain(by);

    await m.press(t("machineKeys.rotateKey", { name: "Setup" }));
    expect(text(listItem(m.ui(), "setup"))).toContain(t("machineKeys.rotate.teamKeys"));
    await m.press(t("machineKeys.revokeKey", { name: "Plain" }));
    expect(text(dialog(m.ui())!)).not.toContain(t("machineKeys.revoke.teamKeys"));
    m.controller.cancelRevoke();
    await m.press(t("machineKeys.revokeKey", { name: "Setup" }));
    expect(text(dialog(m.ui())!)).toContain(t("machineKeys.revoke.teamKeys"));
    await m.press(t("machineKeys.revoke.confirm"));
    const child = listItem(m.ui(), "child");
    expect(child.props["data-status"]).toBe("revoked");
    expect(text(child)).toContain(t("machineKeys.endedWithIssuer"));
    expect(hasButton(child.children, t("machineKeys.rotateKey", { name: "Members" }))).toBe(false);
    expect(hasButton(child.children, t("machineKeys.revokeKey", { name: "Members" }))).toBe(false);
  });

  it("offers the lifetimes and warns about a key that never expires", async () => {
    const m = await loaded([]);
    await m.press(t("machineKeys.issue"));
    const select = field(m.ui(), t("tokens.expires"));
    expect(findAll(select.children, (el) => el.tag === "option").map((o) => [String(o.props.value), text(o)])).toEqual([
      ["30", t("tokens.days", { count: 30 })],
      ["90", t("tokens.days", { count: 90 })],
      ["180", t("tokens.days", { count: 180 })],
      ["365", t("tokens.days", { count: 365 })],
      ["never", t("tokens.never")],
    ]);
    change(select, "never");
    expect(text(m.ui())).toContain(t("machineKeys.expiry.never"));
    expect(find(m.ui(), (el) => el.props.id === "mk-expiry-hint")!.props.className).toContain("amber");
    change(field(m.ui(), t("tokens.expires")), "30");
    expect(text(m.ui())).not.toContain(t("machineKeys.expiry.never"));
  });

  it("says what is missing instead of sending it", async () => {
    const m = await loaded([]);
    await m.press(t("machineKeys.issue"));
    const send = () => submit(must(m.ui(), (el) => el.tag === "form", "form"));
    send();
    expect(text(find(m.ui(), (el) => el.props.role === "alert")!)).toBe(t("machineKeys.form.needName"));
    change(field(m.ui(), t("machineKeys.form.name")), "Sync");
    expect(find(m.ui(), (el) => el.props.role === "alert")).toBeUndefined();
    send();
    expect(text(find(m.ui(), (el) => el.props.role === "alert")!)).toBe(t("machineKeys.form.needActions"));
    change(field(m.ui(), t("machineKeys.form.scopeTeam")), true);
    change(field(m.ui(), "members:read"), true);
    send();
    expect(text(find(m.ui(), (el) => el.props.role === "alert")!)).toBe(t("machineKeys.form.needTeam"));
    expect(m.server.calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("closes the form on cancel without sending anything", async () => {
    const m = await loaded([]);
    await m.press(t("machineKeys.issue"));
    await m.press(t("common.cancel"));
    expect(find(m.ui(), (el) => el.tag === "form")).toBeUndefined();
    expect(m.server.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("disables the form while it is being sent, so a second press can't make a second key", async () => {
    const m = await loaded([]);
    await m.press(t("machineKeys.issue"));
    change(field(m.ui(), t("machineKeys.form.name")), "Sync");
    change(field(m.ui(), "usage:read"), true);
    const release = m.server.hold("POST /api/admin/machine-keys");
    const form = () => must(m.ui(), (el) => el.tag === "form", "form");
    submit(form());
    submit(form());
    const submitButton = must(form().children, (el) => el.tag === "button" && el.props.type === "submit", "submit");
    expect(submitButton.props.disabled).toBe(true);
    expect(text(submitButton)).toBe(t("machineKeys.form.issuing"));
    expect(must(form().children, (el) => el.tag === "button" && text(el) === t("common.cancel"), "cancel").props.disabled).toBe(true);
    expect(find(m.ui(), byAttr("data-issue-key"))).toBeUndefined();
    release();
    await m.settle();
    expect(m.server.count("POST /api/admin/machine-keys")).toBe(1);
  });

  it("keeps what was typed and says why when the server refuses it", async () => {
    const m = await loaded([]);
    await m.press(t("machineKeys.issue"));
    change(field(m.ui(), t("machineKeys.form.name")), "Sync");
    change(field(m.ui(), t("machineKeys.form.scopeTeam")), true);
    change(field(m.ui(), t("machineKeys.form.teamId")), "team_missing");
    change(field(m.ui(), "members:read"), true);
    submit(must(m.ui(), (el) => el.tag === "form", "form"));
    await m.settle();
    expect(text(find(m.ui(), (el) => el.props.role === "alert")!)).toBe(t("machineKeys.error.target"));
    expect(field(m.ui(), t("machineKeys.form.name")).props.value).toBe("Sync");
    expect(field(m.ui(), t("machineKeys.form.teamId")).props.value).toBe("team_missing");
    expect(field(m.ui(), "members:read").props.checked).toBe(true);
    expect(dialog(m.ui())).toBeUndefined();
  });

  it("says a dropped connection may have made the key, points at the list, and doesn't send again by itself", async () => {
    const m = await loaded([]);
    await m.press(t("machineKeys.issue"));
    change(field(m.ui(), t("machineKeys.form.name")), "Sync");
    change(field(m.ui(), "usage:read"), true);
    m.server.failOnce("POST /api/admin/machine-keys", "network");
    submit(must(m.ui(), (el) => el.tag === "form", "form"));
    await m.settle();
    expect(text(find(m.ui(), (el) => el.props.role === "alert")!)).toBe(t("machineKeys.error.unknownOutcome"));
    expect(m.server.count("POST /api/admin/machine-keys")).toBe(1);
    expect(find(m.ui(), (el) => el.tag === "form")).toBeDefined();
  });

  it("tells a non-administrator, without a key or a secret anywhere", async () => {
    const m = await loaded([], { admin: false });
    expect(text(find(m.ui(), (el) => el.props.role === "alert")!)).toContain(t("machineKeys.error.forbidden"));
  });
});

describe("the secret, shown once", () => {
  it("opens a dialog that can't be dismissed by accident, with the key hidden and not yet copied", async () => {
    const m = await loaded([]);
    await fillAndIssue(m);
    const box = must(m.ui(), (el) => el.props.role === "dialog", "dialog");
    expect(box.props["aria-label"]).toBe(t("machineKeys.secret.issuedTitle"));
    expect(box.props["data-locked"]).toBe("true");
    expect(text(box)).toContain(t("machineKeys.secret.warning", { name: "Directory sync" }));
    const secret = must(box.children, byAttr("data-secret"), "secret");
    expect(secret.props["data-revealed"]).toBe(false);
    expect(text(secret)).toBe(`${m.controller.getState().issued!.key.prefix}${"•".repeat(24)}`);
    // Hidden from the page itself, not only from the eye.
    expect(m.html()).not.toContain(secretFor(1));
    expect(find(box.children, (el) => el.tag === "input")).toBeUndefined();
    expect(m.html()).not.toContain('type="password"');
  });

  it("shows it on request, hides it again, and copies it only on a deliberate press", async () => {
    const m = await loaded([]);
    await fillAndIssue(m);
    expect(m.copy).not.toHaveBeenCalled();
    click(button(m.ui(), t("machineKeys.secret.show")));
    expect(text(must(m.ui(), byAttr("data-secret"), "secret"))).toBe(secretFor(1));
    expect(m.html()).toContain(secretFor(1));
    expect(button(m.ui(), t("machineKeys.secret.hide")).props["aria-pressed"]).toBe(true);
    click(button(m.ui(), t("machineKeys.secret.hide")));
    expect(m.html()).not.toContain(secretFor(1));
    await m.press(t("tokens.copy"));
    expect(m.copy).toHaveBeenCalledExactlyOnceWith(secretFor(1));
    expect(hasButton(m.ui(), t("tokens.copied"))).toBe(true);
  });

  it("says when copying failed, and still counts the key as unsaved", async () => {
    const m = await loaded([]);
    m.copy.mockResolvedValue(false);
    await fillAndIssue(m);
    await m.press(t("tokens.copy"));
    expect(text(m.ui())).toContain(t("machineKeys.secret.copyFailed"));
    click(button(m.ui(), t("machineKeys.secret.done")));
    expect(text(m.ui())).toContain(t("machineKeys.secret.unsaved"));
  });

  it("asks before closing an uncopied key, and drops it from the page when closed", async () => {
    const m = await loaded([]);
    await fillAndIssue(m);
    click(button(m.ui(), t("machineKeys.secret.done")));
    const warning = must(m.ui(), (el) => el.props.role === "alert" && text(el).includes(t("machineKeys.secret.unsaved")), "unsaved warning");
    expect(warning).toBeDefined();
    click(button(m.ui(), t("common.back")));
    expect(dialog(m.ui())).toBeDefined();
    click(button(m.ui(), t("machineKeys.secret.done")));
    click(must(m.ui(), byAttr("data-close-anyway"), "close anyway"));
    expect(dialog(m.ui())).toBeUndefined();
    expect(m.html()).not.toContain(secretFor(1));
    expect(JSON.stringify(m.controller.getState())).not.toContain(secretFor(1));
  });

  it("closes straight away after a copy, and the new key is in the list without its secret", async () => {
    const m = await loaded([]);
    await fillAndIssue(m, { name: "Directory sync", actions: ["usage:read", "audit:read"] });
    await m.press(t("tokens.copy"));
    click(button(m.ui(), t("machineKeys.secret.done")));
    expect(dialog(m.ui())).toBeUndefined();
    const item = find(m.ui(), (el) => el.tag === "li" && typeof el.props["data-machine-key"] === "string")!;
    expect(text(item)).toContain("Directory sync");
    expect(text(item)).toContain("usage:read");
    expect(text(item)).toContain("audit:read");
    expect(m.html()).not.toContain(secretFor(1));
    expect(wire(m.server)).not.toContain(secretFor(1));
  });

  it("is gone the moment the session changes, wherever the dialog was", async () => {
    const m = await loaded([]);
    await fillAndIssue(m);
    click(button(m.ui(), t("machineKeys.secret.show")));
    expect(m.html()).toContain(secretFor(1));
    m.controller.reset();
    expect(m.html()).not.toContain(secretFor(1));
    expect(dialog(m.ui())).toBeUndefined();
    expect(text(m.ui())).toContain(t("common.loading"));
  });
});

describe("rotating a key", () => {
  const live = () =>
    makeKey("a", { name: "Sync", prefix: "nmk_old001", actions: ["members:read"], scope: { kind: "team", id: "team_a" }, expiresAt: iso(60 * DAY) });

  it("offers a bounded overlap and a new lifetime, and says what it does", async () => {
    const m = await loaded([live()]);
    await m.press(t("machineKeys.rotateKey", { name: "Sync" }));
    const panel = must(m.ui(), byAttr("data-rotate-form"), "rotate form").children;
    expect(text(panel)).toContain(t("machineKeys.rotate.help"));
    expect(findAll(field(panel, t("machineKeys.rotate.overlap")).children, (el) => el.tag === "option").map((o) => [String(o.props.value), text(o)])).toEqual([
      ["0", t("machineKeys.overlap.none")],
      ["15", t("machineKeys.overlap.minutes", { count: 15 })],
      ["60", t("machineKeys.overlap.hours", { count: 1 })],
      ["240", t("machineKeys.overlap.hours", { count: 4 })],
      ["1440", t("machineKeys.overlap.hours", { count: 24 })],
    ]);
    expect(field(panel, t("machineKeys.rotate.overlap")).props.value).toBe("60");
    expect(field(panel, t("machineKeys.rotate.newExpiry")).props.value).toBe("90");
    expect(button(m.ui(), t("machineKeys.rotateKey", { name: "Sync" })).props["aria-expanded"]).toBe(true);
    await m.press(t("common.cancel"));
    expect(find(m.ui(), byAttr("data-rotate-form"))).toBeUndefined();
  });

  it("rotates, shows the new secret once and says how long the old key still works", async () => {
    const m = await loaded([live()]);
    await m.press(t("machineKeys.rotateKey", { name: "Sync" }));
    change(field(m.ui(), t("machineKeys.rotate.overlap")), "15");
    change(field(m.ui(), t("machineKeys.rotate.newExpiry")), "30");
    submit(must(m.ui(), byAttr("data-rotate-form"), "rotate form"));
    await m.settle();
    expect(m.server.calls.find((c) => c.path.endsWith("/rotate"))!.body).toEqual({ overlapMinutes: 15, expiresInDays: 30 });
    const box = must(m.ui(), (el) => el.props.role === "dialog", "dialog");
    expect(box.props["aria-label"]).toBe(t("machineKeys.secret.rotatedTitle"));
    expect(text(box)).toContain("nmk_old001");
    expect(text(box)).toContain(t("machineKeys.secret.overlapUntil", { prefix: "nmk_old001", time: stamp(iso(15 * 60_000)) }));
    expect(m.html()).not.toContain(secretFor(1));
    click(button(m.ui(), t("machineKeys.secret.show")));
    expect(m.html()).toContain(secretFor(1));
    await m.press(t("tokens.copy"));
    click(button(m.ui(), t("machineKeys.secret.done")));
    // The old key is listed as expiring soon, the new one as active and marked as a rotation.
    const items = findAll(m.ui(), (el) => el.tag === "li" && typeof el.props["data-machine-key"] === "string");
    expect(items).toHaveLength(2);
    expect(items.some((item) => text(item).includes(t("machineKeys.rotatedFrom")))).toBe(true);
    expect(m.html()).not.toContain(secretFor(1));
  });

  it("stops the old key at once when no overlap is chosen", async () => {
    const m = await loaded([live()]);
    await m.press(t("machineKeys.rotateKey", { name: "Sync" }));
    change(field(m.ui(), t("machineKeys.rotate.overlap")), "0");
    submit(must(m.ui(), byAttr("data-rotate-form"), "rotate form"));
    await m.settle();
    expect(text(must(m.ui(), (el) => el.props.role === "dialog", "dialog"))).toContain(t("machineKeys.secret.overlapNone", { prefix: "nmk_old001" }));
    click(button(m.ui(), t("machineKeys.secret.done")));
    click(must(m.ui(), byAttr("data-close-anyway"), "close anyway"));
    expect(text(listItem(m.ui(), "a").children)).toContain(t("machineKeys.status.revoked"));
  });

  it("shows why a rotation failed in its own panel, and leaves the old key as it was", async () => {
    const m = await loaded([live()]);
    await m.press(t("machineKeys.rotateKey", { name: "Sync" }));
    m.server.failOnce("POST /api/admin/machine-keys/a/rotate", { status: 429, body: { error: "too_many_requests" } });
    submit(must(m.ui(), byAttr("data-rotate-form"), "rotate form"));
    await m.settle();
    expect(text(within(m.ui(), byAttr("data-rotate-form"), "rotate form").filter((i) => typeof i !== "string" && i.props.role === "alert"))).toBe(
      t("machineKeys.error.tooMany"),
    );
    expect(dialog(m.ui())).toBeUndefined();
    expect(m.server.keys()).toHaveLength(1);
  });
});

describe("revoking a key", () => {
  it("asks for confirmation, naming the key and saying it takes effect immediately", async () => {
    const m = await loaded([makeKey("a", { name: "Sync", prefix: "nmk_abc123" })]);
    await m.press(t("machineKeys.revokeKey", { name: "Sync" }));
    const box = must(m.ui(), (el) => el.props.role === "dialog", "dialog");
    expect(box.props["aria-label"]).toBe(t("machineKeys.revoke.title", { name: "Sync" }));
    expect(text(box)).toContain(t("machineKeys.revoke.body", { prefix: "nmk_abc123" }));
    expect(m.server.calls.some((c) => c.method === "DELETE")).toBe(false);
    await m.press(t("common.cancel"));
    expect(dialog(m.ui())).toBeUndefined();
    expect(m.server.calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("revokes on confirmation, announces it politely, and stops offering the key's controls", async () => {
    const m = await loaded([makeKey("a", { name: "Sync" })]);
    await m.press(t("machineKeys.revokeKey", { name: "Sync" }));
    await m.press(t("machineKeys.revoke.confirm"));
    expect(m.server.calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual(["/api/admin/machine-keys/a"]);
    expect(dialog(m.ui())).toBeUndefined();
    const status = must(m.ui(), byAttr("data-machine-notice"), "status region");
    expect(status.props.role).toBe("status");
    expect(status.props["aria-live"]).toBe("polite");
    expect(text(status)).toBe(t("machineKeys.notice.revoked", { name: "Sync" }));
    expect(text(listItem(m.ui(), "a").children)).toContain(t("machineKeys.status.revoked"));
    expect(hasButton(m.ui(), t("machineKeys.revokeKey", { name: "Sync" }))).toBe(false);
  });

  it("keeps the dialog open with the reason when it fails, and sends once per press", async () => {
    const m = await loaded([makeKey("a", { name: "Sync" })]);
    await m.press(t("machineKeys.revokeKey", { name: "Sync" }));
    m.server.failOnce("DELETE /api/admin/machine-keys/a", { status: 500, body: { error: "boom" } });
    await m.press(t("machineKeys.revoke.confirm"));
    const box = must(m.ui(), (el) => el.props.role === "dialog", "dialog");
    expect(text(find(box.children, (el) => el.props.role === "alert")!)).toBe(t("common.errorStatus", { status: 500 }));
    expect(m.server.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
    expect(text(m.ui())).not.toContain(t("machineKeys.notice.revoked", { name: "Sync" }));
    const release = m.server.hold("DELETE /api/admin/machine-keys/a");
    click(button(m.ui(), t("machineKeys.revoke.confirm")));
    expect(must(m.ui(), byAttr("data-confirm-revoke"), "confirm").props.disabled).toBe(true);
    expect(must(m.ui(), (el) => el.props.role === "dialog", "dialog").props["data-locked"]).toBe("true");
    release();
    await m.settle();
    expect(m.server.calls.filter((c) => c.method === "DELETE")).toHaveLength(2);
  });
});

describe("a key's activity", () => {
  const audit = Array.from({ length: 25 }, (_, i) =>
    makeEntry(i + 1, "a", i === 1 ? { status: 403, event: "request.refused", action: null, ip: "198.51.100.9" } : {}),
  );

  it("opens its calls with time, event, route, status and address, flags refusals and loads more on request", async () => {
    const m = await loaded([makeKey("a", { name: "Sync" })], { audit });
    await m.press(t("machineKeys.activityOf", { name: "Sync" }));
    const region = must(m.ui(), byAttr("data-activity"), "activity").children;
    const rows = findAll(region, (el) => el.props["data-activity-entry"] !== undefined);
    expect(rows).toHaveLength(20);
    expect(text(rows[0]!)).toContain("policy.read");
    expect(text(rows[0]!)).toContain("GET /instance/policy");
    expect(text(rows[0]!)).toContain(t("machineKeys.activity.from", { ip: "203.0.113.7" }));
    const refused = rows[1]!;
    expect(text(refused)).toContain("request.refused");
    expect(find(refused.children, (el) => el.tag === "span" && text(el) === "403")!.props.className).toContain("red");
    expect(button(m.ui(), t("machineKeys.activityOf", { name: "Sync" })).props["aria-expanded"]).toBe(true);
    await m.press(t("machineKeys.activity.more"));
    expect(findAll(m.ui(), (el) => el.props["data-activity-entry"] !== undefined)).toHaveLength(25);
    expect(hasButton(m.ui(), t("machineKeys.activity.more"))).toBe(false);
    await m.press(t("common.close"));
    expect(find(m.ui(), byAttr("data-activity"))).toBeUndefined();
  });

  it("says when a key has made no calls yet, and when its activity couldn't be read", async () => {
    const m = await loaded([makeKey("a", { name: "Sync" })]);
    await m.press(t("machineKeys.activityOf", { name: "Sync" }));
    expect(text(must(m.ui(), byAttr("data-activity"), "activity"))).toContain(t("machineKeys.activity.empty"));
    await m.press(t("common.close"));
    m.server.failOnce("GET /api/admin/machine-keys/audit", "network");
    await m.press(t("machineKeys.activityOf", { name: "Sync" }));
    expect(text(find(m.ui(), (el) => el.props.role === "alert")!)).toBe(t("offline.unavailable"));
  });
});

describe("accessibility and small screens", () => {
  const everyDescriptionResolves = (html: string) => {
    const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
    for (const [, attr, list] of html.matchAll(/\s(aria-describedby|aria-labelledby)="([^"]+)"/g)) {
      for (const id of list!.split(" ")) expect(ids.has(id), `${attr} → #${id}`).toBe(true);
    }
  };
  const named = (tree: Item[]) => {
    for (const el of findAll(tree, (e) => e.tag === "button")) expect(text(el).trim() || el.props["aria-label"], "a button without a name").toBeTruthy();
    // Every field sits inside a label that says what it is.
    const labelled = new Set<El>(
      findAll(tree, (e) => e.tag === "label").flatMap((label) => findAll(label.children, (e) => ["input", "select", "textarea"].includes(e.tag))),
    );
    for (const control of findAll(tree, (e) => ["input", "select", "textarea"].includes(e.tag)))
      expect(labelled.has(control) || control.props["aria-label"], "a field without a label").toBeTruthy();
  };

  it("labels every control, links every description, and groups the radios and checkboxes in fieldsets with legends", async () => {
    const m = await loaded([makeKey("a", { name: "Sync" })], { audit: [makeEntry(1, "a")] });
    await m.press(t("machineKeys.issue"));
    change(field(m.ui(), t("machineKeys.form.scopeAccount")), true);
    named(m.ui());
    const html = m.html();
    everyDescriptionResolves(html);
    expect(html).toContain('aria-labelledby="mk-title"');
    expect(html).toContain('aria-labelledby="mk-form-title"');
    const legends = findAll(m.ui(), (el) => el.tag === "legend").map((l) => text(l));
    expect(legends).toEqual([t("machineKeys.form.scope"), t("machineKeys.form.actions")]);
    expect(findAll(m.ui(), (el) => el.tag === "fieldset")).toHaveLength(2);
    // Radios share a name so the arrow keys move between them.
    expect(new Set(findAll(m.ui(), (el) => el.props.type === "radio").map((el) => el.props.name))).toEqual(new Set(["mk-scope"]));
    // The name is required, announced, and kept off autofill.
    expect(field(m.ui(), t("machineKeys.form.name")).props).toMatchObject({ required: true, autoComplete: "off" });
    change(field(m.ui(), t("machineKeys.form.scopeTeam")), true);
    expect(field(m.ui(), t("machineKeys.form.teamId")).props).toMatchObject({ required: true, autoComplete: "off", spellCheck: false });
  });

  it("names each key's buttons by the key, and says which panel they open", async () => {
    const m = await loaded([makeKey("a", { name: "Sync" }), makeKey("b", { name: "Mail" })]);
    named(m.ui());
    for (const name of ["Sync", "Mail"]) {
      for (const label of [t("machineKeys.activityOf", { name }), t("machineKeys.rotateKey", { name }), t("machineKeys.revokeKey", { name })])
        expect(hasButton(m.ui(), label)).toBe(true);
    }
    expect(button(m.ui(), t("machineKeys.rotateKey", { name: "Sync" })).props["aria-expanded"]).toBe(false);
    // The visible words are part of the accessible names, so voice control still works.
    expect(t("machineKeys.rotateKey", { name: "Sync" })).toContain(t("machineKeys.rotate"));
    expect(t("machineKeys.revokeKey", { name: "Sync" })).toContain(t("machineKeys.revoke.action"));
    expect(t("machineKeys.activityOf", { name: "Sync" })).toContain(t("machineKeys.activity"));
  });

  it("gives the dialogs a name and the status text a live region, and states a status in words as well as colour", async () => {
    const m = await loaded([makeKey("a", { name: "Sync", status: "revoked", revokedAt: iso(-DAY) })]);
    const html = m.html();
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain(t("machineKeys.status.revoked"));
    await fillAndIssue(m);
    expect(m.html()).toContain(`role="dialog" aria-label="${t("machineKeys.secret.issuedTitle")}"`);
    named(m.ui());
    everyDescriptionResolves(m.html());
  });

  it("lets buttons wrap, stacks the action grid on a phone and breaks long values instead of scrolling the page", async () => {
    const m = await loaded([makeKey("a", { name: "A very long integration name ".repeat(4), actions: ["accounts:read", "policy:write"] })]);
    await m.press(t("machineKeys.issue"));
    const html = m.html();
    expect(html).toContain("sm:grid-cols-2");
    expect(html.match(/flex flex-wrap/g)!.length).toBeGreaterThanOrEqual(3);
    expect(html).toContain("break-words");
    expect(html).toContain("break-all");
    expect(html).not.toMatch(/overflow-x-(auto|scroll)|min-w-\[|w-\[\d{3,}px\]/);
  });
});

describe("what the page never carries", () => {
  it("has no secret in any state it passes through, in markup or in what was sent", async () => {
    const m = await loaded([makeKey("a", { name: "Sync", prefix: "nmk_old001" })]);
    const seen: string[] = [m.html()];
    await fillAndIssue(m);
    seen.push(m.html());
    click(button(m.ui(), t("machineKeys.secret.show")));
    click(button(m.ui(), t("machineKeys.secret.hide")));
    seen.push(m.html());
    await m.press(t("tokens.copy"));
    click(button(m.ui(), t("machineKeys.secret.done")));
    seen.push(m.html());
    await m.press(t("machineKeys.rotateKey", { name: "Sync" }));
    seen.push(m.html());
    await m.press(t("common.cancel"));
    await m.press(t("machineKeys.revokeKey", { name: "Sync" }));
    await m.press(t("machineKeys.revoke.confirm"));
    seen.push(m.html());
    await m.press(t("machineKeys.activityOf", { name: "Sync" }));
    seen.push(m.html());
    for (const html of seen) expect(html).not.toContain(secretFor(1));
    expect(wire(m.server)).not.toContain("nmk_Zx9Q");
    expect(SECRET).toContain("nmk_Zx9Q");
  });
});
