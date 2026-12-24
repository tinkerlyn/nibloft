import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "@nibloft/shared";
import { createMachineKeysClient } from "../src/machine-keys/client";
import { bindLifecycle, createMachineKeysController, effectiveStatus, formProblem, issueBody, type IssueForm } from "../src/machine-keys/controller";
import { NOW, SECRET, createFakeServer, makeEntry, makeKey, secretFor, wire, type FakeServer } from "./machineKeysHarness";

const DAY = 86_400_000;
const ISSUE = "POST /api/admin/machine-keys";

function setup(server: FakeServer = createFakeServer(), copy = vi.fn(async (_text: string) => true)) {
  const controller = createMachineKeysController({ client: createMachineKeysClient(server.fetch), copy, now: () => NOW });
  return { controller, server, copy, state: controller.getState };
}
type Setup = ReturnType<typeof setup>;

/** Fills the form like a person would: a name, a resource, the actions, a lifetime. */
function fill(
  { controller }: Setup,
  form: {
    name?: string;
    scope?: "instance" | "team" | "account";
    teamId?: string;
    accountId?: string;
    actions?: Parameters<typeof controller.toggleAction>[0][];
    days?: number | null;
  } = {},
) {
  controller.openForm();
  controller.setName(form.name ?? "Directory sync");
  controller.setScope(form.scope ?? "instance");
  if (form.teamId) controller.setTeamId(form.teamId);
  if (form.accountId) controller.setAccountId(form.accountId);
  for (const action of form.actions ?? ["usage:read"]) controller.toggleAction(action, true);
  if (form.days !== undefined) controller.setExpiry(form.days);
}

/** Everything a person can see or a program could read back, other than the one-time dialog. */
/** The body of the last write sent (the list is read again after each one). */
const lastWrite = (server: FakeServer) => server.calls.filter((c) => c.method === "POST").at(-1)!.body;

const visibleApartFromSecret = (s: Setup) => {
  const { issued: _issued, ...rest } = s.state();
  return JSON.stringify(rest);
};

