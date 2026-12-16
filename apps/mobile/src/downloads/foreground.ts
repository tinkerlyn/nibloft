import { AppState } from "react-native";

export const foreground = () => AppState.currentState === "active";
export function observeForeground(change: () => void) {
  const listener = AppState.addEventListener("change", change);
  return () => listener.remove();
}
