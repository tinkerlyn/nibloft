import { useEffect, useState } from "react";

/** Recheck the clock at the deadline, including delays longer than a browser timer can represent. */
export function atRetryDeadline(retryAt: number, ready: () => void) {
  let timer: ReturnType<typeof setTimeout>;
  function schedule() {
    const remaining = retryAt - Date.now();
    if (remaining <= 0) ready();
    else timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
  }
  schedule();
  return () => clearTimeout(timer);
}

export function useRetryWaiting(retryAt: number | undefined) {
  const [, render] = useState(0);
  useEffect(() => {
    if (!retryAt) return;
    const refresh = () => render((value) => value + 1);
    const cancel = atRetryDeadline(retryAt, refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      cancel();
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [retryAt]);
  return (retryAt ?? 0) > Date.now();
}
