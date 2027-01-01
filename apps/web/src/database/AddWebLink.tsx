import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Globe } from "lucide-react";
import { atLeast, t, type PageDetail } from "@nibloft/shared";
import { AddWebLink } from "../components/LateDialogs";
import { PageMenuItem } from "../components/PageMenu";
import { toast } from "../components/Toasts";
import { webLinkChanges, webLinkName } from "./WebLinks";

/**
 * "Add web link" in the menu of a row's page, for who may edit the row: the way to its first one in a database without a kind of
 * link, whose rows have no section "Links" until they have a web link. `menu`: what the open menu hangs on, and then the form.
 */
export function useAddWebLink(page: PageDetail, menu: HTMLElement | null, closeMenu: () => void) {
  const qc = useQueryClient();
  const [from, setFrom] = useState<HTMLElement | null>(null);
  // The menu was opened again over the form.
  if (menu && from) setFrom(null);
  const close = () => {
    from?.focus();
    setFrom(null);
  };
  // Nothing goes from a template into a new row.
  const offered = page.kind === "row" && !page.template && !page.locked && atLeast(page.role, "editor");
  return {
    open: !!from,
    item: offered && (
      <PageMenuItem
        icon={<Globe size={15} />}
        onClick={() => {
          closeMenu();
          setFrom(menu);
        }}
      >
        {t("links.webAdd")}
      </PageMenuItem>
    ),
    /** `placed`: whether the page has its section "Links" somewhere. Where it hasn't, the link is kept all the same, and that is said. */
    dialog: (placed: boolean) =>
      from &&
      offered && (
        <AddWebLink
          anchor={from}
          onAdd={async (url) => {
            const link = await webLinkChanges(qc, page.id).add(url);
            toast({ text: placed ? t("links.linked", { name: webLinkName(link), kind: t("links.web") }) : t("links.webNotShown") });
          }}
          onClose={close}
        />
      ),
  };
}
