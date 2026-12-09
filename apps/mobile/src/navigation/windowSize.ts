export type WindowSizeClass = "narrow" | "expanded";

export function windowSizeClass(width: number): WindowSizeClass {
  // At this width a future sidebar and inspector can coexist with the content pane.
  return width >= 760 ? "expanded" : "narrow";
}
