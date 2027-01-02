import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, FlatList, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { NativeShellSymbol } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { PickingSheet } from "../database/links/PickingSheet";
import { Action, Field, Note, styles } from "../database/view-config/controls";
import { colors, hitTarget, radius, space } from "../design/tokens";
import { normalizeHref, WEB_LINK_URL_MAX } from "../reuse/pageLinks";
import { nativePageId } from "../sync/native";
import { useLinks, type Links } from "./host";
import { pageLinkName, PageMark, webLinkName } from "./LinkGroups";
import type { ShownPage } from "./replica";

export type LinkKindChoice = "page" | "web";

const nameOf = { page: "links.pageAdd", web: "links.webAdd" } as const;

/** "Add link" of a page: another page, or the address of a web link. Works without a connection too. */
export function AddLinkSheet({ pageId, links, first, close }: { pageId: string; links: Links; first?: LinkKindChoice; close: () => void }) {
  const { t } = useAccountPresentation();
  const [kind, setKind] = useState(first);
  return (
    <PickingSheet
      heading={t(kind ? nameOf[kind] : "links.addLink")}
      back={kind && !first ? () => setKind(undefined) : undefined}
      close={close}
      dismiss="common.cancel"
      tall={!!kind}
    >
      {() =>
        kind === "web" ? (
          <WebLinkForm pageId={pageId} links={links} close={close} />
        ) : kind === "page" ? (
          <PageLinkForm pageId={pageId} links={links} close={close} />
        ) : (
          <ScrollView contentContainerStyle={own.list}>
            <KindRow kind="page" choose={setKind} />
            <KindRow kind="web" choose={setKind} />
          </ScrollView>
        )
      }
    </PickingSheet>
  );
}

/** The same, from the page's menu, where no section holds its lists yet. */
export function PageAddLinkSheet({ pageId, first, close }: { pageId: string; first: LinkKindChoice; close: () => void }) {
  const links = useLinks(pageId);
  return links ? <AddLinkSheet pageId={pageId} links={links} first={first} close={close} /> : null;
}

export function KindRow({ kind, choose }: { kind: LinkKindChoice; choose: (kind: LinkKindChoice) => void }) {
  const { t, scheme } = useAccountPresentation();
  const label = t(kind === "page" ? "links.page" : "links.web");
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={() => choose(kind)}
      style={({ pressed }) => [own.row, { borderColor: colors.separator[scheme] }, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
    >
      <NativeShellSymbol name={kind === "page" ? "doc.text" : "globe"} color={colors.labelSecondary[scheme]} style={own.symbol} />
      <Text style={[own.name, { color: colors.labelPrimary[scheme] }]}>{label}</Text>
      <NativeShellSymbol name="chevron.right" color={colors.labelTertiary[scheme]} style={own.chevron} />
    </Pressable>
  );
}

type FormProps = { pageId: string; links: Links; close: () => void };

/** The address of a new web link: "example.com" is enough. Its title comes by itself after it has reached the server. */
export function WebLinkForm({ pageId, links, close }: FormProps) {
  const { t } = useAccountPresentation();
  const [text, setText] = useState("");
  const [error, setError] = useState<string>();
  const busy = useRef(false);
  const add = () => {
    if (busy.current) return;
    const url = normalizeHref(text);
    if (!url || !/^https?:/i.test(url) || url.length > WEB_LINK_URL_MAX) return setError(t("link.invalid"));
    busy.current = true;
    links.change({ type: "webLink.add", payload: { id: pageId, linkId: nativePageId(), url } }).then(
      () => {
        AccessibilityInfo.announceForAccessibility(t("links.linked", { name: webLinkName({ title: null, url }), kind: t("links.web") }));
        close();
      },
      () => {
        busy.current = false;
        setError(t("mobileSidebar.editFailed"));
      },
    );
  };
  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Field
        label={t("link.urlPlaceholder")}
        placeholder={t("link.urlPlaceholder")}
        value={text}
        onChangeText={(value) => {
          setText(value);
          setError(undefined);
        }}
        autoFocus
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        returnKeyType="done"
        maxLength={WEB_LINK_URL_MAX}
        submitBehavior="submit"
        onSubmitEditing={add}
      />
      {error && <Note alert>{error}</Note>}
      <Action label={t("common.add")} disabled={!text.trim()} press={add} />
    </ScrollView>
  );
}

