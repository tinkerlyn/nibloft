import { mobileApiPrefix, type ConnectionClient } from "../../connection/client";
import { ConnectionError, isTerminal, record } from "../../connection/errors";
import { assertActive, defaultTimeoutMs } from "../../connection/http";
import { accountKey, type AccountIdentity, type DeletedAccountRecoveryReason } from "../../connection/types";
import { followRemoval, type RemovalOutcome } from "./outcome";

export const deletionPath = mobileApiPrefix + "/account";
const currentSessionPath = mobileApiPrefix + "/sessions/current";
type PinnedAccount = Awaited<ReturnType<ConnectionClient["pinAccountDeletion"]>>;
export type DeletionRequest = PinnedAccount["request"];
type Authenticate = (request: DeletionRequest, signal: AbortSignal) => Promise<void>;
export type DeletionResult = RemovalOutcome | "kept" | "pending" | "unconfirmed" | "recovery";

export function matchesEmail(typed: string, email: string) {
  const fold = (value: string) => value.trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  return fold(typed) === fold(email);
}

async function currentAccount(pinned: PinnedAccount, identity: AccountIdentity, signal?: AbortSignal) {
  const result = await pinned.request(currentSessionPath, { signal });
  const user = record(result.notModified ? undefined : record(result.data).user);
  if (user.id !== identity.userId) throw new ConnectionError("identity_mismatch");
  return user;
}

export class AccountDeletion {
  private readonly working = new Set<string>();

  constructor(
    private readonly connection: Pick<ConnectionClient, "pinAccountDeletion" | "finishAccountDeletion" | "getSnapshot" | "subscribe">,
    private readonly purge: (identity: AccountIdentity, reason: DeletedAccountRecoveryReason) => Promise<boolean>,
    private readonly now = Date.now,
    private readonly timeoutMs = defaultTimeoutMs,
  ) {}

  async open(identity: AccountIdentity, signal: AbortSignal) {
    const pinned = await this.connection.pinAccountDeletion(identity);
    const { email } = await currentAccount(pinned, identity, signal);
    if (typeof email !== "string" || !email || email.length > 254 || /[\p{Cc}\p{Cf}]/u.test(email)) throw new ConnectionError("malformed");

    return {
      email,
      submit: (options: {
        typed: string;
        selected: () => AccountIdentity | undefined;
        online: () => boolean;
        authenticate: Authenticate;
        signal: AbortSignal;
      }) =>
        this.exclusive(identity, async () => {
          const { typed, selected, online, authenticate, signal } = options;
          const assertReady = () => {
            assertActive(signal);
            const current = selected();
            if (!current || accountKey(current) !== accountKey(identity)) throw new ConnectionError("identity_mismatch");
            if (!online()) throw new ConnectionError("offline");
          };

          if (!matchesEmail(typed, email)) throw new ConnectionError("invalid_request");
          assertReady();
          await authenticate(pinned.request, signal);
          assertReady();
          // Bound the preparation time as well as the request. The persisted
          // observation deadline is at least two request timeouts after dispatch.
          const dispatchBy = this.now() + this.timeoutMs;
          await pinned.begin(dispatchBy + 2 * this.timeoutMs);
          let dispatched = false;
          let result;
          try {
            result = await pinned.request(deletionPath, {
              method: "DELETE",
              signal,
              timeoutMs: this.timeoutMs,
              beforeSend: () => {
                assertReady();
                if (this.now() > dispatchBy) throw new ConnectionError("timeout", { delivery: "unsent" });
                dispatched = true;
              },
            });
          } catch (error) {
            if (deletedSession(error)) return this.finish(identity, pinned);
            const status = error instanceof ConnectionError ? error.details.status : undefined;
            // An answer in the 4xx range refused the operation. A terminal session
            // result still needs reconciliation because it may describe an earlier send.
            const refused = status !== undefined && status >= 400 && status < 500 && !(error instanceof ConnectionError && error.code === "session_revoked");
            if (!dispatched || refused) {
              if (error instanceof ConnectionError && isTerminal(error)) await pinned.end(error);
              else await pinned.clear();
              throw error;
            }
            const outcome = await this.reconcile(identity, pinned);
            if (outcome === "kept" && error instanceof ConnectionError && error.code === "server_error") throw error;
            return outcome;
          }
          if (result.notModified || record(result.data).ok !== true || record(result.data).purgeLocalData !== true) return this.reconcile(identity, pinned);
          return this.finish(identity, pinned, true);
        }),
    };
  }

  async resume(identity: AccountIdentity): Promise<DeletionResult> {
    if (this.working.has(accountKey(identity))) return "pending";
    return this.exclusive(identity, async () => {
      const pinned = await this.connection.pinAccountDeletion(identity);
      const intent = await pinned.intent();
      if (!intent) throw new ConnectionError("cancelled");
      return intent === "confirmed" ? this.finish(identity, pinned) : this.reconcile(identity, pinned);
    });
  }

  private async reconcile(identity: AccountIdentity, pinned: PinnedAccount): Promise<DeletionResult> {
    const probeAfter = await pinned.probeAfter();
    const started = this.now();
    try {
      await currentAccount(pinned, identity);
    } catch (error) {
      if (deletedSession(error)) return this.finish(identity, pinned);
      if (error instanceof ConnectionError && isTerminal(error)) {
        await pinned.end("unconfirmed");
        return "unconfirmed";
      }
      return "pending";
    }
    if (started < probeAfter) return "pending";
    await pinned.clear();
    return "kept";
  }

  private async finish(identity: AccountIdentity, pinned: PinnedAccount, receivedDeleteReply = false): Promise<DeletionResult> {
    const discardReviewed = await pinned.end("confirmed", receivedDeleteReply);
    const removal = followRemoval(this.connection, identity);
    try {
      if (!(await this.purge(identity, discardReviewed ? "account_deleted" : "account_deleted_recovered"))) return "recovery";
      // The account can have signed in again while recovery ran.
      if (!(await this.connection.finishAccountDeletion(identity))) return "recovery";
      return removal.outcome() ?? "recovery";
    } finally {
      removal.stop();
    }
  }

  private async exclusive<T>(identity: AccountIdentity, work: () => Promise<T>): Promise<T> {
    const key = accountKey(identity);
    if (this.working.has(key)) throw new ConnectionError("locked");
    this.working.add(key);
    try {
      return await work();
    } finally {
      this.working.delete(key);
    }
  }
}

function deletedSession(error: unknown) {
  return error instanceof ConnectionError && error.code === "session_revoked" && error.details.endedBecause === "account_deleted";
}
