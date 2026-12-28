import type { ReactNode } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { t } from "@nibloft/shared";
import { SkeletonLines } from "../components/Skeleton";
import { isBusy, isLost } from "../lib/busy-read";

type Read = Pick<UseQueryResult, "data" | "error" | "isPending" | "failureReason" | "refetch">;

/**
 * In place of a database there is no data of: that it is loading, why the server doesn't give it, with a button to ask
 * again, or `lost` when it is gone or not shared. Nothing once there is data, unless it was lost since.
 */
export function ReadState({ read, lost, lines = 5, className = "" }: { read: Read; lost: ReactNode; lines?: number; className?: string }) {
  if (isLost(read.error)) return lost;
  if (read.data !== undefined) return null;
  // Between two tries, what the server said shows under the lines.
  const problem = read.error ?? (isBusy(read.failureReason) ? read.failureReason : null);
  return (
    <div className={`text-sm text-neutral-500 ${className}`} data-read-state={read.isPending ? "loading" : "refused"}>
      {read.isPending && <SkeletonLines count={lines} />}
      {problem && (
        <p className={read.isPending ? "mt-3" : ""} role="status">
          {problem.message}
        </p>
      )}
      {!read.isPending && (
        <button
          type="button"
          className="mt-1 -ml-3 rounded-md px-3 py-2 font-medium text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800"
          onClick={() => void read.refetch()}
        >
          {t("common.tryAgain")}
        </button>
      )}
    </div>
  );
}
