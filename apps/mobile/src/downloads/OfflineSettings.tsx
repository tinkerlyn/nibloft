import { useState } from "react";
import { Alert, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsHeader } from "../account/preferences/SettingsHeader";
import { SettingsButton, SettingsGroup, SettingsInput, SettingsSwitch, SettingsText, styles as controlStyles } from "../account/preferences/SettingsUI";
import { colors, layout, space } from "../design/tokens";
import { useDownloadQueue, useDownloadView } from "./context";
import { emptyTotals, notDownloaded, type Pause, type Readiness, type Reason, type Selection } from "./model";
import { DownloadFailure } from "./wire";
import type { DownloadQueue } from "./queue";

const mib = 1024 * 1024;
const reasons = {
  storage: "mobileDownloads.storageFull",
  free_space: "mobileDownloads.freeSpace",
  budget: "mobileDownloads.budgetPaused",
  unsent: "mobileDownloads.unsent",
  object_unavailable: "mobileDownloads.objectUnavailable",
  dependency_unavailable: "mobileDownloads.sourceUnavailable",
  body_unavailable: "mobileDownloads.bodyUnavailable",
  integrity: "mobileDownloads.integrity",
  network: "mobileDownloads.networkError",
} as const satisfies Record<Reason, string>;
const pauses = {
  account: "mobileDownloads.accountPaused",
  offline: "mobileDownloads.offlinePaused",
  wifi: "mobileDownloads.wifiPaused",
  free_space: "mobileDownloads.freeSpace",
  budget: "mobileDownloads.budgetPaused",
} as const satisfies Record<Pause, string>;

export type OfflineSettingsController = Pick<DownloadQueue, "subscribe" | "getSnapshot" | "pin" | "removeDownloads" | "settings" | "retry">;

