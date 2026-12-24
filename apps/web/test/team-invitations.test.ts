import { LOCALES, setLocaleResolver, t, tIn } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InvitationError, invitationClient, outcomeMessages, type TeamInvitation } from "../src/team-invitations/client";
import { invitationText } from "../src/team-invitations/messages";

const account = { id: "alice", email: "alice@example.test" };
const inbox = "/api/auth/team-invitations";
const accountPath = "/api/auth/me?offline-access=1";
const consent = inbox + "/accept";
const reviewed: TeamInvitation = {
  id: "offer",
  teamId: "team",
  teamName: "Example Team",
  role: "member",
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  etag: '"team-invitation-b2ZmZXI.0"',
};
const response = (data: unknown, status = 200, headers?: Record<string, string>) =>
  Response.json(data, { status, headers: { "cache-control": "private, no-store", ...headers } });
const verified = () => response({ user: { ...account, role: "member" } });
const offered = (offer = reviewed) => response({ mailboxVerified: true, invitations: [offer] });
const accepted = () =>
  response({ membership: { teamId: reviewed.teamId, role: reviewed.role, episodeId: "episode", joinedAt: new Date().toISOString() } }, 201);
const abort = () => new AbortController().signal;
const storage = new Map<string, string>();
const online = { onLine: true };
const fetcher = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();

beforeEach(() => {
  storage.clear();
  online.onLine = true;
  fetcher.mockReset();
  vi.stubGlobal("navigator", online);
  vi.stubGlobal("location", { origin: "https://nibloft.test" });
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null });
  vi.stubGlobal("fetch", fetcher);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setLocaleResolver(() => "en");
});

it("uses private online reads and sends the offered version only during explicit acceptance", async () => {
  fetcher.mockImplementation(async (path) => (path === accountPath ? verified() : path === inbox ? offered() : accepted()));
  const client = invitationClient(account);
  const loaded = await client.read(abort());
  expect(loaded.invitations).toEqual([reviewed]);
  expect(fetcher.mock.calls.map(([path]) => path)).toEqual([accountPath, inbox, accountPath]);

  await client.accept(loaded.invitations[0]!, abort());
  const posts = fetcher.mock.calls.filter(([path]) => path === consent);
  expect(posts).toHaveLength(1);
  expect(posts[0]![1]).toMatchObject({
    method: "POST",
    headers: { "If-Match": reviewed.etag, "content-type": "application/json" },
    body: JSON.stringify({ invitationId: reviewed.id, consent: true }),
  });
  for (const [, init] of fetcher.mock.calls) {
    expect(init).toMatchObject({ cache: "no-store", credentials: "same-origin", redirect: "error", signal: expect.any(AbortSignal) });
  }
});

it("distinguishes an unproven mailbox and old servers and rejects cached, malformed or unsupported roles", async () => {
  const client = invitationClient(account);
  const load = (answer: Response) => {
    fetcher.mockImplementation(async (path) => (path === accountPath ? verified() : answer));
    return client.read(abort());
  };
  await expect(load(response({ mailboxVerified: false, invitations: [] }))).resolves.toEqual({ mailboxVerified: false, invitations: [] });
  await expect(load(response({}, 404))).rejects.toMatchObject({ problem: "unsupported" });
  await expect(load(new Response("<html></html>", { headers: { "content-type": "text/html" } }))).rejects.toMatchObject({ problem: "unsupported" });
  await expect(load(response({ mailboxVerified: true, invitations: [reviewed] }, 200, { "x-nibloft-offline": "1" }))).rejects.toMatchObject({
    problem: "offline",
  });
  await expect(load(Response.json({ mailboxVerified: true, invitations: [reviewed] }))).rejects.toMatchObject({ problem: "failed" });
  await expect(load(response({ mailboxVerified: true, invitations: [{ ...reviewed, role: "owner" }] }))).rejects.toMatchObject({ problem: "failed" });
});

