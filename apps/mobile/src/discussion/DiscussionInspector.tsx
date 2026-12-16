import { useMemo } from "react";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import type { AccountIdentity } from "../connection/types";
import { UnavailableInspector } from "../design/InspectorSection";
import { useShell, type InspectorTab } from "../shell/context";
import { DiscussionPanel } from "./DiscussionPanel";

export function useDiscussionInspector(account: AccountIdentity, available: boolean, database: boolean): InspectorTab | undefined {
  const { t } = useAccountPresentation();
  return useMemo(() => {
    if (!available) return undefined;
    return {
      id: "comments",
      title: t("comments.title"),
      Content({ target }) {
        const { inspector } = useShell();
        if (!inspector.visible || target.type !== "page") return null;
        // The server exposes discussion for pages and database rows, and rejects it for database containers.
        if (database) return <UnavailableInspector title={t("comments.title")} symbol="bubble.left.and.bubble.right" />;
        return <DiscussionPanel account={account} pageId={target.id} />;
      },
    };
  }, [account, available, database, t]);
}
