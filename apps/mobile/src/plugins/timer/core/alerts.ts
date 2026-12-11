import type { TimerAlert, TimerState } from "./clock";

/** Platform IDs include the account partition. Implementations must make retries idempotent. */
export interface TimerAlerts {
  scheduleTimerAlert(alert: TimerAlert): Promise<void>;
  cancelTimerAlert(id: string): Promise<void>;
  /** Claim delivery once. Return false if the OS already delivered it for this account and ID. */
  completeTimerAlert(alert: TimerAlert): Promise<boolean>;
}

export function scopeTimerAlerts(partition: string, alerts: TimerAlerts): TimerAlerts {
  const scoped = (alert: TimerAlert) => ({ ...alert, id: `${partition}:${alert.id}` });
  return {
    scheduleTimerAlert: (alert) => alerts.scheduleTimerAlert(scoped(alert)),
    cancelTimerAlert: (id) => alerts.cancelTimerAlert(`${partition}:${id}`),
    completeTimerAlert: (alert) => alerts.completeTimerAlert(scoped(alert)),
  };
}

export function foregroundTimerAlerts(): TimerAlerts {
  return {
    async scheduleTimerAlert() {},
    async cancelTimerAlert() {},
    async completeTimerAlert() {
      return true;
    },
  };
}

export function badgeCount(state: TimerState, enabled: boolean) {
  return enabled && state.status === "running" ? 1 : 0;
}

export function applyTimerBadge(state: TimerState, enabled: boolean, apply: (count: number) => void | Promise<void>) {
  return apply(badgeCount(state, enabled));
}
