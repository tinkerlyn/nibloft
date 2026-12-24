import { mobileApiPrefix, type RequestOptions, type RequestResult } from "../../connection/client";
import { ConnectionError, record } from "../../connection/errors";
import { validUserId, type AccountIdentity } from "../../connection/types";

export type RecoveryScope = Readonly<{ instanceId: string; workspaceId: string; teamId: string; scopeId: string }>;
export type DraftBinding = RecoveryScope & Readonly<{ draftRef: string }>;
export type Decision = "pending" | "denied" | "approved";
type Request = <T>(path: string, options?: RequestOptions) => Promise<RequestResult<T>>;
export const recoveryUnavailable = () => new ConnectionError("cancelled");
const uuid4 = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

export function recoveryClient(request: Request, identity: AccountIdentity, signal: AbortSignal, current: () => void) {
  async function send(path: string, options?: Pick<RequestOptions, "method" | "body" | "maxResponseBytes">) {
    const assert = () => {
      if (signal.aborted) throw recoveryUnavailable();
      current();
    };
    assert();
    const response = await request(mobileApiPrefix + path, {
      signal,
      maxResponseBytes: 64 * 1024,
      singleAttempt: true,
      retryRead: false,
      beforeSend: Object.assign(assert, { checkAtDispatch: assert }),
      ...options,
    });
    assert();
    if (response.notModified) throw recoveryUnavailable();
    return response;
  }

  async function post(action: string, body: object, accepted = [200]) {
    const result = await send("/account/draft-recovery/" + action, { method: "POST", body });
    if (!accepted.includes(result.status)) throw recoveryUnavailable();
    return record(result.data);
  }

  function tuple({ instanceId, workspaceId, teamId, scopeId, draftRef }: DraftBinding) {
    if (instanceId !== identity.instanceId || !uuid4(scopeId) || !uuid4(draftRef)) throw recoveryUnavailable();
    return { instanceId, workspaceId, teamId, scopeId, draftRef };
  }

  return {
    send,
    async session() {
      const { data } = await send("/sessions/current");
      const { user, session } = record(data);
      const { id } = record(session);
      if (record(user).id !== identity.userId || !["member", "admin"].includes(String(record(user).role)) || !validUserId(id)) throw recoveryUnavailable();
      return id;
    },
    async scope(workspaceId: string): Promise<RecoveryScope> {
      const { instanceId, teamId, workspaceId: workspace, scopeId } = await post("scope", { workspaceId });
      if (instanceId !== identity.instanceId || workspace !== workspaceId || !validUserId(teamId) || teamId.length > 64 || !uuid4(scopeId))
        throw recoveryUnavailable();
      return Object.freeze({ instanceId, workspaceId, teamId, scopeId });
    },
    async request(binding: DraftBinding) {
      const { requestId } = await post("request", tuple(binding), [200, 201]);
      if (!uuid4(requestId)) throw recoveryUnavailable();
    },
    async check(binding: DraftBinding): Promise<Decision> {
      const { state } = await post("check", tuple(binding));
      if (state !== "pending" && state !== "denied" && state !== "approved") throw recoveryUnavailable();
      return state;
    },
  };
}

export type RecoveryClient = ReturnType<typeof recoveryClient>;
