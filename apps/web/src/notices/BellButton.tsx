import { useCallback, useState, type ReactNode } from "react";
import { Bell, BellRing } from "lucide-react";
import { t } from "@nibloft/shared";
import { Button } from "../components/ui";
import { Popover } from "../database/Popover";

export const PanelLoading = () => <p className="p-2 text-neutral-500">{t("common.loading")}</p>;

/** A bell, and the panel that opens under it. */
export function BellButton({ watching, label, className, children, ...data }: { watching: boolean; label: string; className?: string; children: ReactNode; [data: `data-${string}`]: string }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const close = useCallback(() => {
    // Not when a click elsewhere closed it, which chose another place.
    if (document.activeElement === document.body || document.activeElement?.closest(".nt-pop")) anchor?.focus();
    setAnchor(null);
  }, [anchor]);
  const Icon = watching ? BellRing : Bell;
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        className={className}
        onClick={(e) => (anchor ? close() : setAnchor(e.currentTarget))}
        title={label}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        {...data}
      >
        <Icon size={16} className={watching ? "text-blue-600 dark:text-blue-400" : ""} />
      </Button>
      {anchor && (
        <Popover anchor={anchor} onClose={close} width={300} align="end">
          {children}
        </Popover>
      )}
    </>
  );
}
