import type { PublicUser } from "@nibloft/shared";
import { retryDeadline } from "../lib/client-policy";
import { isOfflineDataPaused } from "../lib/offline";
import { hasPendingSignOut } from "../lib/session-actions";
import { sessionChanging, sessionStamp, stableSession } from "../lib/session-change";
import { invitationText as text } from "./messages";

type Recipient = Pick<PublicUser, "id" | "email">;

export interface TeamInvitation {
  id: string;
  teamId: string;
  teamName: string;
  role: "admin" | "member";
  expiresAt: string;
  etag: string;
}

export interface InvitationInbox {
  mailboxVerified: boolean;
  invitations: TeamInvitation[];
}

type Problem = "offline" | "timeout" | "failed" | "unsupported" | "session" | "changed" | "unavailable" | "unknown" | "rateLimit" | "waiting";

export class InvitationError extends Error {
  constructor(
    public problem: Problem,
    public retryAt?: number,
    /** With "waiting": the offer that stays open, and the server's own words in the person's language. */
    public refused?: { offer: TeamInvitation; message?: string },
  ) {
    super(problem);
  }
}

const inboxPath = "/api/auth/team-invitations";
const accountPath = "/api/auth/me?offline-access=1";
const noStore = /(?:^|,)\s*no-store\s*(?:,|$)/i;
const object = (value: unknown) => (value && typeof value === "object" ? (value as Record<string, unknown>) : {});
const isDate = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const isId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 64;
const isTag = (value: unknown): value is string => typeof value === "string" && /^"[!#-~]+"$/.test(value);

function offer(value: unknown): TeamInvitation {
  const { id, teamId, teamName, role, expiresAt, etag } = object(value);
  if (
    !isId(id) ||
    !isId(teamId) ||
    typeof teamName !== "string" ||
    !teamName.trim() ||
    (role !== "admin" && role !== "member") ||
    !isDate(expiresAt) ||
    !isTag(etag)
  )
    throw new InvitationError("failed");
  return { id, teamId, teamName, role, expiresAt, etag };
}

function readInbox(value: unknown): InvitationInbox {
  const { mailboxVerified, invitations } = object(value);
  if (typeof mailboxVerified !== "boolean" || !Array.isArray(invitations) || (!mailboxVerified && invitations.length)) {
    throw new InvitationError("failed");
  }
  return { mailboxVerified, invitations: invitations.map(offer) };
}

function sameOffer(left: TeamInvitation, right: TeamInvitation) {
  return (
    left.id === right.id &&
    left.etag === right.etag &&
    left.teamId === right.teamId &&
    left.teamName === right.teamName &&
    left.role === right.role &&
    left.expiresAt === right.expiresAt
  );
}

/** A sentence to show as it is, or nothing for an answer this version can't show. */
function serverMessage(value: unknown) {
  const message = typeof value === "string" ? value.trim() : "";
  return message.length <= 500 ? message || undefined : undefined;
}

/**
 * What to tell the person about their last acceptance. A team that is full and one that approves new members first
 * answer with the same code, so only the server's message tells them apart. It is shown while a newer inbox, read in
 * the same session, still has exactly the offer it was about.
 */
export function outcomeMessages(outcome: "joined" | InvitationError, inbox: InvitationInbox | undefined): string[] {
  if (outcome === "joined") return [text("joined")];
  const { problem, refused } = outcome;
  if (problem !== "waiting" || !refused || !inbox) return [text(problem)];
  const current = inbox.invitations.find(({ id }) => id === refused.offer.id);
  if (!current) return [text("unavailable")];
  if (!sameOffer(current, refused.offer)) return [text("changed")];
  return [...(refused.message ? [refused.message] : []), text("waiting")];
}

