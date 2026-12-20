import { hasSearchFilters, type SearchFilters } from "../reuse/search";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Alert, View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import type { SyncEngine } from "../sync";
import { DiscoveryButton, DiscoveryPicker, DiscoveryText, discoveryStyles } from "./DiscoveryViews";

import type { DeviceSavedSearch as Search } from "./savedSearches";
import { SavedSearchRefusal, savedSearchRefusalMessage } from "./savedSearchCommands";

export function useSavedSearchList(source: SyncEngine["savedSearches"] | undefined) {
  const [saved, setSaved] = useState<{ source: SyncEngine["savedSearches"]; searches: Search[]; error?: true }>();
  useEffect(() => {
    if (!source) return;
    let version = 0;
    function refresh() {
      if (!source) return;
      const current = ++version;
      void source.read().then(
        (searches) => {
          if (current === version) setSaved({ source, searches });
        },
        () => {
          if (current === version) setSaved({ source, searches: [], error: true });
        },
      );
    }
    const stop = source.subscribe(refresh);
    refresh();
    return () => {
      version++;
      stop();
    };
  }, [source]);
  return saved?.source === source ? saved : undefined;
}

export function SavedSearchMenu({
  engine,
  query,
  filters,
  setFilters,
  run,
  offline,
  shown,
  show,
  searches,
  loadError,
  selected,
  onPosition,
}: {
  engine: SyncEngine;
  query: string;
  filters: SearchFilters;
  setFilters(filters: SearchFilters): void;
  run(search: Search): void;
  offline: boolean;
  shown: boolean;
  show(shown: boolean): void;
  searches: Search[];
  loadError?: boolean;
  selected?: string;
  onPosition(id: string, y: number): void;
}) {
  const { t } = useAccountPresentation();
  const [error, setError] = useState<string>();
  const top = useRef(0);
  const items = useRef(0);
  const source = engine.savedSearches;
  function write(intent: Parameters<typeof source.queue>[0]) {
    setError(undefined);
    void source.queue(intent).then(
      () => {
        if (!offline) void engine.sync();
      },
      (failure: unknown) => {
        const message = t(savedSearchRefusalMessage(failure instanceof SavedSearchRefusal ? failure.reason : ""));
        setError(message);
        AccessibilityInfo.announceForAccessibility(message);
      },
    );
  }
  function prompt(search?: Search) {
    Alert.prompt(
      t(search ? "mobileDiscovery.renameSearch" : "search.save"),
      t("search.saveName"),
      [
        { text: t("common.cancel"), style: "cancel" },
        {
          text: t("search.saveConfirm"),
          onPress: (name) => {
            if (!name?.trim()) return;
            write(search ? { type: "rename", search, name } : { type: "create", query, filters, name });
          },
        },
      ],
      "plain-text",
      search?.name,
    );
  }
  function move(index: number, destination: number) {
    const ids = searches.map(({ id }) => id);
    [ids[index], ids[destination]] = [ids[destination]!, ids[index]!];
    write({ type: "reorder", ids });
  }

  return (
    <View
      style={discoveryStyles.group}
      onLayout={({ nativeEvent }) => {
        top.current = nativeEvent.layout.y;
      }}
    >
      <View style={discoveryStyles.actions}>
        <DiscoveryButton title={t("search.saved")} selected={shown} onPress={() => show(!shown)} />
        {!!(query.trim() || hasSearchFilters(filters)) && <DiscoveryButton title={t("search.save")} onPress={() => prompt()} />}
        <DiscoveryPicker<NonNullable<SearchFilters["kind"]> | "all">
          label={t("search.filterKind")}
          value={filters.kind ?? "all"}
          options={[
            ["all", t("search.kindAll")],
            ["page", t("search.kind.page")],
            ["database", t("search.kind.database")],
            ["row", t("search.kind.row")],
            ["file", t("search.kind.file")],
          ]}
          onChange={(kind) => setFilters({ ...filters, kind: kind === "all" ? undefined : kind })}
        />
        <DiscoveryPicker
          label={t("search.filterEdited")}
          value={filters.editedSince ?? "all"}
          options={[
            ["all", t("search.editedAny")],
            ["1d", t("search.edited.1d")],
            ["7d", t("search.edited.7d")],
            ["30d", t("search.edited.30d")],
            ["365d", t("search.edited.365d")],
            ...(filters.editedSince && !["1d", "7d", "30d", "365d"].includes(filters.editedSince) ? [[filters.editedSince, filters.editedSince] as const] : []),
          ]}
          onChange={(editedSince) => setFilters({ ...filters, editedSince: editedSince === "all" ? undefined : editedSince })}
        />
        {hasSearchFilters(filters) && <DiscoveryButton title={t("search.clearFilters")} onPress={() => setFilters({})} />}
      </View>
      {(error || loadError) && <DiscoveryText>{error ?? t("mobileDiscovery.loadFailed")}</DiscoveryText>}
      {shown && (
        <View
          style={discoveryStyles.group}
          onLayout={({ nativeEvent }) => {
            items.current = nativeEvent.layout.y;
          }}
        >
          {!searches.length && <DiscoveryText>{t("search.noSaved")}</DiscoveryText>}
          {searches.map((search, index) => (
            <View
              key={search.id}
              style={discoveryStyles.actions}
              onLayout={({ nativeEvent }) => onPosition(search.id, top.current + items.current + nativeEvent.layout.y)}
            >
              <DiscoveryButton
                title={search.name}
                selected={selected === search.id}
                onPress={() => {
                  run(search);
                  show(false);
                }}
              />
              <DiscoveryButton
                title={t("mobileDiscovery.renameSearch")}
                label={t("mobileDiscovery.searchAction", { action: t("mobileDiscovery.renameSearch"), name: search.name })}
                onPress={() => prompt(search)}
              />
              <DiscoveryButton
                title={t("search.deleteSaved")}
                label={t("mobileDiscovery.searchAction", { action: t("search.deleteSaved"), name: search.name })}
                onPress={() =>
                  Alert.alert(t("search.deleteSaved"), search.name, [
                    { text: t("common.cancel"), style: "cancel" },
                    { text: t("common.delete"), style: "destructive", onPress: () => write({ type: "delete", search }) },
                  ])
                }
              />
              {index > 0 && (
                <DiscoveryButton
                  disabled={offline}
                  title={t("mobileDiscovery.moveSearchUp")}
                  label={t("mobileDiscovery.searchAction", { action: t("mobileDiscovery.moveSearchUp"), name: search.name })}
                  onPress={() => move(index, index - 1)}
                />
              )}
              {index < searches.length - 1 && (
                <DiscoveryButton
                  disabled={offline}
                  title={t("mobileDiscovery.moveSearchDown")}
                  label={t("mobileDiscovery.searchAction", { action: t("mobileDiscovery.moveSearchDown"), name: search.name })}
                  onPress={() => move(index, index + 1)}
                />
              )}
            </View>
          ))}
        </View>
      )}
    </View>
  );
}
