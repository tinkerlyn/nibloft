import { ConnectionError } from "../connection/errors";
import type { AccountRequest } from "../security/request";
import type { AdminStepUp } from "./sections";
import { isAdminRefusal, type AdminSession } from "./session";

export type AdminWrite<T> = (request: AccountRequest, signal: AbortSignal, beforeSend: () => void) => Promise<T>;

type Result<T> = { kind: "saved"; value: T } | { kind: "failed"; error: unknown } | { kind: "unknown"; error: unknown };

function couldHaveChanged(error: unknown) {
  if (!(error instanceof ConnectionError)) return true;
  const { status, delivery } = error.details;
  if (delivery === "unsent") return false;
  if (status !== undefined) return status >= 500 || (status >= 200 && status < 300);
  return delivery === "unknown" || ["offline", "timeout", "tls", "cancelled", "malformed"].includes(error.code);
}

export async function writeAdmin<T>(
  session: AdminSession,
  stepUp: AdminStepUp,
  write: AdminWrite<T>,
  dispatched: (possible: boolean) => void = () => {},
): Promise<Result<T>> {
  let uncertain = false;
  try {
    session.assertOnline();
    const value = await stepUp(
      "administration-users",
      async (request, signal) => {
        let sent = false;
        try {
          return await write(request, signal, () => {
            session.assertOnline();
            sent = true;
            dispatched(true);
          });
        } catch (error) {
          uncertain = sent && couldHaveChanged(error);
          if (!uncertain) dispatched(false);
          throw error;
        }
      },
      session.signal,
    );
    return { kind: "saved", value };
  } catch (error) {
    if (isAdminRefusal(error)) session.accessDenied();
    return { kind: uncertain ? "unknown" : "failed", error };
  }
}
