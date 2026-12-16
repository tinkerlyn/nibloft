import { useCallback, useState } from "react";
import { FlatList, Modal, useWindowDimensions, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { NativeSheetContent } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { InspectorHeader, InspectorMessage } from "../design/InspectorSection";
import { colors } from "../design/tokens";
import { DiscoveryButton, DiscoveryRow, DiscoveryText, LinkNotice, discoveryStyles } from "./DiscoveryViews";
import { linkPageSize, type DiscoveryReplica } from "./replica";
import { discoveryEmptyMessage, useDiscovery } from "./useDiscovery";

export function BacklinksPanel({
  pageId,
  source,
  open,
  inspector,
}: {
  pageId: string;
  source?: DiscoveryReplica;
  open(id: string, databaseId?: string): void;
  inspector?: boolean;
}) {
  const { t } = useAccountPresentation();
  const [offset, setOffset] = useState(0);
  const read = useCallback((source: DiscoveryReplica, signal: AbortSignal) => source.backlinks(pageId, offset, signal), [pageId, offset]);
  const result = useDiscovery(source, read);
  const next = result?.data?.next;
  const notice = result?.data?.status === "ready" ? result.data.linkNotice : undefined;

  return (
    <FlatList
      style={{ flex: 1 }}
      contentContainerStyle={discoveryStyles.group}
      data={result?.data?.rows ?? []}
      keyExtractor={({ page }) => page.id}
      initialNumToRender={8}
      ListHeaderComponent={
        <View style={discoveryStyles.group}>
          {inspector && <InspectorHeader title={t("mobileDiscovery.backlinks")} symbol="link" />}
          <LinkNotice notice={notice} retry={source?.retryLinks} />
          {source && !source.supportsServerLinks() && <DiscoveryText>{t("mobileDiscovery.linksUnavailable")}</DiscoveryText>}
        </View>
      }
      ListEmptyComponent={!notice ? <InspectorMessage message={t(discoveryEmptyMessage(!!source, result, "mobileDiscovery.noLinks"))} /> : undefined}
      renderItem={({ item }) => (
        <DiscoveryRow
          inspector={inspector}
          page={item.page}
          details={[item.excerpt]}
          onPress={() => open(item.page.id, item.page.kind === "row" ? (item.page.parentId ?? undefined) : undefined)}
        />
      )}
      ListFooterComponent={
        <View style={discoveryStyles.actions}>
          {result?.data?.status === "ready" && offset > 0 && (
            <DiscoveryButton title={t("mobileDiscovery.previous")} onPress={() => setOffset(Math.max(0, offset - linkPageSize))} />
          )}
          {next != null && <DiscoveryButton title={t("mobileDiscovery.next")} onPress={() => setOffset(next)} />}
        </View>
      }
    />
  );
}

/** The collapsed split view does not have an inspector column. */
export function BacklinksButton({ pageId, source, open }: { pageId: string; source?: DiscoveryReplica; open(id: string, databaseId?: string): void }) {
  const { scheme, t } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const [shown, setShown] = useState(false);
  const close = () => setShown(false);

  return (
    <>
      <DiscoveryButton title={t("mobileDiscovery.backlinks")} onPress={() => setShown(true)} />
      {shown && (
        <Modal onRequestClose={close} allowSwipeDismissal presentationStyle="formSheet" animationType="slide">
          <SafeAreaView style={{ flex: 1, backgroundColor: colors.background[scheme] }}>
            <NativeSheetContent
              style={[discoveryStyles.content, { flex: 1 }]}
              prefersLargeDetent={fontScale >= 1.8}
              onAccessibilityEscape={close}
              onSheetCommand={close}
            >
              <View style={discoveryStyles.actions}>
                <DiscoveryText heading>{t("mobileDiscovery.backlinks")}</DiscoveryText>
                <DiscoveryButton title={t("common.close")} onPress={close} />
              </View>
              <BacklinksPanel
                pageId={pageId}
                source={source}
                open={(id, databaseId) => {
                  close();
                  open(id, databaseId);
                }}
              />
            </NativeSheetContent>
          </SafeAreaView>
        </Modal>
      )}
    </>
  );
}
