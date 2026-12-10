import type { ApnsRoute } from "@nibloft/mobile-push-contract";
import { routeKey, type Lane } from "./types.js";

export type Outcome =
  | "accepted"
  | "delivered"
  | "retried"
  | "ambiguous_retry"
  | "expired"
  | "dropped"
  | "invalid_token"
  | "throttled"
  | "deduplicated"
  | "route_blocked"
  | "failure";

export type RelayLog = ApnsRoute & { at: number; lane: Lane; outcome: Outcome; apnsStatus?: number };
export type LogSink = (record: RelayLog) => void;

type Totals = { counts: Partial<Record<Outcome, number>>; expiredByStatus: Record<string, number> };

export class DeliveryMetrics {
  private readonly routes = new Map<string, ApnsRoute>();
  private readonly totals = new Map<string, Record<Lane, Totals>>();

  constructor(
    routes: readonly ApnsRoute[],
    private readonly log: LogSink,
  ) {
    for (const { topic, environment } of routes) {
      const route = { topic, environment };
      const key = routeKey(route);
      this.routes.set(key, route);
      this.totals.set(key, { alert: { counts: {}, expiredByStatus: {} }, challenge: { counts: {}, expiredByStatus: {} } });
    }
  }

  record(route: string, lane: Lane, outcome: Outcome, at: number, rawStatus?: number | null) {
    const labels = this.routes.get(route);
    const total = this.totals.get(route)?.[lane];
    if (!labels || !total) return;
    const apnsStatus = rawStatus !== null && rawStatus !== undefined && rawStatus >= 100 && rawStatus < 600 ? rawStatus : undefined;
    total.counts[outcome] = (total.counts[outcome] ?? 0) + 1;
    if (outcome === "expired") {
      const code = apnsStatus ?? "none";
      total.expiredByStatus[code] = (total.expiredByStatus[code] ?? 0) + 1;
    }
    try {
      this.log({ ...labels, at, lane, outcome, apnsStatus });
    } catch {
      // Telemetry cannot change an admission or an APNs outcome.
    }
  }

  snapshot() {
    return Array.from(this.totals, ([key, totals]) => ({ ...this.routes.get(key)!, ...structuredClone(totals) }));
  }
}
