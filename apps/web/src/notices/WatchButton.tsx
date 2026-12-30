import { useCallback, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Bell, BellRing } from "lucide-react";
import { t, type PageDetail, type WatchInfo } from "@nibloft/shared";
import { lazyPart } from "../components/LazyPart";
import { Button } from "../components/ui";
import { Popover } from "../database/Popover";
import { inbox } from "../lib/screens";
import { watchKey } from "./queries";

const Loading = () => <p className="p-2 text-neutral-500">{t("common.loading")}</p>;
const WatchPanel = lazyPart(inbox, (m) => m.WatchPanel, { fallback: <Loading /> });

/** The bell of a page or a row: whether one watches it, and who does. What opens under it is loaded then. */
export function WatchButton({ page, className }: { page: PageDetail; className?: string }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  // Once the panel was open it knows better than the page, which is read again later.
  const known = useQuery<WatchInfo>({ queryKey: watchKey(page.id), enabled: false }).data;
  const close = useCallback(() => {
    // Not when a click elsewhere closed it, which chose another place.
    if (document.activeElement === document.body || document.activeElement?.closest(".nt-pop")) anchor?.focus();
    setAnchor(null);
  }, [anchor]);
  if (page.kind === "database" || page.template || page.home) return null;
  const watching = known?.watching ?? page.watching ?? false;
  const Icon = watching ? BellRing : Bell;
  const label = t(watching ? "watch.watching" : "watch.watch");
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
        data-watch={watching ? "on" : "off"}
      >
        <Icon size={16} className={watching ? "text-blue-600 dark:text-blue-400" : ""} />
      </Button>
      {anchor && (
        <Popover anchor={anchor} onClose={close} width={300} align="end">
          <WatchPanel page={page} />
        </Popover>
      )}
    </>
  );
}
