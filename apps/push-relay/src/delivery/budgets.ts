import { PUSH_RATE_LIMITS, type RateWindow } from "@nibloft/mobile-push-contract";
import { keyedScope } from "./crypto.js";
import type { BudgetSpace, Queued, RelayStore } from "./store.js";

type Alert = Pick<Queued, "instanceHandle" | "installationId" | "tokenScope" | "kind">;
const HOUR = 3600;

export class DeliveryBudgets {
  constructor(
    private readonly store: RelayStore,
    private readonly key: Uint8Array,
    private readonly alertRows: number,
    private readonly challengeRows: number,
    private readonly instanceLimits: (instance: string) => readonly RateWindow[],
  ) {}

  alert(space: "admitAlert" | "sendAlert", alert: Alert, now: number): number | null {
    const instanceLimits = this.instanceLimits(alert.instanceHandle);
    if (
      instanceLimits.some(({ count, seconds }) => !Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > HOUR)
    ) {
      throw new RangeError("Invalid instance budget");
    }
    const token = alert.tokenScope;
    const scopes = [
      { key: keyedScope(this.key, ["installation", alert.installationId, alert.kind!]), windows: PUSH_RATE_LIMITS.installationKind },
      { key: token, windows: PUSH_RATE_LIMITS.token },
      { key: keyedScope(this.key, ["token-instance", token, alert.instanceHandle]), windows: PUSH_RATE_LIMITS.tokenInstance },
      { key: keyedScope(this.key, ["instance", alert.instanceHandle]), windows: instanceLimits },
    ];
    return this.admit(space, scopes, this.alertRows, HOUR, now);
  }

  challenge(token: string, now: number): number | null {
    return this.admit("admitChallenge", [{ key: token, windows: PUSH_RATE_LIMITS.challengePerTarget }], this.challengeRows, HOUR, now);
  }

  feedback(instance: string, now: number): number | null {
    const key = keyedScope(this.key, ["feedback", instance]);
    const windows = PUSH_RATE_LIMITS.feedbackPerInstance;
    return this.admit("feedback", [{ key, windows }], this.alertRows, windows[0].seconds, now);
  }

  private admit(space: BudgetSpace, scopes: { key: string; windows: readonly RateWindow[] }[], cap: number, retention: number, now: number): number | null {
    const wait = Math.max(
      this.store.budgetCapacity(space, scopes.length, cap, now) ?? 0,
      ...scopes.map(({ key, windows }) => this.store.usageWait(space, key, windows, now) ?? 0),
    );
    if (wait) return wait;
    this.store.count(
      space,
      scopes.map(({ key }) => ({ key, seconds: retention })),
      now,
    );
    return null;
  }
}
