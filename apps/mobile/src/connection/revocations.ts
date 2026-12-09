import { formRequest, type ClockReading, type CredentialVault, type OwedRevocation } from "./credentials";
import { ConnectionError, isUnreachable } from "./errors";
import type { WithLock } from "./gate";
import { retryAfter, successful, type WireTransport } from "./http";
import { pinnedUrl, requestAddress } from "./urls";

const queueKey = "pending-revocations";
const retention = 24 * 60 * 60_000;

export class SessionRevocations {
  private drain?: Promise<void>;

  constructor(
    private readonly vault: CredentialVault,
    private readonly transport: WireTransport,
    private readonly clock: () => ClockReading,
    private readonly lock: WithLock,
    private readonly allowLoopbackHttp: boolean,
    private readonly confirmIssuer: (entry: OwedRevocation) => Promise<void>,
    private readonly assertScope: (issuer: string, url: URL) => void,
  ) {}

  entry(source: Pick<OwedRevocation, "issuer" | "instanceId">, refreshToken: string, endpoint?: string): OwedRevocation {
    const { issuer, instanceId } = source;
    const url = requestAddress(issuer, endpoint ?? "/api/oauth/revoke", this.allowLoopbackHttp).href;
    return { issuer, instanceId, url, token: refreshToken, expiresAt: this.clock().wallMs + retention };
  }

  private async attempt(entry: OwedRevocation, revalidate: boolean): Promise<number | undefined> {
    try {
      if (revalidate) await this.confirmIssuer(entry);
      const target = pinnedUrl(entry.issuer, entry.url, this.allowLoopbackHttp);
      this.assertScope(entry.issuer, target);
      const response = await formRequest(this.transport, target.href, { token: entry.token });
      if (successful(response.status)) return undefined;
      return retryAfter(response.headers) ?? 30_000;
    } catch (error) {
      return error instanceof ConnectionError && isUnreachable(error) ? 0 : 30_000;
    }
  }

  async retire(entry: OwedRevocation) {
    const wait = await this.attempt(entry, false);
    if (wait !== undefined) await this.remember({ ...entry, retryAt: this.clock().wallMs + wait });
  }

  remember(entry: OwedRevocation): Promise<boolean> {
    return this.lock(queueKey, async () => {
      const entries = (await this.vault.loadRevocations()).filter((existing) => this.live(existing));
      if (!entries.some((existing) => this.same(existing, entry))) await this.vault.saveRevocations([...entries.slice(-31), entry]);
      return true;
    }).catch(() => false);
  }

  retry(): Promise<void> {
    this.drain ??= this.lock(queueKey, async () => {
      const entries = await this.vault.loadRevocations();
      const remaining: OwedRevocation[] = [];
      let changed = false;
      for (const entry of entries) {
        if (!this.live(entry)) {
          changed = true;
          continue;
        }
        if ((entry.retryAt ?? 0) > this.clock().wallMs) {
          remaining.push(entry);
          continue;
        }
        changed = true;
        const wait = await this.attempt(entry, true);
        if (wait !== undefined) remaining.push({ ...entry, retryAt: this.clock().wallMs + wait });
      }
      if (changed) await this.vault.saveRevocations(remaining);
    }).finally(() => {
      this.drain = undefined;
    });
    return this.drain;
  }

  private same(a: OwedRevocation, b: OwedRevocation) {
    return a.issuer === b.issuer && a.instanceId === b.instanceId && a.token === b.token;
  }

  private live(entry: OwedRevocation) {
    const remaining = entry.expiresAt - this.clock().wallMs;
    return remaining > 0 && remaining <= retention + 60_000;
  }
}
