import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { FileText, Globe } from "lucide-react";
import { atLeast, t, type PageDetail } from "@nibloft/shared";
import { AddPageLink, AddWebLink } from "../components/LateDialogs";
import { PageMenuItem } from "../components/PageMenu";
import { toast } from "../components/Toasts";
import { pageLinkName } from "./PageLinkGroup";
import { pageLinkChanges } from "./pageLinks";
import { webLinkChanges, webLinkName } from "./WebLinks";

/**
 * "Add link to a page" and "Add web link" in the menu of a page, for who may edit it: the way to its first one where it has no
 * section "Links" until it has a link. `menu`: what the open menu hangs on, and then the form.
 */
export function useAddLinks(page: PageDetail, menu: HTMLElement | null, closeMenu: () => void) {
  const qc = useQueryClient();
  const [adding, setAdding] = useState<{ kind: "page" | "web"; from: HTMLElement } | null>(null);
  // The menu was opened again over the form.
  if (menu && adding) setAdding(null);
  const close = () => {
    adding?.from.focus();
    setAdding(null);
  };
  // Of an item or an ordinary page. Nothing goes from a template into a new one.
  const offered = (page.kind === "row" || page.kind === "page") && !page.template && !page.home && !page.locked && atLeast(page.role, "editor");
  const item = (kind: "page" | "web") => (
    <PageMenuItem
      icon={kind === "page" ? <FileText size={15} /> : <Globe size={15} />}
      onClick={() => {
        closeMenu();
        if (menu) setAdding({ kind, from: menu });
      }}
    >
      {t(kind === "page" ? "links.pageAdd" : "links.webAdd")}
    </PageMenuItem>
  );
  return {
    open: !!adding,
    item: offered && (
      <>
        {item("page")}
        {item("web")}
      </>
    ),
    /** `placed`: whether the page of an item has its section "Links" somewhere. Where it hasn't, the link is kept all the same, and that is said. */
    dialog: (placed: boolean) => {
      if (!adding || !offered) return null;
      const say = (name: string, kind: string) => toast({ text: placed || page.kind !== "row" ? t("links.linked", { name, kind }) : t("links.webNotShown") });
      return adding.kind === "page" ? (
        <AddPageLink
          anchor={adding.from}
          pageId={page.id}
          onAdd={async (targetId) => say(pageLinkName(await pageLinkChanges(qc, page.id).add(targetId)), t("links.page"))}
          onClose={close}
        />
      ) : (
        <AddWebLink anchor={adding.from} onAdd={async (url) => say(webLinkName(await webLinkChanges(qc, page.id).add(url)), t("links.web"))} onClose={close} />
      );
    },
  };
}
