import { createHash, randomBytes } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { accountMailboxes, teamInvitations, teamMembers, teams } from "../../../server/src/db/schema.ts";
import { patchPolicy } from "../../../server/src/policy.ts";
import { approveRequest, memberCapacity } from "../../../server/src/team-places.ts";
import { makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { approveDevice, REDIRECT } from "../../../server/test/mobile-session-helpers.ts";
import { ConnectionClient } from "../../src/connection/client";
import { LOCALES, tIn } from "../../src/reuse/i18n";
import { teamClient } from "../../src/teams/client";

const signal = new AbortController().signal;
const research = { kind: "team", id: "research" };
let app;
afterEach(async () => {
  await app?.close();
  app?.db.$client.close();
  app = undefined;
});

/** A person with a confirmed mailbox and one open offer, signed in on an iPad. */
async function invited() {
  const issuer = "https://teams.example.test";
  app = await makeApp(undefined, { APP_URL: issuer });
  const browser = await setupAdmin(app);
  const { user } = (await browser.get("/api/auth/me")).json();
  app.db.insert(teams).values({ id: research.id, name: "Research" }).run();
  app.db.insert(teamInvitations).values({ id: "offer", teamId: research.id, role: "member", email: user.email }).run();
  app.db.insert(accountMailboxes).values({ userId: user.id, email: user.email }).run();
  let catalog = { profiles: [], accounts: [] };
  const credentials = new Map();
  const posts = [];
  const client = new ConnectionClient({
    vault: {
      loadCatalog: async () => structuredClone(catalog),
      saveCatalog: async (value) => {
        catalog = structuredClone(value);
      },
      loadRevocations: async () => [],
      saveRevocations: async () => {},
      read: async (key) => structuredClone(credentials.get(key) ?? null),
      write: async (key, value) => {
        credentials.set(key, structuredClone(value));
      },
      remove: async (key) => {
        credentials.delete(key);
      },
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (text) => createHash("sha256").update(text).digest("base64url"),
    },
    clock: () => ({ bootId: "test", elapsedMs: performance.now(), wallMs: Date.now() }),
    transport: async ({ url, method, headers, body }) => {
      const { pathname, search } = new URL(url);
      const response = await app.inject({ method, url: pathname + search, headers, payload: body });
      if (pathname.endsWith("/team-invitations/accept")) posts.push([response.statusCode, headers["if-match"]]);
      return { status: response.statusCode, headers: response.headers, body: response.body };
    },
  });
  const profile = await client.connectServer(issuer);
  const approval = await client.beginAuthorization(profile, { redirectUri: REDIRECT });
  const params = new URL(approval.authorizeUrl).searchParams;
  const device = await approveDevice(browser, { codeChallenge: params.get("code_challenge"), state: params.get("state") }, issuer);
  const identity = await client.completeAuthorization(approval.handle, device.href);
  const api = teamClient((await client.pinAccount(identity)).request);
  const members = () => app.db.select().from(teamMembers).all();
  return { api, posts, members };
}

it.each([
  ["a full team", { limits: { activeMembers: 0 } }, { limits: { activeMembers: null } }, "policy.teamMemberLimit"],
  // Needs a server with member approvals.
  ["a team that approves its members", { features: { memberApproval: true } }, { features: { memberApproval: false } }, "policy.teamMemberApproval"],
])("keeps the offer from %s open with the server's reason, and joins when the person accepts it again", async (_name, closed, open, key) => {
  const { api, posts, members } = await invited();
  patchPolicy(app.db, research, 0, closed);
  const [offer] = (await api.inbox(signal)).invitations;
  const refused = await api.accept(offer, signal, () => {}).catch((error) => error);
  expect(refused).toMatchObject({ code: "api_error", details: { status: 409, serverCode: "team_member_limit" } });
  expect(LOCALES.map((locale) => tIn(locale, key))).toContain(refused.details.memberLimitMessage);
  expect(members()).toEqual([]);
  // The same offer, so what the person agreed to hasn't changed.
  expect((await api.inbox(signal)).invitations).toEqual([offer]);

  patchPolicy(app.db, research, 1, open);
  // Room alone makes nobody a member.
  expect((await api.inbox(signal)).invitations).toEqual([offer]);
  expect(members()).toEqual([]);
  await api.accept(offer, signal, () => {});
  expect(posts).toEqual([
    [409, offer.etag],
    [201, offer.etag],
  ]);
  expect(members()).toMatchObject([{ teamId: research.id, role: "member", waitingId: null }]);
  expect((await api.inbox(signal)).invitations).toEqual([]);
});

it("makes nobody a member by the team's approval alone, and joins once the approved person accepts again", async () => {
  const { api, posts, members } = await invited();
  patchPolicy(app.db, research, 0, { features: { memberApproval: true } });
  const [offer] = (await api.inbox(signal)).invitations;
  await expect(api.accept(offer, signal, () => {})).rejects.toMatchObject({ details: { status: 409, serverCode: "team_member_limit" } });

  const [entry] = memberCapacity(app.db, research.id, new Date()).waiting;
  const input = { waitingId: entry.id, invitationId: entry.invitationId, role: entry.role, validMinutes: 60 };
  approveRequest(app.db, research.id, { input, writerId: "approver", reference: "approval" }, new Date());
  expect(members()).toEqual([]);
  expect((await api.inbox(signal)).invitations).toEqual([offer]);
  expect(posts).toEqual([[409, offer.etag]]);

  await api.accept(offer, signal, () => {});
  expect(posts.at(-1)).toEqual([201, offer.etag]);
  expect(members()).toMatchObject([{ teamId: research.id, role: "member", waitingId: null }]);
});