it("does not show data across account, email or session changes or send requests while offline", async () => {
  const client = invitationClient(account);
  online.onLine = false;
  await expect(client.read(abort())).rejects.toMatchObject({ problem: "offline" });
  expect(fetcher).not.toHaveBeenCalled();
  online.onLine = true;
  fetcher.mockResolvedValueOnce(response({ user: { ...account, email: "other@example.test", role: "member" } }));
  await expect(client.accept(reviewed, abort())).rejects.toMatchObject({ problem: "session" });
  expect(fetcher.mock.calls.map(([path]) => path)).toEqual([accountPath]);

  fetcher
    .mockResolvedValueOnce(verified())
    .mockResolvedValueOnce(offered())
    .mockResolvedValueOnce(response({ user: { ...account, id: "another-account", role: "member" } }));
  await expect(client.read(abort())).rejects.toMatchObject({ problem: "session" });

  fetcher.mockResolvedValueOnce(verified()).mockImplementationOnce(async () => {
    storage.set("nibloft-session-change", "another-session");
    return offered();
  });
  await expect(client.read(abort())).rejects.toMatchObject({ problem: "session" });
  await expect(client.accept(reviewed, abort())).rejects.toMatchObject({ problem: "session" });
  expect(fetcher.mock.calls.some(([path]) => path === consent)).toBe(false);
});

it.each([
  { offer: { ...reviewed, teamName: "Renamed team" }, problem: "changed" },
  { offer: { ...reviewed, expiresAt: "2099-01-01T00:00:00.000Z" }, problem: "changed" },
  { offer: undefined, problem: "unavailable" },
])("requires a fresh review when the selected offer is $problem", async ({ offer, problem }) => {
  fetcher.mockImplementation(async (path) => (path === accountPath ? verified() : response({ mailboxVerified: true, invitations: offer ? [offer] : [] })));
  await expect(invitationClient(account).accept(reviewed, abort())).rejects.toMatchObject({ problem });
  expect(fetcher.mock.calls.some(([path]) => path === consent)).toBe(false);
});

it.each([
  { status: 412, problem: "changed" },
  { status: 404, problem: "unavailable" },
  { status: 429, problem: "rateLimit" },
])("reports an acceptance refusal of $status after a current review", async ({ status, problem }) => {
  fetcher.mockImplementation(async (path) => (path === accountPath ? verified() : path === inbox ? offered() : response({}, status, { "retry-after": "120" })));
  const error = await invitationClient(account)
    .accept(reviewed, abort())
    .catch((error: unknown) => error);
  expect(error).toMatchObject({ problem });
  if (status === 429) expect(error).toHaveProperty("retryAt", expect.any(Number));
  expect(fetcher.mock.calls.filter(([path]) => path === consent)).toHaveLength(1);
});

/** The server refuses to add the person, with `body` as its answer. */
const refuseJoin = (body: unknown) =>
  fetcher.mockImplementation(async (path) => (path === accountPath ? verified() : path === inbox ? offered() : response(body, 409)));
const refusal = async () => {
  const error: unknown = await invitationClient(account)
    .accept(reviewed, abort())
    .catch((error: unknown) => error);
  expect(error).toBeInstanceOf(InvitationError);
  return error as InvitationError;
};
const posts = () => fetcher.mock.calls.filter(([path]) => path === consent);

it.each(["policy.teamMemberLimit", "policy.teamMemberApproval"] as const)("shows the server's %s message while that offer is still open", async (key) => {
  // The server answers in the language of the account.
  const message = tIn("de", key);
  refuseJoin({ error: "team_member_limit", message });
  const outcome = await refusal();
  expect(outcome).toMatchObject({ problem: "waiting", refused: { offer: reviewed, message } });
  expect(posts()).toHaveLength(1);

  const listed = (...invitations: TeamInvitation[]) => outcomeMessages(outcome, { mailboxVerified: true, invitations });
  expect(listed(reviewed)).toEqual([message, invitationText("waiting")]);
  expect(listed({ ...reviewed, etag: '"team-invitation-b2ZmZXI.1"' })).toEqual([invitationText("changed")]);
  expect(listed({ ...reviewed, role: "admin" })).toEqual([invitationText("changed")]);
  expect(listed({ ...reviewed, id: "another" })).toEqual([invitationText("unavailable")]);
  // Until an inbox read in this session confirms the offer, only the app's own text is shown.
  expect(outcomeMessages(outcome, undefined)).toEqual([invitationText("waiting")]);
});