export function OfflineSettings({ goBack, controller }: { goBack: () => void; controller?: OfflineSettingsController }) {
  const accountQueue = useDownloadQueue();
  const queue = controller ?? accountQueue;
  const view = useDownloadView(queue);
  const { t, scheme, locale } = useAccountPresentation();
  const [budgetInput, setBudgetInput] = useState<string>();
  const [query, setQuery] = useState("");
  const [picking, setPicking] = useState(false);
  const [showCount, setShowCount] = useState(20);
  const [error, setError] = useState<"unsent" | "save">();
  const format = (bytes: number) => t("mobileDownloads.mib", { count: new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(bytes / mib) });
  const allowed = !!queue && view.paused !== "account";
  const save = (work: Promise<void> | undefined) => {
    setError(undefined);
    void work?.catch((error: unknown) => setError(error instanceof DownloadFailure && error.reason === "unsent" ? "unsent" : "save"));
  };
  const labels = (selection: Selection) => (selection.kind === "space" ? view.catalogSpaces.get(selection.id)?.name : view.catalog.get(selection.id)?.title);
  const matches = query.trim().toLocaleLowerCase(locale);
  const pinned = new Set(view.pins.map(({ kind, id }) => kind + ":" + id));
  const otherPages = [...view.pages.keys()].filter((id) => !pinned.has("page:" + id));
  const candidates: Selection[] = picking
    ? [
        ...[...view.catalogSpaces.keys()].map((id) => ({ kind: "space" as const, id })),
        ...[...view.catalog.keys()].map((id) => ({ kind: "page" as const, id })),
      ]
        .filter((entry) => !pinned.has(entry.kind + ":" + entry.id) && labels(entry)?.toLocaleLowerCase(locale).includes(matches))
        .slice(0, 20)
    : [];

  function status(readiness: Readiness) {
    switch (readiness.status) {
      case "downloading":
        return t("mobileDownloads.progress", { used: format(readiness.bytes), total: format(readiness.total) });
      case "incomplete":
        return t(reasons[readiness.reason]);
      case "queued":
        return t(readiness.paused ? pauses[readiness.paused] : "mobileDownloads.queued");
      case "stale":
        return t("mobileDownloads.stale");
      case "ready":
        return t("mobileDownloads.ready");
      case "not_downloaded":
        return t("mobileDownloads.notDownloaded");
    }
  }

  function remove(selection: Selection) {
    const title = labels(selection) ?? "";
    Alert.alert(t("mobileDownloads.remove"), t("mobileDownloads.confirmRemove", { title }), [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("mobileDownloads.remove"), style: "destructive", onPress: () => save(queue?.removeDownloads(selection)) },
    ]);
  }

  const rowAction = (action: string, title: string) => t("mobileDownloads.rowAction", { action, title });

  function pinnedRow(selection: Selection) {
    const { kind, id } = selection;
    const page = view.pages.get(id);
    const totals = view.spaces.get(id) ?? emptyTotals;
    const title = labels(selection) ?? "";
    return (
      <View key={kind + ":" + id} style={styles.item}>
        <SettingsText>{title}</SettingsText>
        <SettingsText kind="detail">
          {kind === "space" ? t("mobileDownloads.pageCount", { ready: totals.ready, total: totals.pages }) : status(page?.readiness ?? notDownloaded)}
          {page?.readiness.status !== "downloading" && " · " + format(kind === "space" ? totals.used : (page?.used ?? 0))}
        </SettingsText>
        <View style={controlStyles.actions}>
          <SettingsButton
            label={t("mobileDownloads.unpin")}
            accessibilityLabel={rowAction(t("mobileDownloads.unpin"), title)}
            disabled={!allowed}
            onPress={() => save(queue?.pin(selection, false))}
          />
          {kind === "page" && page?.canRemove && (
            <SettingsButton
              label={t("mobileDownloads.remove")}
              accessibilityLabel={rowAction(t("mobileDownloads.remove"), title)}
              destructive
              disabled={!allowed}
              onPress={() => remove(selection)}
            />
          )}
          {kind === "page" && page?.readiness.status === "incomplete" && (
            <SettingsButton
              label={t("mobileAuth.tryAgain")}
              accessibilityLabel={rowAction(t("mobileAuth.tryAgain"), title)}
              disabled={!allowed}
              onPress={() => save(queue?.retry(id))}
            />
          )}
        </View>
      </View>
    );
  }

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: colors.sidebarBackground[scheme] }]}>
      <SettingsHeader title={t("mobileDownloads.title")} goBack={goBack} />
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <SettingsGroup title={t("mobileDownloads.storage")}>
          <SettingsText>{t("mobileDownloads.usage", { used: format(view.account.used), budget: format(view.budget) })}</SettingsText>
          <SettingsInput
            label={t("mobileDownloads.budget")}
            value={budgetInput ?? String(Math.floor(view.budget / mib))}
            keyboardType="number-pad"
            editable={allowed}
            onChangeText={setBudgetInput}
          />
          <View style={controlStyles.actions}>
            <SettingsButton
              label={t("common.save")}
              disabled={!allowed || budgetInput === undefined || !/^\d{1,9}$/.test(budgetInput)}
              onPress={() => {
                save(queue?.settings({ ...view.settings, budget: Number(budgetInput) * mib }));
                setBudgetInput(undefined);
              }}
            />
            <SettingsButton
              label={t("mobileDownloads.automaticBudget")}
              disabled={!allowed || view.settings.budget === null}
              onPress={() => save(queue?.settings({ ...view.settings, budget: null }))}
            />
          </View>
          {view.pinnedBytes > 0 && <SettingsText kind="detail">{t("mobileDownloads.pinnedNeeds", { size: format(view.pinnedBytes) })}</SettingsText>}
          {view.paused && <SettingsText kind="detail">{t(pauses[view.paused])}</SettingsText>}
          {view.error && <SettingsText kind="detail">{t(reasons[view.error])}</SettingsText>}
          {error && <SettingsText kind="detail">{t(error === "unsent" ? "mobileDownloads.unsent" : "mobileDownloads.saveError")}</SettingsText>}
        </SettingsGroup>
        <SettingsGroup title={t("mobileDownloads.preferences")}>
          <SettingsSwitch
            label={t("mobileDownloads.automatic")}
            value={view.settings.automatic}
            disabled={!allowed}
            onChange={(automatic) => save(queue?.settings({ ...view.settings, automatic }))}
          />
          <SettingsSwitch
            label={t("mobileDownloads.wifiOnly")}
            value={view.settings.wifiOnly}
            disabled={!allowed}
            onChange={(wifiOnly) => save(queue?.settings({ ...view.settings, wifiOnly }))}
          />
        </SettingsGroup>
        <SettingsGroup title={t("mobileDownloads.pinned")}>
          <SettingsText kind="detail">{t("mobileDownloads.unpinHelp")}</SettingsText>
          <SettingsText kind="detail">{t("mobileDownloads.removeHelp")}</SettingsText>
          {view.pins.map(pinnedRow)}
          <View style={controlStyles.actions}>
            <SettingsButton label={t(picking ? "common.cancel" : "mobileDownloads.add")} disabled={!allowed} onPress={() => setPicking(!picking)} />
          </View>
          {picking && (
            <>
              <SettingsInput label={t("search.button")} value={query} onChangeText={setQuery} />
              <View style={controlStyles.actions}>
                {candidates.map((entry) => (
                  <SettingsButton
                    key={entry.kind + ":" + entry.id}
                    label={labels(entry) ?? ""}
                    accessibilityLabel={rowAction(t("mobileDownloads.add"), labels(entry) ?? "")}
                    onPress={() => save(queue?.pin(entry, true))}
                  />
                ))}
              </View>
            </>
          )}
        </SettingsGroup>
        {otherPages.length > 0 && (
          <SettingsGroup title={t("mobileDownloads.other")}>
            {otherPages.slice(0, showCount).map((id) => {
              const page = view.pages.get(id)!;
              const title = view.catalog.get(id)?.title ?? "";
              return (
                <View key={id} style={styles.item}>
                  <SettingsText>{view.catalog.get(id)?.title}</SettingsText>
                  <SettingsText kind="detail">
                    {status(page.readiness)}
                    {page.readiness.status !== "downloading" && " · " + format(page.used)}
                  </SettingsText>
                  <View style={controlStyles.actions}>
                    {page.canRemove && (
                      <SettingsButton
                        label={t("mobileDownloads.remove")}
                        accessibilityLabel={rowAction(t("mobileDownloads.remove"), title)}
                        destructive
                        disabled={!allowed}
                        onPress={() => remove({ kind: "page", id })}
                      />
                    )}
                    {page.readiness.status === "incomplete" && (
                      <SettingsButton
                        label={t("mobileAuth.tryAgain")}
                        accessibilityLabel={rowAction(t("mobileAuth.tryAgain"), title)}
                        disabled={!allowed}
                        onPress={() => save(queue?.retry(id))}
                      />
                    )}
                  </View>
                </View>
              );
            })}
            {otherPages.length > showCount && <SettingsButton label={t("mobileDownloads.more")} onPress={() => setShowCount(showCount + 20)} />}
          </SettingsGroup>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { alignSelf: "center", width: "100%", maxWidth: layout.sheet.formWidth, gap: space[4], padding: space[5] },
  item: { gap: space[2] },
});
