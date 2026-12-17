import { librarySpaces, selectLibraryPages, type LibraryKind, type LibrarySort } from "../reuse/discovery";
import { usePageInsetStyle } from "../shell/GutterFrame";
import { intlLocale } from "../reuse/i18n";
import { groupLibrarySpaces } from "./spaces";
import { useDeferredValue, useMemo, useState } from "react";
import { FlatList, useWindowDimensions, View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { colors } from "../design/tokens";
import { DiscoveryField, DiscoveryPicker, DiscoveryRow, DiscoveryText, discoveryStyles } from "./DiscoveryViews";
import type { DiscoveryPage, DiscoveryReplica } from "./replica";
import { discoveryEmptyMessage, readLibrary, useDiscovery } from "./useDiscovery";

const empty: DiscoveryPage[] = [];

export function LibraryScreen({ source, open }: { source?: DiscoveryReplica; open(id: string): void }) {
  const inset = usePageInsetStyle();
  const { dateOrder, locale, scheme, t } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const [width, setWidth] = useState(0);
  const result = useDiscovery(source, readLibrary, "catalog");
  const pages = result?.data?.pages ?? empty;
  const [query, setQuery] = useState("");
  const deferred = useDeferredValue(query);
  const [kind, setKind] = useState<LibraryKind>("all");
  const [space, setSpace] = useState("all");
  const [chosenSort, setSort] = useState<LibrarySort>();
  const metadata = result?.data?.status === "ready" && result.data.metadata;
  const authorColumn = metadata && width >= 580 * fontScale;
  const sort = chosenSort && (chosenSort !== "updated" || metadata) ? chosenSort : metadata ? "updated" : "title";
  const unknown = t("mobileDiscovery.sharedSpace");
  const account = t("workspace.account");
  const untitled = t("common.untitled");
  const byId = useMemo(() => new Map(pages.map((page) => [page.id, page])), [pages]);
  const filterPages = useMemo(() => groupLibrarySpaces(pages), [pages]);
  const spaces = useMemo(() => librarySpaces(filterPages, (page) => (page.workspaceKind === "account" ? account : unknown)), [filterPages, account, unknown]);
  const scope = spaces.some(([id]) => id === space) ? space : "all";
  const shown = useMemo(
    () => selectLibraryPages(filterPages, { query: deferred, sort, kind, space: scope }, (title) => title.trim() || untitled, intlLocale(locale)),
    [deferred, kind, locale, filterPages, scope, sort, untitled],
  );
  const date = useMemo(() => new Intl.DateTimeFormat(intlLocale(locale, dateOrder), { dateStyle: "medium" }), [dateOrder, locale]);

  function label(page: DiscoveryPage) {
    const ancestors: string[] = [];
    let parent = page.parentId ? byId.get(page.parentId) : undefined;
    while (parent && ancestors.length < 50) {
      ancestors.push(parent.title.trim() || untitled);
      parent = parent.parentId ? byId.get(parent.parentId) : undefined;
    }
    return [page.workspaceName ?? (page.workspaceKind === "account" ? account : unknown), ...ancestors.reverse()].join(" / ");
  }

  return (
    <FlatList
      onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
      style={{ flex: 1, backgroundColor: colors.background[scheme] }}
      contentContainerStyle={[discoveryStyles.page, inset]}
      data={shown}
      keyExtractor={({ id }) => id}
      initialNumToRender={12}
      maxToRenderPerBatch={12}
      keyboardShouldPersistTaps="handled"
      ListHeaderComponent={
        <View style={discoveryStyles.group}>
          <DiscoveryText heading>{t("library.title")}</DiscoveryText>
          {result?.data?.status === "ready" && <DiscoveryText>{t("library.count", { count: pages.length })}</DiscoveryText>}
          <DiscoveryField label={t("library.search")} onChange={setQuery} />
          <View style={discoveryStyles.actions}>
            <DiscoveryPicker<LibraryKind>
              label={t("library.kind")}
              options={[
                ["all", t("library.allKinds")],
                ["page", t("library.pages")],
                ["database", t("library.databases")],
              ]}
              value={kind}
              onChange={setKind}
            />
            {spaces.length > 1 && (
              <DiscoveryPicker label={t("library.space")} options={[["all", t("library.allSpaces")], ...spaces]} value={scope} onChange={setSpace} />
            )}
            <DiscoveryPicker<LibrarySort>
              label={t("library.sort")}
              options={[
                ...(metadata ? [["updated", t("library.sortUpdated")] as const] : []),
                ["title", t("library.sortTitle")],
                ["created", t("library.sortCreated")],
              ]}
              value={sort}
              onChange={setSort}
            />
          </View>
        </View>
      }
      ListEmptyComponent={<DiscoveryText>{t(discoveryEmptyMessage(!!source, result, "library.none"))}</DiscoveryText>}
      renderItem={({ item }) => (
        <DiscoveryRow
          page={item}
          column={authorColumn ? { value: item.createdByName ?? "—", label: t("mobileDiscovery.author", { name: item.createdByName ?? "—" }) } : undefined}
          onPress={() => open(item.id)}
          details={[
            label(item),
            ...(metadata && !authorColumn ? [t("mobileDiscovery.author", { name: item.createdByName ?? "—" })] : []),
            ...((sort === "created" ? item.createdAt : sort === "updated" ? item.updatedAt : null)
              ? [date.format(new Date((sort === "created" ? item.createdAt : item.updatedAt)!))]
              : []),
          ]}
        />
      )}
    />
  );
}