it("accepts again only when the person asks, with the offer of a new inbox", async () => {
  refuseJoin({ error: "team_member_limit", message: t("policy.teamMemberApproval") });
  await refusal();
  const client = invitationClient(account);
  const changed: TeamInvitation = { ...reviewed, role: "admin", etag: '"team-invitation-b2ZmZXI.1"' };
  fetcher.mockImplementation(async (path) =>
    path === accountPath
      ? verified()
      : path === inbox
        ? offered(changed)
        : response({ membership: { teamId: "team", role: "admin", episodeId: "episode", joinedAt: new Date().toISOString() } }, 201),
  );
  const { invitations } = await client.read(abort());
  expect(posts()).toHaveLength(1);
  await expect(client.accept(reviewed, abort())).rejects.toMatchObject({ problem: "changed" });
  online.onLine = false;
  await expect(client.accept(invitations[0]!, abort())).rejects.toMatchObject({ problem: "offline" });
  expect(posts()).toHaveLength(1);

  online.onLine = true;
  await client.accept(invitations[0]!, abort());
  expect(posts()).toHaveLength(2);
  expect(posts()[1]![1]).toMatchObject({ headers: { "If-Match": changed.etag } });
});

it.each([
  ["another conflict", { error: "invitation_locked", message: "Do not show" }],
  ["a conflict without a code", { message: "Do not show" }],
  ["an unreadable conflict", null],
])("still reports %s as an unknown outcome, without its message", async (_name, body) => {
  refuseJoin(body);
  const outcome = await refusal();
  expect(outcome).toMatchObject({ problem: "unknown", refused: undefined });
  expect(outcomeMessages(outcome, { mailboxVerified: true, invitations: [reviewed] })).toEqual([invitationText("unknown")]);
});

it.each([undefined, 7, "  ", "x".repeat(501)])("explains a refusal without a usable message in its own words", async (message) => {
  refuseJoin({ error: "team_member_limit", message });
  const outcome = await refusal();
  expect(outcome.problem).toBe("waiting");
  expect(outcomeMessages(outcome, { mailboxVerified: true, invitations: [reviewed] })).toEqual([invitationText("waiting")]);
});

it("keeps the server's message from a session that began before the answer arrived", async () => {
  fetcher.mockImplementation(async (path) => {
    if (path === accountPath) return verified();
    if (path === inbox) return offered();
    storage.set("nibloft-session-change", "another-session");
    return response({ error: "team_member_limit", message: t("policy.teamMemberApproval") }, 409);
  });
  expect(await refusal()).toMatchObject({ problem: "session", refused: undefined });
});

it("times out without retrying an ambiguous join, then reconciles through a read", async () => {
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  fetcher.mockImplementation(async (path) => {
    if (path === accountPath) return verified();
    if (path === inbox) return offered();
    deadline.abort(new DOMException("Test timeout", "TimeoutError"));
    throw deadline.signal.reason;
  });
  const client = invitationClient(account);
  await expect(client.accept(reviewed, abort())).rejects.toMatchObject({ problem: "unknown" });
  expect(fetcher.mock.calls.filter(([path]) => path === consent)).toHaveLength(1);

  fetcher.mockImplementation(async (path) => (path === accountPath ? verified() : response({ mailboxVerified: true, invitations: [] })));
  await expect(client.read(abort())).resolves.toEqual({ mailboxVerified: true, invitations: [] });
  expect(fetcher.mock.calls.filter(([path]) => path === consent)).toHaveLength(1);
});

it("has localized invitation copy for the five app languages", () => {
  const english = invitationText("waiting");
  const titles = LOCALES.map((locale) => {
    setLocaleResolver(() => locale);
    expect(invitationText("join")).toBeTruthy();
    expect(invitationText("unknown")).toBeTruthy();
    expect(invitationText("verify")).toBeTruthy();
    if (locale !== "en") expect(invitationText("waiting")).not.toBe(english);
    return invitationText("title");
  });
  expect(new Set(titles).size).toBe(5);
});
