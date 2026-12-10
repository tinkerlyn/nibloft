import { ConnectionError, canRetry } from "../../connection/errors";
import { PreferenceRetryNeeded } from "./sync";

/** Backoff is scoped to one account and only resets on success or an external wake. */
export class PreferenceRetry {
  private delayMs = 30_000;

  reset() {
    this.delayMs = 30_000;
  }

  failure(error: unknown): number | undefined {
    const connection = error instanceof ConnectionError ? error : undefined;
    if (!(error instanceof PreferenceRetryNeeded) && !(connection && (canRetry(connection) || connection.code === "tls"))) return;
    const delay = Math.max(this.delayMs, connection?.details.retryAfterMs ?? 0);
    this.delayMs = Math.min(15 * 60_000, this.delayMs * 2);
    return delay;
  }
}
