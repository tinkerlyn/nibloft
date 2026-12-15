import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { MoreHorizontal } from "lucide-react";
import { Popover } from "../database/Popover";

export const actionItem =
  "flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left hover:bg-neutral-100 focus:bg-neutral-100 dark:hover:bg-neutral-800 dark:focus:bg-neutral-800 touch:min-h-11 [&>svg]:shrink-0 [&>svg]:text-neutral-500";

/** A button with a small menu of actions. Focus follows the menu into the portal and back. */
export function ActionMenu({
  label,
  icon = <MoreHorizontal size={16} />,
  className,
  width,
  align,
  children,
}: {
  label: string;
  icon?: ReactNode;
  className: string;
  width: number;
  align?: "start" | "end";
  children: (close: () => void) => ReactNode;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = () => {
    setAnchor(null);
    anchor?.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    if (anchor) menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [anchor]);

  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Tab") {
      close();
      return;
    }
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    const index = items.indexOf(document.activeElement as HTMLElement);
    items[(index + step + items.length) % items.length]?.focus();
  }

  return (
    <>
      <button
        type="button"
        title={label}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
        onKeyDown={(e) => {
          if (e.key !== "ArrowDown") return;
          e.preventDefault();
          setAnchor(e.currentTarget);
        }}
        className={className}
      >
        {icon}
      </button>
      {anchor && (
        <Popover anchor={anchor} onClose={close} width={width} align={align}>
          <div ref={menu} role="menu" aria-label={label} onKeyDown={onKey}>
            {children(close)}
          </div>
        </Popover>
      )}
    </>
  );
}
