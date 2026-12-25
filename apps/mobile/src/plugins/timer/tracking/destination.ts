import type { RecoveryScope } from "../../../teams/recovery/client";
import type { MobileCatalogEntry } from "../../../reuse/contracts";
import type { TimerTracker } from "../../../reuse/timer";
import type { TimerState } from "../core/clock";

export type TimerDestination = { accountId: string; databaseId: string; workspaceId: string };
export type TrackedRun = {
  trackerId: string;
  sessionStart: number;
  generation: string;
  destination: TimerDestination;
  workspaceGrant: boolean;
  rules: Pick<TimerTracker, "pomodoroLog" | "minMinutes" | "maxHours">;
  scope?: RecoveryScope;
};

export function readTimerDestination(value: unknown): TimerDestination | undefined {
  if (!value || typeof value !== "object") return;
  const { accountId, databaseId, workspaceId } = value as Partial<TimerDestination>;
  if (typeof accountId === "string" && accountId && typeof databaseId === "string" && databaseId && typeof workspaceId === "string" && workspaceId)
    return { accountId, databaseId, workspaceId };
}

export function timerDestinationGranted(
  destination: TimerDestination,
  workspaceGrant: boolean | undefined,
  page: MobileCatalogEntry | undefined,
  space: MobileCatalogEntry | undefined,
) {
  if (
    page?.type !== "page" ||
    page.id !== destination.databaseId ||
    page.kind !== "database" ||
    page.workspaceId !== destination.workspaceId ||
    (page.role !== "editor" && page.role !== "full")
  )
    return false;
  if (!workspaceGrant) return true;
  return space?.type === "space" && space.id === destination.workspaceId && (space.role === "owner" || space.role === "editor");
}

export function runFor(run: TrackedRun | undefined, state: TimerState, generation: string) {
  return run?.trackerId === state.trackerId && run?.sessionStart === state.sessionStart && run?.generation === generation ? run : undefined;
}

export function withoutTimerScope(run: TrackedRun | undefined) {
  return run?.scope ? { ...run, scope: undefined } : run;
}