describe("loading", () => {
  it("loads the keys and the accounts once, and nothing polls", async () => {
    vi.useFakeTimers();
    try {
      const s = setup(createFakeServer({ keys: [makeKey("a"), makeKey("b")] }));
      await s.controller.load();
      expect(s.state().keys).toMatchObject({ status: "ready", error: null });
      expect(s.state().keys.items.map((k) => k.id)).toEqual(["a", "b"]);
      expect(s.state().accounts.map((a) => a.id)).toEqual(["ada", "grace"]);
      const calls = s.server.calls.length;
      await vi.advanceTimersByTimeAsync(24 * 3_600_000);
      expect(s.server.calls).toHaveLength(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps what was shown when a reload fails, and says so", async () => {
    const s = setup(createFakeServer({ keys: [makeKey("a")] }));
    await s.controller.load();
    s.server.failOnce("GET /api/admin/machine-keys", "network");
    await s.controller.load();
    expect(s.state().keys).toMatchObject({ status: "error", error: t("offline.unavailable") });
    expect(s.state().keys.items).toHaveLength(1);
    await s.controller.load();
    expect(s.state().keys.status).toBe("ready");
  });

  it("keeps the refreshed list after issuance when an earlier reload arrives late", async () => {
    const server = createFakeServer({ keys: [makeKey("existing")] });
    const stale = Promise.withResolvers<Response>();
    let holdReload = false;
    const client = createMachineKeysClient((path, init) => {
      if (holdReload && init.method === "GET" && path === "/api/admin/machine-keys") return stale.promise;
      return server.fetch(path, init);
    });
    const controller = createMachineKeysController({ client, copy: vi.fn(), now: () => NOW });
    await controller.load();
    holdReload = true;
    const reload = controller.load();
    holdReload = false;
    controller.openForm();
    controller.setName("Inference provider");
    controller.toggleAction("ai:verify-actor", true);
    await controller.submitIssue();
    stale.resolve(Response.json({ keys: [makeKey("existing")] }));
    await reload;
    const state = controller.getState();
    expect(state.keys.items.map((key) => key.id)).toEqual(["new1", "existing"]);
    expect(state.keys.items[0]?.actions).toEqual(["ai:verify-actor"]);
    expect(state.issued?.key.id).toBe("new1");
  });

  it("loads without account names when the people can't be read", async () => {
    const s = setup(createFakeServer({ keys: [makeKey("a")] }));
    s.server.failOnce("GET /api/admin/users", { status: 500, body: { error: "boom" } });
    await s.controller.load();
    expect(s.state().keys.status).toBe("ready");
    expect(s.state().accounts).toEqual([]);
  });

  it("shows a non-administrator the server's refusal", async () => {
    const s = setup(createFakeServer({ admin: false }));
    await s.controller.load();
    expect(s.state().keys).toMatchObject({ status: "error", error: t("machineKeys.error.forbidden") });
  });

  it("counts a key as expired once its time has passed, even before a reload", () => {
    const key = makeKey("a", { expiresAt: new Date(NOW.getTime() - 1000).toISOString() });
    expect(effectiveStatus(key, NOW)).toBe("expired");
    expect(effectiveStatus(makeKey("a", { expiresAt: new Date(NOW.getTime() + DAY).toISOString() }), NOW)).toBe("active");
    expect(effectiveStatus(makeKey("a", { status: "revoked" }), NOW)).toBe("revoked");
  });
});

describe("issuing: least privilege and a clear binding", () => {
  it("starts with no action ticked, the instance's narrowest default lifetime, and asks for what is missing", async () => {
    const s = setup();
    await s.controller.load();
    s.controller.openForm();
    const form = s.state().form!;
    expect(form).toMatchObject({ actions: [], scope: "instance", expiresInDays: 90 });
    expect(formProblem(form)).toBe(t("machineKeys.form.needName"));
    s.controller.setName("  ");
    expect(formProblem(s.state().form!)).toBe(t("machineKeys.form.needName"));
    s.controller.setName("Sync");
    expect(formProblem(s.state().form!)).toBe(t("machineKeys.form.needActions"));
    s.controller.setScope("team");
    s.controller.toggleAction("members:read", true);
    expect(formProblem(s.state().form!)).toBe(t("machineKeys.form.needTeam"));
    s.controller.setScope("account");
    s.controller.toggleAction("usage:read", true);
    expect(formProblem(s.state().form!)).toBe(t("machineKeys.form.needAccount"));
    s.controller.setAccountId("ada");
    expect(formProblem(s.state().form!)).toBeNull();
  });

  it("only allows the actions a scope can hold, and unticks the ones a new scope can't", () => {
    const s = setup();
    fill(s, { actions: ["accounts:write", "policy:read", "members:write"] });
    expect(s.state().form!.actions).toEqual(["accounts:write", "policy:read", "members:write"]);
    s.controller.setScope("team");
    expect(s.state().form).toMatchObject({ actions: ["policy:read", "members:write"], dropped: true });
    s.controller.toggleAction("accounts:read", true);
    s.controller.toggleAction("teams:write", true);
    expect(s.state().form!.actions).not.toContain("accounts:read");
    expect(s.state().form!.actions).not.toContain("teams:write");
    s.controller.setScope("account");
    expect(s.state().form!.actions).toEqual(["policy:read"]);
    // Ticking something afterwards clears the notice.
    s.controller.toggleAction("usage:read", true);
    expect(s.state().form!.dropped).toBe(false);
    // Back to the instance: nothing comes back by itself.
    s.controller.setScope("instance");
    expect(s.state().form!.actions).toEqual(["policy:read", "usage:read"]);
  });

  it("keeps matching waiting requests to a team key, and doesn't bring it back", () => {
    const s = setup();
    fill(s, { actions: ["policy:read"] });
    s.controller.toggleAction("members:match", true);
    expect(s.state().form!.actions).toEqual(["policy:read"]);
    s.controller.setScope("team");
    s.controller.toggleAction("members:match", true);
    expect(s.state().form!.actions).toEqual(["policy:read", "members:match"]);
    s.controller.setScope("instance");
    expect(s.state().form).toMatchObject({ actions: ["policy:read"], dropped: true });
    s.controller.setScope("team");
    expect(s.state().form!.actions).toEqual(["policy:read"]);
  });

  it("sends the binding and only the actions of the scope, in the server's order, trimmed", async () => {
    const s = setup();
    fill(s, { name: "  Team sync  ", scope: "team", teamId: " team_a ", actions: ["usage:read", "members:read"], days: 30 });
    expect(issueBody(s.state().form!)).toEqual({
      name: "Team sync",
      scope: { kind: "team", id: "team_a" },
      actions: ["members:read", "usage:read"],
      expiresInDays: 30,
    });
    await s.controller.submitIssue();
    expect(lastWrite(s.server)).toEqual({
      name: "Team sync",
      scope: { kind: "team", id: "team_a" },
      actions: ["members:read", "usage:read"],
      expiresInDays: 30,
    });
  });

  it("binds an account by its id, and an instance key carries no id", async () => {
    const s = setup();
    await s.controller.load();
    fill(s, { scope: "account", accountId: "ada", actions: ["policy:read"] });
    await s.controller.submitIssue();
    expect(lastWrite(s.server)).toMatchObject({ scope: { kind: "account", id: "ada" } });
    fill(s, { scope: "instance", actions: ["audit:read"], days: null });
    await s.controller.submitIssue();
    expect(lastWrite(s.server)).toEqual({ name: "Directory sync", scope: { kind: "instance" }, actions: ["audit:read"], expiresInDays: null });
  });

  it("sends nothing while the form is incomplete", async () => {
    const s = setup();
    s.controller.openForm();
    await s.controller.submitIssue();
    expect(s.state().form!.error).toBe(t("machineKeys.form.needName"));
    expect(s.server.calls).toHaveLength(0);
  });

  it("refuses a team that doesn't exist with a clear message, and keeps the form for another try", async () => {
    const s = setup();
    fill(s, { scope: "team", teamId: "team_missing", actions: ["members:read"] });
    await s.controller.submitIssue();
    expect(s.state().form).toMatchObject({ error: t("machineKeys.error.target"), name: "Directory sync", teamId: "team_missing" });
    expect(s.state().busy).toBeNull();
    expect(s.state().issued).toBeNull();
  });

  it("shows a refused input in the form without losing it", async () => {
    const s = setup();
    fill(s, { name: "x".repeat(101), actions: ["usage:read"] });
    await s.controller.submitIssue();
    expect(s.state().form!.error).toMatch(/^Invalid input/);
    expect(s.state().form!.name).toHaveLength(101);
  });

  it("sends one request however many times submit is pressed", async () => {
    const s = setup();
    fill(s);
    const release = s.server.hold(ISSUE);
    const first = s.controller.submitIssue();
    const again = s.controller.submitIssue();
    await again;
    expect(s.state().busy).toBe("issue");
    release();
    await first;
    expect(s.server.count(ISSUE)).toBe(1);
    expect(s.server.keys()).toHaveLength(1);
  });

  it("does not retry after a dropped connection, reloads the list, and leaves the next try to the person", async () => {
    const s = setup();
    await s.controller.load();
    fill(s);
    s.server.failOnce(ISSUE, "network");
    const reads = s.server.count("GET /api/admin/machine-keys");
    await s.controller.submitIssue();
    expect(s.server.count(ISSUE)).toBe(1);
    expect(s.server.count("GET /api/admin/machine-keys")).toBe(reads + 1);
    expect(s.state().form!.error).toBe(t("machineKeys.error.unknownOutcome"));
    expect(s.state().issued).toBeNull();
    await s.controller.submitIssue();
    expect(s.server.count(ISSUE)).toBe(2);
    expect(s.state().issued).not.toBeNull();
  });
});

describe("the one-time secret", () => {
  async function issue(s: Setup = setup()) {
    await s.controller.load();
    fill(s);
    await s.controller.submitIssue();
    return s;
  }

  it("is shown once after issuing, hidden until asked for, and only in the dialog's state", async () => {
    const s = await issue();
    expect(s.state().form).toBeNull();
    expect(s.state().issued).toMatchObject({ kind: "issued", secret: secretFor(1), revealed: false, copied: false, key: { name: "Directory sync" } });
    expect(visibleApartFromSecret(s)).not.toContain(secretFor(1));
    // The list refreshed by itself, and still doesn't carry it.
    expect(s.state().keys.items[0]!.name).toBe("Directory sync");
    s.controller.reveal(true);
    expect(s.state().issued!.revealed).toBe(true);
    s.controller.reveal(false);
    expect(s.state().issued!.revealed).toBe(false);
  });

  it("is copied only when asked, and only the secret on screen", async () => {
    const s = await issue();
    expect(s.copy).not.toHaveBeenCalled();
    await s.controller.copySecret();
    expect(s.copy).toHaveBeenCalledOnce();
    expect(s.copy).toHaveBeenCalledWith(secretFor(1));
    expect(s.state().issued).toMatchObject({ copied: true, copyFailed: false });
  });

  it("says when it couldn't be copied, and doesn't count that as saved", async () => {
    const s = await issue(
      setup(
        createFakeServer(),
        vi.fn(async () => false),
      ),
    );
    await s.controller.copySecret();
    expect(s.state().issued).toMatchObject({ copied: false, copyFailed: true });
    const throws = await issue(
      setup(
        createFakeServer(),
        vi.fn(async () => Promise.reject(new Error(SECRET))),
      ),
    );
    await throws.controller.copySecret();
    expect(throws.state().issued).toMatchObject({ copied: false, copyFailed: true });
  });

  it("asks before it is dropped unseen, and is gone once dismissed", async () => {
    const s = await issue();
    s.controller.dismissSecret();
    expect(s.state().issued).toMatchObject({ confirmingClose: true });
    s.controller.keepSecret();
    expect(s.state().issued).toMatchObject({ confirmingClose: false, secret: secretFor(1) });
    s.controller.dismissSecret();
    s.controller.dismissSecret();
    expect(s.state().issued).toBeNull();
    expect(JSON.stringify(s.state())).not.toContain(secretFor(1));
  });

  it("closes at once after a copy", async () => {
    const s = await issue();
    await s.controller.copySecret();
    s.controller.dismissSecret();
    expect(s.state().issued).toBeNull();
  });

  it("is dropped when the page goes away, and when the session changes", async () => {
    const listeners = { session: [] as (() => void)[], hide: [] as (() => void)[] };
    const s = await issue();
    const stop = bindLifecycle(s.controller, {
      onSessionChange: (l) => (listeners.session.push(l), () => void listeners.session.splice(0)),
      onPageHide: (l) => (listeners.hide.push(l), () => void listeners.hide.splice(0)),
    });
    listeners.hide[0]!();
    expect(s.state().issued).toBeNull();
    // The list is still there after the page was hidden and shown again.
    expect(s.state().keys.items.length).toBeGreaterThan(0);
    const again = await issue(s);
    expect(again.state().issued).not.toBeNull();
    const reads = s.server.count("GET /api/admin/machine-keys");
    listeners.session[0]!();
    expect(s.state()).toMatchObject({ issued: null, form: null, activity: null, notice: null });
    await vi.waitFor(() => expect(s.server.count("GET /api/admin/machine-keys")).toBe(reads + 1));
    stop();
    expect(listeners.session).toHaveLength(0);
    expect(listeners.hide).toHaveLength(0);
  });

  it("never comes back from a request that was in flight when the session changed", async () => {
    const s = setup();
    await s.controller.load();
    fill(s);
    const release = s.server.hold(ISSUE);
    const pending = s.controller.submitIssue();
    s.controller.reset();
    release();
    await pending;
    expect(s.state().issued).toBeNull();
    expect(s.state().form).toBeNull();
    expect(s.state().busy).toBeNull();
    expect(JSON.stringify(s.state())).not.toContain(secretFor(1));
    // And a copy that finishes after dismissal doesn't revive anything.
    const late = await (async () => {
      const t2 = await issue();
      const slow = t2.controller.copySecret();
      t2.controller.reset();
      await slow;
      return t2;
    })();
    expect(late.state().issued).toBeNull();
  });

  it("is never in a URL, a header, a later request, an error, a notice or the list", async () => {
    const s = await issue();
    const secret = s.state().issued!.secret;
    // Everything that follows: reloads that fail, activity, rotation errors, a revocation.
    s.server.failOnce("GET /api/admin/machine-keys", { status: 500, body: { error: "boom" } });
    await s.controller.load();
    await s.controller.showActivity(s.state().keys.items[0]!.id);
    s.controller.dismissSecret();
    s.controller.dismissSecret();
    s.controller.askRevoke(s.state().keys.items[0]!.id);
    await s.controller.confirmRevoke();
    expect(wire(s.server)).not.toContain(secret);
    expect(visibleApartFromSecret(s)).not.toContain(secret);
    expect(String(s.state().keys.error)).not.toContain(secret);
  });

  it("is never written to browser storage, caches, the history, the console or the address", async () => {
    const touched: string[] = [];
    const trap = (name: string) =>
      new Proxy(
        {},
        { get: (_t, prop) => (touched.push(`${name}.${String(prop)}`), () => undefined), set: (_t, prop) => (touched.push(`${name}.${String(prop)}=`), true) },
      );
    const noisy = ["log", "info", "warn", "error", "debug"].map((method) => vi.spyOn(console, method as "log").mockImplementation(() => {}));
    for (const name of ["localStorage", "sessionStorage", "indexedDB", "caches", "history", "location", "document", "navigator"])
      vi.stubGlobal(name, trap(name));
    try {
      const s = await issue();
      s.controller.reveal(true);
      await s.controller.copySecret();
      s.controller.dismissSecret();
      s.controller.reset();
      expect(touched).toEqual([]);
      for (const spy of noisy) expect(JSON.stringify(spy.mock.calls)).not.toContain("nmk_");
    } finally {
      vi.unstubAllGlobals();
      noisy.forEach((spy) => spy.mockRestore());
    }
  });
});

describe("rotation", () => {
  const live = () =>
    makeKey("a", {
      name: "Sync",
      prefix: "nmk_old001",
      actions: ["members:read"],
      scope: { kind: "team", id: "team_a" },
      expiresAt: new Date(NOW.getTime() + 60 * DAY).toISOString(),
    });

  it("offers a bounded overlap and a lifetime, defaulting to an hour and 90 days", async () => {
    const s = setup(createFakeServer({ keys: [live()] }));
    await s.controller.load();
    s.controller.openRotate("a");
    expect(s.state().rotate).toMatchObject({ keyId: "a", overlapMinutes: 60, expiresInDays: 90 });
  });

  it("issues a key with the same resource and actions, shows its secret once and says when the old key stops", async () => {
    const s = setup(createFakeServer({ keys: [live()] }));
    await s.controller.load();
    s.controller.openRotate("a");
    s.controller.setOverlap(15);
    s.controller.setRotateExpiry(30);
    await s.controller.submitRotate();
    expect(s.server.calls.find((c) => c.path.endsWith("/rotate"))).toMatchObject({
      method: "POST",
      path: "/api/admin/machine-keys/a/rotate",
      body: { overlapMinutes: 15, expiresInDays: 30 },
    });
    expect(s.state().rotate).toBeNull();
    expect(s.state().issued).toMatchObject({
      kind: "rotated",
      secret: secretFor(1),
      key: { name: "Sync", rotatedFrom: "a", scope: { kind: "team", id: "team_a" }, actions: ["members:read"] },
      previous: { prefix: "nmk_old001", endsAt: new Date(NOW.getTime() + 15 * 60_000).toISOString() },
    });
    // The list now shows the old key stopping soon and the new one.
    const old = s.state().keys.items.find((k) => k.id === "a")!;
    expect(new Date(old.expiresAt!).getTime()).toBe(NOW.getTime() + 15 * 60_000);
    expect(s.state().keys.items.some((k) => k.rotatedFrom === "a")).toBe(true);
  });

  it("stops the old key at once when no overlap is chosen", async () => {
    const s = setup(createFakeServer({ keys: [live()] }));
    await s.controller.load();
    s.controller.openRotate("a");
    s.controller.setOverlap(0);
    await s.controller.submitRotate();
    expect(s.state().issued!.previous).toEqual({ prefix: "nmk_old001", endsAt: null });
    expect(s.state().keys.items.find((k) => k.id === "a")!.status).toBe("revoked");
  });

  it("never claims an overlap longer than the old key had left", async () => {
    const soon = new Date(NOW.getTime() + 10 * 60_000).toISOString();
    const s = setup(createFakeServer({ keys: [{ ...live(), expiresAt: soon }] }));
    await s.controller.load();
    s.controller.openRotate("a");
    s.controller.setOverlap(240);
    await s.controller.submitRotate();
    expect(s.state().issued!.previous!.endsAt).toBe(soon);
  });

  it("only rotates a key that is active", async () => {
    const s = setup(
      createFakeServer({
        keys: [
          makeKey("r", { status: "revoked", revokedAt: "2026-12-01T00:00:00.000Z" }),
          makeKey("e", { expiresAt: new Date(NOW.getTime() - 1000).toISOString() }),
          makeKey("a"),
        ],
      }),
    );
    await s.controller.load();
    s.controller.openRotate("r");
    s.controller.openRotate("e");
    s.controller.openRotate("missing");
    expect(s.state().rotate).toBeNull();
    s.controller.openRotate("a");
    expect(s.state().rotate!.keyId).toBe("a");
  });

  it("explains a key that went away meanwhile, and refreshes the list", async () => {
    const s = setup(createFakeServer({ keys: [live()] }));
    await s.controller.load();
    s.controller.openRotate("a");
    s.server.setKeys([{ ...live(), revokedAt: NOW.toISOString() }]);
    await s.controller.submitRotate();
    expect(s.state().rotate!.error).toBe(t("machineKeys.error.gone"));
    expect(s.state().issued).toBeNull();
    expect(s.state().keys.items[0]!.status).toBe("revoked");
  });

  it("does not repeat a rotation whose answer was lost", async () => {
    const s = setup(createFakeServer({ keys: [live()] }));
    await s.controller.load();
    s.controller.openRotate("a");
    s.server.failOnce("POST /api/admin/machine-keys/a/rotate", { status: 503, body: {} });
    await s.controller.submitRotate();
    expect(s.server.calls.filter((c) => c.path.endsWith("/rotate"))).toHaveLength(1);
    expect(s.state().rotate!.error).toBe(t("machineKeys.error.unknownOutcome"));
    expect(s.state().busy).toBeNull();
  });
});

describe("revoking", () => {
  it("asks first, and a cancel changes nothing", async () => {
    const s = setup(createFakeServer({ keys: [makeKey("a")] }));
    await s.controller.load();
    s.controller.askRevoke("a");
    expect(s.state().revoke).toEqual({ keyId: "a", error: null });
    s.controller.cancelRevoke();
    expect(s.state().revoke).toBeNull();
    expect(s.server.calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("revokes at once on confirmation, says so, and shows the key as revoked", async () => {
    const s = setup(createFakeServer({ keys: [makeKey("a", { name: "Sync" })] }));
    await s.controller.load();
    s.controller.askRevoke("a");
    await s.controller.confirmRevoke();
    expect(s.server.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
    expect(s.state()).toMatchObject({ revoke: null, busy: null, notice: t("machineKeys.notice.revoked", { name: "Sync" }) });
    expect(s.state().keys.items[0]!.status).toBe("revoked");
  });

  it("keeps the confirmation open with the reason when it fails, and sends once per confirmation", async () => {
    const s = setup(createFakeServer({ keys: [makeKey("a")] }));
    await s.controller.load();
    s.controller.askRevoke("a");
    s.server.failOnce("DELETE /api/admin/machine-keys/a", { status: 500, body: { error: "boom" } });
    await s.controller.confirmRevoke();
    expect(s.state().revoke).toEqual({ keyId: "a", error: t("common.errorStatus", { status: 500 }) });
    expect(s.state().keys.items[0]!.status).toBe("active");
    const release = s.server.hold("DELETE /api/admin/machine-keys/a");
    const first = s.controller.confirmRevoke();
    await s.controller.confirmRevoke();
    release();
    await first;
    expect(s.server.calls.filter((c) => c.method === "DELETE")).toHaveLength(2);
  });

  it("only asks about a key that is active", async () => {
    const s = setup(
      createFakeServer({
        keys: [
          makeKey("r", { status: "revoked", revokedAt: "2026-12-01T00:00:00.000Z" }),
          makeKey("e", { expiresAt: new Date(NOW.getTime() - 1000).toISOString() }),
        ],
      }),
    );
    await s.controller.load();
    s.controller.askRevoke("r");
    s.controller.askRevoke("e");
    expect(s.state().revoke).toBeNull();
  });

  it("explains a key already revoked elsewhere, and refreshes", async () => {
    const s = setup(createFakeServer({ keys: [makeKey("a")] }));
    await s.controller.load();
    s.controller.askRevoke("a");
    s.server.setKeys([makeKey("a", { revokedAt: NOW.toISOString() })]);
    await s.controller.confirmRevoke();
    expect(s.state().revoke!.error).toBe(t("machineKeys.error.gone"));
    expect(s.state().keys.items[0]!.status).toBe("revoked");
  });
});

describe("activity", () => {
  const audit = Array.from({ length: 45 }, (_, i) => makeEntry(i + 1, "a", i === 3 ? { status: 403, event: "request.refused", action: null } : {}));

  it("reads a page of one key's calls, more on request, and closes again", async () => {
    const s = setup(createFakeServer({ keys: [makeKey("a"), makeKey("b")], audit }));
    await s.controller.load();
    await s.controller.showActivity("a");
    expect(s.state().activity).toMatchObject({ keyId: "a", status: "ready", next: "20" });
    expect(s.state().activity!.entries).toHaveLength(20);
    await s.controller.moreActivity();
    expect(s.state().activity!.entries).toHaveLength(40);
    await s.controller.moreActivity();
    expect(s.state().activity).toMatchObject({ next: null });
    expect(s.state().activity!.entries).toHaveLength(45);
    await s.controller.moreActivity();
    expect(s.server.calls.filter((c) => c.path.endsWith("/audit"))).toHaveLength(3);
    await s.controller.showActivity("a");
    expect(s.state().activity).toBeNull();
  });

  it("shows the latest of the key that was asked for last", async () => {
    const s = setup(createFakeServer({ keys: [makeKey("a"), makeKey("b")], audit: [...audit, makeEntry(99, "b")] }));
    await s.controller.load();
    const release = s.server.hold("GET /api/admin/machine-keys/audit");
    const slow = s.controller.showActivity("a");
    release();
    await slow;
    await s.controller.showActivity("b");
    expect(s.state().activity).toMatchObject({ keyId: "b", status: "ready" });
    expect(s.state().activity!.entries.every((e) => e.key.id === "b")).toBe(true);
  });

  it("says why it couldn't be read", async () => {
    const s = setup(createFakeServer({ keys: [makeKey("a")] }));
    await s.controller.load();
    s.server.failOnce("GET /api/admin/machine-keys/audit", { status: 429, body: { error: "too_many_requests" } });
    await s.controller.showActivity("a");
    expect(s.state().activity).toMatchObject({ status: "error", error: t("machineKeys.error.tooMany") });
  });
});

describe("the form's request body is what the server accepts", () => {
  it.each<[string, Partial<IssueForm>]>([
    ["an instance key", { scope: "instance", actions: ["accounts:read", "accounts:write", "teams:write", "policy:write", "usage:read"] }],
    ["a team key", { scope: "team", teamId: "team_a", actions: ["members:read", "members:write", "policy:read", "audit:read"] }],
    ["a team key that matches waiting requests", { scope: "team", teamId: "team_a", actions: ["members:read", "members:match"] }],
    ["an account key", { scope: "account", accountId: "grace", actions: ["policy:read", "usage:read", "audit:read"] }],
    ["a key that never expires", { scope: "instance", actions: ["usage:read"], expiresInDays: null }],
    ["a key of a year", { scope: "instance", actions: ["usage:read"], expiresInDays: 365 }],
  ])("%s", async (_name, patch) => {
    const s = setup();
    await s.controller.load();
    s.controller.openForm();
    s.controller.setName("Integration");
    s.controller.setScope(patch.scope!);
    if (patch.teamId) s.controller.setTeamId(patch.teamId);
    if (patch.accountId) s.controller.setAccountId(patch.accountId);
    for (const action of patch.actions!) s.controller.toggleAction(action, true);
    if (patch.expiresInDays !== undefined) s.controller.setExpiry(patch.expiresInDays);
    await s.controller.submitIssue();
    expect(s.state().issued).not.toBeNull();
    expect(s.server.keys()[0]).toMatchObject({ actions: expect.arrayContaining(patch.actions!), scope: { kind: patch.scope } });
  });
});

describe("timing", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("keeps a secret on screen for as long as it is open: nothing expires or refreshes it behind the person's back", async () => {
    const s = setup();
    fill(s);
    await s.controller.submitIssue();
    const calls = s.server.calls.length;
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(s.state().issued!.secret).toBe(secretFor(1));
    expect(s.server.calls).toHaveLength(calls);
  });
});