const resultsAfter = 150;

/**
 * Finds a page to add by its title or key, among those this iPad knows of: the search of the app, so also without a
 * connection. Neither the page itself, Home, nor one that is linked with it already.
 */
export function PageLinkForm({ pageId, links, close }: FormProps) {
  const { t, scheme } = useAccountPresentation();
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<{ query: string; pages: ShownPage[] }>();
  const [error, setError] = useState<string>();
  const busy = useRef(false);
  const { search } = links;
  const text = query.trim();
  useEffect(() => {
    if (!text) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void search(text, controller.signal).then(
        (hits) => {
          if (controller.signal.aborted) return;
          setFound({
            query: text,
            pages: hits.flatMap((hit) =>
              hit.file
                ? []
                : [{ id: hit.id, title: hit.title, icon: hit.icon, kind: hit.kind, pageType: hit.pageType ?? null, databaseId: hit.databaseId, ...(hit.key && { item: { key: hit.key } }) }],
            ),
          });
        },
        () => !controller.signal.aborted && setFound({ query: text, pages: [] }),
      );
    }, resultsAfter);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [search, text]);
  const taken = new Set([pageId, links.home, ...(links.shown?.links ?? []).map(({ id }) => id), ...(links.shown?.linkedFrom ?? []).map(({ id }) => id)]);
  const pages = text && found ? found.pages.filter(({ id }, index, all) => !taken.has(id) && all.findIndex((other) => other.id === id) === index) : [];
  const current = found?.query === text;
  const take = ({ databaseId: _, ...target }: ShownPage) => {
    if (busy.current) return;
    busy.current = true;
    links.change({ type: "pageLink.add", payload: { id: pageId, targetId: target.id }, target }).then(
      () => {
        AccessibilityInfo.announceForAccessibility(t("links.linked", { name: pageLinkName(target, t("common.untitled")), kind: t("links.page") }));
        close();
      },
      () => {
        busy.current = false;
        setError(t("mobileSidebar.editFailed"));
      },
    );
  };
  return (
    <View style={styles.sheet}>
      <View style={own.field}>
        <Field
          label={t("button.searchPage")}
          placeholder={t("button.searchPage")}
          bare
          value={query}
          onChangeText={setQuery}
          autoFocus
          autoCorrect={false}
          maxLength={200}
          returnKeyType="done"
          submitBehavior="submit"
          // Of several, nobody has chosen one yet.
          onSubmitEditing={() => current && pages.length === 1 && take(pages[0]!)}
        />
        {error && <Note alert>{error}</Note>}
      </View>
      <FlatList
        data={pages}
        keyExtractor={({ id }) => id}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={own.list}
        ListEmptyComponent={text && current ? <Note>{t("search.noResults")}</Note> : undefined}
        renderItem={({ item }) => (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={pageLinkName(item, t("common.untitled"))}
            onPress={() => take(item)}
            style={({ pressed }) => [own.row, { borderColor: colors.separator[scheme] }, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
          >
            <PageMark page={item} />
            <Text style={[own.name, { color: colors.labelPrimary[scheme] }]}>{pageLinkName(item, t("common.untitled"))}</Text>
          </Pressable>
        )}
      />
    </View>
  );
}

const own = StyleSheet.create({
  list: { paddingHorizontal: space[3], paddingBottom: space[3] },
  field: { paddingHorizontal: space[3], paddingBottom: space[2], gap: space[2] },
  row: {
    minHeight: hitTarget.min,
    flexDirection: "row",
    alignItems: "center",
    gap: space[2],
    paddingVertical: space[2],
    paddingHorizontal: space[1],
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.row,
  },
  symbol: { width: 18, height: 18 },
  chevron: { width: 12, height: 12 },
  name: { flex: 1 },
});