export function invitationClient(account: Recipient) {
  const stamp = sessionStamp();
  const origin = location.origin;
  const isCurrent = () => sessionStamp() === stamp && location.origin === origin && !sessionChanging() && !hasPendingSignOut() && !isOfflineDataPaused();

  async function run<T>(
    abort: AbortSignal,
    work: (request: (path: string, invitation?: TeamInvitation) => Promise<unknown>, verify: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    const timeout = AbortSignal.timeout(10_000);
    const signal = AbortSignal.any([abort, timeout]);
    let submitted = false;
    const assertCurrent = () => {
      if (!isCurrent() || abort.aborted) throw new InvitationError("session");
      if (timeout.aborted) throw new InvitationError("timeout");
      if (!navigator.onLine) throw new InvitationError("offline");
    };

    const request = async (path: string, invitation?: TeamInvitation) => {
      assertCurrent();
      if (invitation) submitted = true;
      const response = await fetch(path, {
        method: invitation ? "POST" : "GET",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        signal,
        ...(invitation
          ? {
              headers: { "content-type": "application/json", "If-Match": invitation.etag },
              body: JSON.stringify({ invitationId: invitation.id, consent: true }),
            }
          : {}),
      });
      assertCurrent();
      if (response.headers.has("x-nibloft-offline")) throw new InvitationError("offline");
      if (response.status === 401 || response.status === 403) throw new InvitationError("session");
      if (response.status === 429) {
        const data = object(await response.json().catch(() => undefined));
        const retryAt = retryDeadline(response.headers.get("retry-after"), data.retryAfterSeconds);
        throw new InvitationError("rateLimit", retryAt ?? Date.now() + 60_000);
      }
      if (path === inboxPath && ([404, 405, 501].includes(response.status) || (response.ok && response.headers.get("content-type")?.includes("text/html"))))
        throw new InvitationError("unsupported");
      if (invitation && response.status === 404) throw new InvitationError("unavailable");
      if (invitation && [400, 412, 428].includes(response.status)) throw new InvitationError("changed");
      if (invitation && response.status === 409) {
        const { error, message } = object(await response.json().catch(() => undefined));
        // A definite answer: nobody joined and the offer stays open. The outcome of any other conflict isn't known here.
        if (error === "team_member_limit") throw new InvitationError("waiting", undefined, { offer: invitation, message: serverMessage(message) });
      }
      if (response.status !== (invitation ? 201 : 200) || (path !== accountPath && !noStore.test(response.headers.get("cache-control") ?? "")))
        throw new InvitationError("failed");
      return response.json();
    };

    const verify = async () => {
      const { id, email, role } = object(object(await request(accountPath)).user);
      if (id !== account.id || email !== account.email || (role !== "admin" && role !== "member")) throw new InvitationError("session");
    };
    try {
      let result!: T;
      await stableSession(async () => {
        await verify();
        result = await work(request, verify);
        assertCurrent();
      }, signal);
      return result;
    } catch (error) {
      if (!isCurrent() || abort.aborted) throw new InvitationError("session");
      if (submitted && (!(error instanceof InvitationError) || ["failed", "timeout", "offline"].includes(error.problem))) {
        throw new InvitationError("unknown");
      }
      if (error instanceof InvitationError) throw error;
      throw new InvitationError(timeout.aborted ? "timeout" : navigator.onLine ? "failed" : "offline");
    }
  }

  return {
    isCurrent,
    read: (signal: AbortSignal) =>
      run(signal, async (request, verify) => {
        const inbox = readInbox(await request(inboxPath));
        await verify();
        return inbox;
      }),
    accept: (reviewed: TeamInvitation, signal: AbortSignal) =>
      run(signal, async (request, verify) => {
        // Reconfirm the displayed name and terms as well as the version before sending consent.
        const current = readInbox(await request(inboxPath)).invitations.find(({ id }) => id === reviewed.id);
        if (!current) throw new InvitationError("unavailable");
        if (!sameOffer(current, reviewed)) throw new InvitationError("changed");
        await verify();
        const { teamId, role, episodeId, joinedAt } = object(object(await request(`${inboxPath}/accept`, reviewed)).membership);
        if (teamId !== reviewed.teamId || role !== reviewed.role || !isId(episodeId) || !isDate(joinedAt)) throw new InvitationError("unknown");
      }),
  };
}
