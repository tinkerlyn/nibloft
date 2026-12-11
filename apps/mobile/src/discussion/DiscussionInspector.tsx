import { useMemo } from "react";
import { Text } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import type { AccountIdentity } from "../connection/types";
import { colors } from "../design/tokens";
import { useShell, type InspectorTab } from "../shell/context";
import { DiscussionPanel } from "./DiscussionPanel";

export function useDiscussionInspector(account: AccountIdentity, available: boolean, database: boolean): InspectorTab | undefined {
  const { scheme, t } = useAccountPresentation();
  return useMemo(() => {
    if (!available) return undefined;
    return {
      id: "comments",
      title: t("comments.title"),
      Content({ target }) {
        const { inspector } = useShell();
        if (!inspector.visible || target.type !== "page") return null;
        // The server exposes discussion for pages and database rows, and rejects it for database containers.
        if (database) return <Text style={{ color: colors.labelSecondary[scheme] }}>{t("mobileSidebar.notAvailable")}</Text>;
        return <DiscussionPanel account={account} pageId={target.id} />;
      },
    };
  }, [account, available, database, scheme, t]);
}
