import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { t } from "@nibloft/shared";
import { useIsTouch } from "../lib/mobile";

interface ToggleProps {
  name: string;
  expanded: boolean;
  onToggle: () => void;
}

/** Leaves reserve the same indentation without an empty disclosure control. */
export function TreeArrow({ name, expanded, onToggle, disabled, space }: ToggleProps & { disabled?: boolean; space?: boolean }) {
  if (disabled) return <span className="nt-tree-arrow invisible" aria-hidden />;
  return (
    <button
      type="button"
      className={`nt-tree-arrow dark:text-neutral-400 ${space ? "text-neutral-600" : "text-neutral-500"}`}
      aria-label={`${expanded ? t("tree.collapse") : t("tree.expand")} ${name}`}
      aria-expanded={expanded}
      onClick={onToggle}
    >
      <ChevronRight
        size={space ? 17 : 14}
        strokeWidth={space ? 2.2 : 2}
        className={`transition-transform duration-(--nt-dur-base) ease-(--nt-ease-out) ${expanded ? "rotate-90" : ""}`}
      />
    </button>
  );
}

export function SpaceHeading({ children, ...toggle }: ToggleProps & { children: ReactNode }) {
  const touch = useIsTouch();
  return (
    <>
      <TreeArrow {...toggle} space />
      <span className="flex w-6 shrink-0 justify-center touch:w-8">{children}</span>
      <button
        type="button"
        className="nt-tree-reveal min-w-0 flex-1 truncate py-2 pr-1 pl-1.5 text-left text-sm font-semibold touch:min-h-11"
        aria-expanded={touch ? undefined : toggle.expanded}
        aria-label={touch ? `${t("workspace.options")} · ${toggle.name}` : toggle.name}
        onClick={(e) => {
          // Touch has no hover. Tap the name to reveal actions, leaving the arrow for folding.
          if (touch) e.currentTarget.focus({ preventScroll: true });
          else toggle.onToggle();
        }}
      >
        {toggle.name}
      </button>
    </>
  );
}

/** On touch, keep the reveal button focused until the action receives its click.
 * Ignore events from portalled menus and dialogs, which need their own focus. */
export function TreeActions({ children }: { children: ReactNode }) {
  return (
    <span
      className="nt-tree-actions"
      onMouseDown={(e) => {
        if (e.currentTarget.contains(e.target as Node)) e.preventDefault();
      }}
    >
      {children}
    </span>
  );
}
