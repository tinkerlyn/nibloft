import { useMemo } from "react";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import type { AccountIdentity } from "../connection/types";
import { useShell, type InspectorTab } from "../shell/context";
import { DiscussionPanel } from "./DiscussionPanel";

export function useDiscussionInspector(account: AccountIdentity, available: boolean): InspectorTab | undefined {
  const { t } = useAccountPresentation();
  return useMemo(() => {
    if (!available) return undefined;
    return {
      id: "comments",
      title: t("comments.title"),
      Content({ target }) {
        const { inspector } = useShell();
        return inspector.visible && target.type === "page" ? <DiscussionPanel account={account} pageId={target.id} /> : null;
      },
    };
  }, [account, available, t]);
}
