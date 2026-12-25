import { createContext, useContext, type ReactNode } from "react";
import { View, type StyleProp, type ViewInstance, type ViewStyle } from "react-native";

/** What a jump (`jump.tsx`) needs of the blocks it goes through. */
export type Reveal = {
  /** Keeps the view of a part of the body, to scroll to. */
  ref: (path: string) => (view: ViewInstance | null) => void;
  /** The parts jumps led to or through, with the number of the last one: a toggle or a tab on the way opens for it. */
  passed: ReadonlyMap<string, number>;
};
/** Absent where blocks are drawn outside their page: Home, and the sheet of an editor's card. */
export const RevealContext = createContext<Reveal | null>(null);

/** The paths a jump goes through, from the root block to the part itself; a toggle's own line is the part `.s` of it. */
export function route(path: string): string[] {
  const steps = path.split(".");
  return [...steps.slice(1).map((_, index) => steps.slice(0, index + 2).join(".")), `${path}.s`];
}

/** The number of the last jump into a part, 0 for none. Give the path of a toggle's content, or of a tab. */
export const useJumpInto = () => {
  const passed = useContext(RevealContext)?.passed;
  return (path: string) => passed?.get(path) ?? 0;
};

/** A part of the body a jump can lead to: a view that is kept by its path. */
export function Spot({ path, style, children }: { path: string; style?: StyleProp<ViewStyle>; children: ReactNode }) {
  const reveal = useContext(RevealContext);
  if (!reveal) return <View style={style}>{children}</View>;
  // A view that only lays out has no native view of its own: the one a jump leads to needs one, for VoiceOver.
  return (
    <View ref={reveal.ref(path)} collapsable={reveal.passed.has(path) ? false : undefined} style={style}>
      {children}
    </View>
  );
}
