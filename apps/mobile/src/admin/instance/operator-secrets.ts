import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import type { AdminSectionProps } from "../sections";

/** Component-local credential state. No resource or form draft has a reference to it. */
export function usePrivateValue<T>(session: AdminSectionProps["session"], empty: T) {
  const [value, setValue] = useState(empty);
  useLayoutEffect(() => {
    const clear = () => setValue(empty);
    const app = AppState.addEventListener("change", (state) => {
      if (state === "background") clear();
    });
    session.signal.addEventListener("abort", clear);
    return () => {
      session.signal.removeEventListener("abort", clear);
      app.remove();
    };
  }, [session, empty]);
  return [value, setValue] as const;
}

/** Hold a newly issued token until its first foreground presentation. Hide it on inactive. */
export function useShowOnceToken(session: AdminSectionProps["session"]) {
  const issued = useRef<{ value: string; shown: boolean } | null>(null);
  const [visible, setVisible] = useState("");
  const clear = useCallback(() => {
    issued.current = null;
    setVisible("");
  }, []);
  const reveal = useCallback(() => {
    if (!issued.current || session.signal.aborted) return;
    setVisible(issued.current.value);
  }, [session]);
  const markShown = useCallback((value: string) => {
    if (value && AppState.currentState === "active" && issued.current?.value === value) issued.current.shown = true;
  }, []);
  useLayoutEffect(() => {
    const app = AppState.addEventListener("change", (state) => {
      if (state === "active") reveal();
      else if (state === "background" && issued.current?.shown) clear();
      else setVisible("");
    });
    session.signal.addEventListener("abort", clear);
    return () => {
      issued.current = null;
      session.signal.removeEventListener("abort", clear);
      app.remove();
    };
  }, [session, reveal, clear]);
  function issue(value: string) {
    if (session.signal.aborted) return;
    issued.current = { value, shown: false };
    if (AppState.currentState === "active") reveal();
  }
  return { visible, issue, clear, markShown };
}
