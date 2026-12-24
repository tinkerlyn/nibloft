import { expect, it, vi } from "vitest";
import { apiError, ConnectionError } from "../../src/connection/errors";
import { LOCALES } from "../../src/reuse/i18n";
import { parseTeams, teamClient, teamRouteUnavailable, type TeamInvitation } from "../../src/teams/client";
import { teamWorkspaceFilter } from "../../src/teams/context";
import { teamText } from "../../src/teams/messages";

const teams = [
  { id: "one", role: "owner", name: "One", workspaceIds: ["known"] },
  { id: "two", role: "member", name: "Two", workspaceIds: [] },
];

it("filters authorized workspace IDs for the selected context and leaves legacy grants under Personal", () => {
  const parsed = parseTeams({ teams });
  const catalogIds = ["known", "legacy"];
  expect(catalogIds.filter(teamWorkspaceFilter("team:one", parsed))).toEqual(["known"]);
  expect(catalogIds.filter(teamWorkspaceFilter("team:two", parsed))).toEqual([]);
  expect(catalogIds.filter(teamWorkspaceFilter("personal", parsed))).toEqual(["legacy"]);
  expect(catalogIds.filter(teamWorkspaceFilter("all", parsed))).toEqual(catalogIds);
  expect(() => parseTeams({ teams: [teams[0], { ...teams[1], workspaceIds: ["known"] }] })).toThrow(ConnectionError);
});

it("treats registered-device route refusals as unavailable and keeps transient errors distinct", () => {
  const refusal = (status: number, serverCode: string) => new ConnectionError("api_error", { status, serverCode });
  expect(teamRouteUnavailable(refusal(403, "mobile_route_not_allowed"))).toBe(true);
  expect(teamRouteUnavailable(refusal(403, "guest_forbidden"))).toBe(true);
  expect(teamRouteUnavailable(refusal(404, "not_found"))).toBe(true);
  expect(teamRouteUnavailable(refusal(401, "session_revoked"))).toBe(false);
  expect(teamRouteUnavailable(refusal(503, "busy"))).toBe(false);
});

it("checks expiration and online consent at dispatch even with an already reviewed offer", async () => {
  const signal = new AbortController().signal;
  const offer: TeamInvitation = { id: "invitation", teamId: "team", teamName: "Team", role: "admin", expiresAt: 2_000, etag: '"offer-1"' };
  const now = vi.spyOn(Date, "now").mockReturnValueOnce(1_000).mockReturnValueOnce(2_000);
  try {
    const sent = vi.fn();
    const check = vi.fn();
    const request = vi.fn(async (_path, options) => {
      options.beforeSend.checkAtDispatch();
      sent();
      throw new Error("Unexpected request");
    });
    await expect(teamClient(request).accept(offer, signal, check)).rejects.toMatchObject({ details: { delivery: "unsent", serverCode: "not_found" } });
    expect(check).toHaveBeenCalledTimes(2);
    expect(sent).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith(
      "/api/mobile/v1/account/team-invitations/accept",
      expect.objectContaining({ ifMatch: offer.etag, body: { invitationId: offer.id, consent: true }, singleAttempt: true, signal }),
    );
  } finally {
    now.mockRestore();
  }
});

it("localizes each team control and the reviewed offer in all supported languages", () => {
  const keys = ["invitations", "join", "context", "destination", "verify", "unknown", "offer"] as const;
  expect(LOCALES).toHaveLength(5);
  for (const locale of LOCALES) {
    const text = teamText(locale);
    for (const key of keys) expect(text(key)).toBeTruthy();
    expect(text("offer", { role: "REVIEWED", date: "EXPIRY" })).toMatch(/REVIEWED.*EXPIRY/);
    expect(text("teamAttempt", { name: "Research" })).toContain("Research");
  }
  for (const key of keys) expect(new Set(LOCALES.map((locale) => teamText(locale)(key))).size).toBe(5);
});

it("keeps the server's words for a team that can't take the person in, bounded and free of control characters", () => {
  const message = "Approval\u202e needed\u0007 first. " + "x".repeat(600);
  const { memberLimitMessage } = apiError(409, { error: "team_member_limit", message }).details;
  expect(memberLimitMessage).toMatch(/^Approval needed first\. x+$/);
  expect(memberLimitMessage!.length).toBeLessThanOrEqual(500);
  for (const refused of [
    apiError(409, { error: "team_member_limit", message: { text: "Full" } }),
    apiError(409, { error: "team_member_limit", message: " " }),
    apiError(409, { error: "conflict", message: "Private detail" }),
    apiError(500, { error: "team_member_limit", message: "Private detail" }),
  ]) {
    expect(refused.details.memberLimitMessage).toBeUndefined();
  }
});
