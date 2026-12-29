import { useEffect, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo, ActivityIndicator, Alert, Keyboard, Linking, Pressable, StyleSheet, Text, View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { connection } from "../connection/runtime";
import { accountKey, type AccountIdentity } from "../connection/types";
import { Sheet } from "../design/Sheet";
import { colors, hitTarget, layout, radius, shadow, space, typography } from "../design/tokens";
import { emojiIcon } from "../icons/display";
import { spokenKey } from "../reuse/database";
import { findItems, itemKeyOf, itemsOnServer, ofCopy, onServer, type ItemMatch } from "./itemLinks";
import type { SearchHit } from "./query";

type Options = {
  identity: AccountIdentity;
  engine?: { itemsByKey(key: string): Promise<SearchHit[]> };
  offline: boolean;
  /** Whether the server lets devices ask it for a key. */
  supported: boolean;
  /** The names of the spaces, if the person has more than one. */
  spaces: ReadonlyMap<string, string>;
  /** Names what the person is looking at. An item that is found after it has changed no longer opens. */
  place: string;
  open(match: ItemMatch): void;
};

/** An answer that takes longer than this shows that the app is looking for the item. */
export const noticeDelay = 500;

/**
 * Opens an address with the key of an item (/item/WEB-12), like the web's page of that address: the item, a choice where two
 * databases use the same key, or "not found", which says the same of an item that never was and one this person can't read. A slow server is waited for
 * until the person cancels, opens another address or goes elsewhere.
 */
export function useItemLinks(options: Options): { openItem(href: string): void; sheet: ReactNode } {
  const { t, scheme } = useAccountPresentation();
  const latest = useRef(options);
  const translate = useRef(t);
  useEffect(() => {
    latest.current = options;
    translate.current = t;
  });
  const [choice, setChoice] = useState<{ key: string; matches: ItemMatch[] }>();
  // The search for the address opened last: only that one goes anywhere.
  const search = useRef<AbortController>(undefined);
  const [looking, setLooking] = useState<{ key: string; /** The height of the keyboard, which would cover the notice. */ above: number }>();
  const [stop] = useState(() => () => {
    search.current?.abort();
    search.current = undefined;
    setLooking(undefined);
  });
  const account = accountKey(options.identity);
  useEffect(() => stop, [account, options.place, stop]);
  useEffect(() => () => setChoice(undefined), [account]);
  const [openItem] = useState(() => (href: string) => {
    const { identity, engine, offline, supported } = latest.current;
    const key = itemKeyOf(href);
    if (key === undefined || !onServer(href, identity.issuer)) return void (/^https?:/i.test(href) && Linking.openURL(href).catch(() => undefined));
    stop();
    const controller = new AbortController();
    search.current = controller;
    const notice = setTimeout(() => {
      if (search.current !== controller) return;
      setLooking({ key: key.toUpperCase(), above: Keyboard.metrics()?.height ?? 0 });
      AccessibilityInfo.announceForAccessibility(translate.current("mobileItem.looking", { key: key.toUpperCase() }));
    }, noticeDelay);
    void findItems(key, {
      controller,
      here: async (wanted) => ((await engine?.itemsByKey(wanted)) ?? []).map(ofCopy),
      ask: offline || !supported ? undefined : (wanted, signal) => itemsOnServer(connection, identity, wanted, signal),
    })
      .catch(() => ({ matches: [], partial: true as const }))
      .then(({ matches, partial }) => {
        clearTimeout(notice);
        if (search.current !== controller) return;
        stop();
        const [first, ...others] = matches;
        if (!first) return Alert.alert(translate.current("page.notFound"), translate.current(partial ? "mobileItem.notOnDevice" : "page.notFoundHelp"));
        if (others.length) return setChoice({ key: key.toUpperCase(), matches });
        latest.current.open(first);
      });
  });

  const primary = { color: colors.labelPrimary[scheme] };
  const secondary = { color: colors.labelSecondary[scheme] };
  const close = () => setChoice(undefined);
  const notice = looking && (
    <View pointerEvents="box-none" style={[styles.notice, { bottom: layout.toast.bottomInset + looking.above }]}>
      <View style={[styles.looking, { backgroundColor: colors.background[scheme], borderColor: colors.separator[scheme] }]}>
        <ActivityIndicator />
        <Text style={[styles.lookingText, primary]}>{t("mobileItem.looking", { key: looking.key })}</Text>
        <Pressable accessibilityRole="button" style={styles.cancel} onPress={stop}>
          <Text style={{ color: colors.tint[scheme], fontSize: typography.button.size }}>{t("common.cancel")}</Text>
        </Pressable>
      </View>
    </View>
  );
  const sheet = choice && (
    <Sheet scheme={scheme} title={t("page.severalKeys", { key: choice.key })} cancelLabel={t("common.close")} leading="close" onCancel={close}>
      <Text style={[styles.help, secondary]}>{t("page.severalKeysHelp")}</Text>
      {choice.matches.map((match) => {
        const title = match.title || t("common.untitled");
        const place = [match.workspaceId && options.spaces.get(match.workspaceId), ...match.path.map((part) => part || t("common.untitled"))]
          .filter(Boolean)
          .join(" / ");
        return (
          <Pressable
            key={match.id}
            accessibilityRole="button"
            accessibilityLabel={[spokenKey(match.shown), title, place].filter(Boolean).join(", ")}
            style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
            onPress={() => {
              close();
              options.open(match);
            }}
          >
            {!!emojiIcon(match.icon) && <Text style={styles.icon}>{match.icon}</Text>}
            <View style={styles.details}>
              <Text style={[styles.title, primary]}>
                <Text style={[styles.key, secondary]}>{match.shown + "  "}</Text>
                {title}
              </Text>
              {!!place && <Text style={[styles.place, secondary]}>{place}</Text>}
            </View>
          </Pressable>
        );
      })}
    </Sheet>
  );
  return {
    openItem,
    sheet: (
      <>
        {notice}
        {sheet}
      </>
    ),
  };
}

const styles = StyleSheet.create({
  notice: { position: "absolute", left: space[4], right: space[4], alignItems: "center" },
  looking: {
    maxWidth: layout.toast.maxWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: space[2],
    paddingLeft: space[4],
    paddingRight: space[2],
    borderRadius: radius.popover,
    borderWidth: StyleSheet.hairlineWidth,
    shadowColor: shadow.floating.color,
    shadowOpacity: shadow.floating.opacity,
    shadowRadius: shadow.floating.radius,
    shadowOffset: { width: 0, height: shadow.floating.offsetY },
  },
  lookingText: { flexShrink: 1, paddingVertical: space[2], fontSize: typography.contentBody.size },
  cancel: { minHeight: hitTarget.min, minWidth: hitTarget.min, alignItems: "center", justifyContent: "center", paddingHorizontal: space[2] },
  help: { fontSize: typography.stateMessage.size, marginBottom: space[2] },
  row: { minHeight: hitTarget.min, flexDirection: "row", gap: space[2], padding: space[2], borderRadius: radius.row },
  icon: { fontSize: 17 },
  details: { flex: 1, gap: space[1] },
  title: { fontSize: typography.stateMessage.size, fontWeight: "500" },
  key: { fontWeight: "400", fontVariant: ["tabular-nums"] },
  place: { fontSize: typography.sidebarSection.size },
});
