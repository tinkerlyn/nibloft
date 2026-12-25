import { randomBytes, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createSession, SESSION_COOKIE } from "../../../server/src/auth/sessions.ts";
import { teamMembers, teams, users, workspaceMembers, workspaceOwnership, workspaces } from "../../../server/src/db/schema.ts";
import { instanceId } from "../../../server/src/machine/instance.ts";
import { surfaceIncarnation } from "../../../server/src/surface-store.ts";
import { Client, makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { bearer, signInDevice } from "../../../server/test/mobile-session-helpers.ts";
import { ConnectionError } from "../../src/connection/errors";
import { appendDocumentEdit } from "../../src/document/edit/journal";
import { ReplicaManager } from "../../src/storage/manager";
import { replaceCatalog } from "../../src/sync/catalog";
import { recoveryClient } from "../../src/teams/recovery/client";
import { actOnDocument, bindDocumentEdit, listLockedDocuments, prepareDocumentRecovery } from "../../src/teams/recovery/document";
import { author } from "../document/edit/access-fixture";
import { page, space } from "../downloads/fixtures";
import { nodeFiles, nodeSql } from "../storage/node-driver";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes) => bytes.set(randomBytes(bytes.length)) }));

it("releases a removed member's own text only after the server's owner approved that very batch, and never again on that approval", async () => {
  const app = await makeApp();
  const root = makeTestTempDir("nibloft-document-recovery-");
  let replica;
  try {
    const owner = await setupAdmin(app);
    const ownerId = await owner.id();
    const [userId, teamId, workspaceId] = ["test-document-member", "test-team", "test-team-documents"];
    app.db.insert(users).values({ id: userId, name: "Member", email: "member@example.test", passwordHash: "unused", role: "member" }).run();
    app.db.insert(teams).values({ id: teamId, name: "Team" }).run();
    const members = [
      { teamId, userId, role: "member" },
      { teamId, userId: ownerId, role: "owner" },
    ];
    app.db.insert(teamMembers).values(members).run();
    app.db.insert(workspaces).values({ id: workspaceId, name: "Team", kind: "shared" }).run();
    app.db.insert(workspaceOwnership).values({ workspaceId, teamId }).run();
    const roles = [
      { workspaceId, userId, role: "editor" },
      { workspaceId, userId: ownerId, role: "owner" },
    ];
    app.db.insert(workspaceMembers).values(roles).run();
    const created = await owner.post("/api/pages", { workspaceId, title: "Test page" });
    expect(created.statusCode, created.body).toBe(200);
    const pageId = created.json().page.id;

    const browser = new Client(app);
    browser.cookie = `${SESSION_COOKIE}=${createSession(app.db, userId).token}`;
    const anon = new Client(app);
    const { access_token } = await signInDevice(anon, browser);
    const headers = bearer(access_token);
    const identity = { issuer: "http://localhost:3000", instanceId: instanceId(app.db), userId };
    const bodies = [];
    const api = recoveryClient(
      async (path, options) => {
        options.beforeSend?.checkAtDispatch?.();
        const response = await anon.request(options.method ?? "GET", path, options.body, headers);
        bodies.push(JSON.stringify(options.body ?? {}));
        if (response.statusCode >= 400) throw new ConnectionError("api_error", { status: response.statusCode, serverCode: response.json().error });
        return { status: response.statusCode, notModified: false, data: response.json() };
      },
      identity,
      new AbortController().signal,
      () => {},
    );

    // The iPad's replica of that account, with the catalog of its device session. Replicas are of HTTPS servers only.
    const manager = new ReplicaManager(nodeSql, nodeFiles(root));
    replica = await manager.open({ canonicalOrigin: "https://recovery.example", instanceId: identity.instanceId, accountId: userId });
    const session = await api.session();
    const generation = surfaceIncarnation(app.db);
    let seq = 0;
    const publish = (frames) => {
      const sidebar = { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null, trash: { pages: [], more: false } };
      const list = [sidebar, ...frames];
      const watermark = { incarnation: generation, seq: String(++seq), frameCount: list.length, proof: "x".repeat(43) };
      return replaceCatalog(replica, session, watermark, list, Date.now());
    };
    await publish([
      { ...space(workspaceId), role: "editor" },
      { ...page(pageId, workspaceId), role: "editor" },
    ]);

    // Typed while the account is in the team: "Hello", then a paste nothing proves.
    const scope = await prepareDocumentRecovery(api, pageId, workspaceId, { session, generation });
    const own = new Map();
    for (const [typed, spans] of [
      ["Hello", [{ from: 0, to: 5 }]],
      ["Pasted from a colleague", []],
    ]) {
      const operationId = randomUUID();
      own.set(operationId, spans);
      await replica.write(function* (tx) {
        yield* appendDocumentEdit(tx, { pageId, session, generation, update: author().append(typed), typed, operationId });
        yield* bindDocumentEdit(tx, replica, { scope, session, pageId, current: () => true }, operationId);
      });
    }
    const authorship = function* () {
      yield* [];
      return own;
    };
    const drafts = () => replica.readSnapshot((tx) => listLockedDocuments(tx, replica, identity, authorship));
    const released = [];
    const act = (draft, action) =>
      actOnDocument(replica, api, identity, authorship, draft, action, {
        assertOnline: () => {},
        newRef: randomUUID,
        release: async (recovered) => void released.push(recovered),
      });
    const unknown = { details: { status: 404 } };

    // The iPad has the page locked, and the server still has the account in the team: there is nothing to approve.
    await publish([]);
    const [locked] = await drafts();
    expect(locked).toEqual({ pageId, scopeId: scope.scopeId });
    await expect(act(locked, "request")).rejects.toMatchObject(unknown);
    const machine = await owner.post("/api/admin/machine-keys", { name: "Team test", scope: { kind: "team", id: teamId }, actions: ["members:write"] });
    expect(machine.statusCode, machine.body).toBe(200);
    const removed = await anon.request("DELETE", `/api/machine/v1/teams/${teamId}/members/${userId}`, undefined, bearer(machine.json().secret));
    expect(removed.statusCode, removed.body).toBe(204);

    const decide = async (decision) => {
      const review = await owner.post("/api/auth/draft-recovery/review", { teamId });
      const { requestId } = review.json().requests.at(-1);
      const decided = await owner.post("/api/auth/draft-recovery/decide", { teamId, requestId, decision });
      expect(decided.statusCode, decided.body).toBe(200);
    };
    expect(await act((await drafts())[0], "request")).toBe("requested");
    const [asked] = await drafts();
    expect(await act(asked, "release")).toBe("pending");
    expect(released).toEqual([]);
    await decide("approved");
    expect(await act(asked, "release")).toBe("released");
    expect(released).toEqual([{ text: "Hello", partial: true }]);

    // The server still answers "approved" for that batch. The iPad has used it, and asks about a new one.
    expect(await api.check({ ...scope, draftRef: asked.ref })).toBe("approved");
    await expect(act(asked, "release")).rejects.toMatchObject({ code: "cancelled" });
    expect(await act((await drafts())[0], "request")).toBe("requested");
    const [again] = await drafts();
    expect(again.ref).not.toBe(asked.ref);
    expect(await act(again, "release")).toBe("pending");
    expect(released).toHaveLength(1);
    // Neither the page nor any of its text is in what the server was told about the recovery.
    expect(bodies.join("\n")).not.toMatch(/Hello|Pasted/);
  } finally {
    await replica?.close();
    removeTestTempDir(root);
    await app.close();
    app.db.$client.close();
  }
});
