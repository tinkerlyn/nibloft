import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { AccessibilityInfo, Pressable, ScrollView, StyleSheet, Text, View, type ScrollViewInstance } from "react-native";
import { NativeShellSymbol } from "../../../modules/shell";
import type { FoundItem } from "../../database/model";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, hitTarget, material, pageTypeGlyph, radius, shadow, space, typography } from "../../design/tokens";
import type { MessageKey } from "../../reuse/i18n";
import { resolvePageType } from "../../reuse/sidebar";
import type { DocumentInputHandle } from "../input/DocumentInput";
import type { InputEvent, MentionQuery } from "../input/protocol";
import { typeStyle } from "../read/Prose";
import { stillNamed, type ItemSearch } from "./items";
import { mentionChoices, rowChoices, type CommentMentions, type MentionChoice, type MentionDirectory, type MentionPages } from "./mentions";

/** What the list needs of the account: who writes, new IDs, the people and groups to offer on a page, and its database rows. */
export type MentionAccount = {
  userId: string;
  newId(): string;
  people(pageId: string): Promise<MentionDirectory>;
  /** A search for one "@" or one key. */
  items?(): ItemSearch;
};

const WIDTH = 320;
const HEIGHT = 320;
/** Between the list and the line it belongs to, and the edges it stays away from. */
const GAP = 6;
const kinds: Record<MentionChoice["kind"], MessageKey> = { person: "type.person", group: "group.badge", page: "gallery.page", row: "search.kind.row", date: "date.hint" };

/** `above` and `below`: how far the list may reach over the edges of the view, for a small one like that of a comment. */
type Room = { width: number; height: number; above?: number; below?: number };

/** Below the line of the "@" where there is room above the keyboard, else above it, as on the web. */
export function listPlace({ x, top, height, bottom }: MentionQuery, view: Room) {
  const width = Math.min(WIDTH, view.width);
  const below = Math.min(bottom, view.height) - (top + height) - GAP * 2 + (view.below ?? 0);
  const above = top - GAP * 2 + (view.above ?? 0);
  const horizontal = { width, left: Math.max(0, Math.min(x, view.width - width)) };
  return below >= Math.min(HEIGHT, above)
    ? { ...horizontal, top: top + height + GAP, maxHeight: Math.max(hitTarget.min, Math.min(HEIGHT, below)) }
    : { ...horizontal, bottom: view.height - top + GAP, maxHeight: Math.min(HEIGHT, above) };
}

type Options = { input: RefObject<DocumentInputHandle | null>; pageId: string; account?: MentionAccount; pages?: MentionPages; comment?: CommentMentions };

/**
 * The list "@" opens in the editor: people, groups, pages and dates, chosen by touch, with the arrow keys and Return, or
 * with VoiceOver. The input view says what is typed after the "@" and puts the choice in its place. It also tells of a key
 * (WEB-12) the caret is at: the list then offers the item with that key, by touch or VoiceOver alone, as the keys go on
 * writing the text. `receive` takes the
 * view's events and returns whether one was for the list; `refused`: whether a choice was just refused because the word
 * had changed.
 */
export function useMentionList({ input, pageId, account, pages, comment }: Options) {
  const { t, locale, dateOrder } = useAccountPresentation();
  const [mention, setMention] = useState<MentionQuery>();
  const [active, setActive] = useState<string>();
  const [people, setPeople] = useState<{ pageId: string; directory?: MentionDirectory }>();
  /** The "@" the list was closed for: more typed after it does not open it again. */
  const closed = useRef<number>(undefined);
  const chosen = useRef(false);
  /** The key last made a link, until it is text again: it is not offered then without being asked for. */
  const linked = useRef<string>(undefined);
  const tookBack = useRef(false);

  const id = mention?.id;
  const query = mention?.query;
  const isKey = !!mention?.key;
  const search = useRef<{ id: number; search: ItemSearch }>(undefined);
  const [found, setFound] = useState<{ id: number; query: string; rows: readonly FoundItem[] }>();
  // An answer that comes after more was typed is for a search that is over.
  useEffect(() => {
    if (id === undefined || query === undefined || !account?.items) return;
    if (search.current?.id !== id) search.current = { id, search: account.items() };
    const { search: items } = search.current;
    let live = true;
    const answer = (rows: readonly FoundItem[]) => live && setFound({ id, query, rows });
    (isKey ? items.keyed(query) : items.named(query)).then(answer, () => answer([]));
    return () => {
      live = false;
    };
  }, [id, query, isKey, account]);
  const looking = !!mention && !!account?.items && (found?.id !== id || found?.query !== query);
  const rows = useMemo(
    () => (found?.id !== id || query === undefined ? undefined : found?.query === query ? found.rows : isKey ? undefined : stillNamed(found!.rows, query)),
    [found, id, query, isKey],
  );
  const loading = people?.pageId !== pageId;
  const directory = loading ? undefined : people.directory;
  const choices = useMemo(
    () =>
      mention?.key
        ? rowChoices(rows, pageId, t("common.untitled"))
        : mention && account
        ? mentionChoices(mention.query, {
            directory,
            pages,
            rows,
            pageId,
            userId: account.userId,
            untitled: t("common.untitled"),
            now: new Date(),
            locale,
            dateOrder: dateOrder ?? undefined,
            comment,
          })
        : [],
    [mention, account, directory, pages, rows, pageId, t, locale, dateOrder, comment],
  );
  const at = Math.max(
    0,
    choices.findIndex(({ key }) => key === active),
  );

  const setOpen = useCallback((open: boolean) => void input.current?.setListOpen(open).catch(() => undefined), [input]);
  const close = useCallback(
    (id: number) => {
      closed.current = id;
      setMention((current) => (current?.id === id ? undefined : current));
      setOpen(false);
    },
    [setOpen],
  );

  // Read for each "@", and kept for use offline: the names of the last reading stay until this one is there.
  useEffect(() => {
    if (id === undefined || isKey || !account) return;
    let live = true;
    account.people(pageId).then(
      (directory) => live && setPeople({ pageId, directory }),
      () => live && setPeople((current) => (current?.pageId === pageId ? current : { pageId })),
    );
    return () => {
      live = false;
    };
  }, [id, isKey, account, pageId]);

  // Nothing is called that: a space ends the word. Nor does an "@" with a space after it begin one.
  const nothing = !choices.length;
  useEffect(() => {
    if (mention && !mention.key && (/^\s/.test(mention.query) || (nothing && !loading && !looking && /\s/.test(mention.query)))) close(mention.id);
  }, [mention, nothing, loading, looking, close]);

  useEffect(() => {
    if (id !== undefined && !isKey) setOpen(!nothing);
  }, [id, isKey, nothing, setOpen]);

  const label = useCallback(({ kind, title, reminds, spoken }: MentionChoice) => `${title}, ${spoken || t(reminds ? "date.remindHint" : kinds[kind])}`, [t]);
  // The keyboard stays in the text, so VoiceOver is told what the list offers first, and what the arrow keys reach.
  const first = choices[0] && label(choices[0]);
  const count = choices.length;
  useEffect(() => {
    if (first) AccessibilityInfo.announceForAccessibility(`${t("mobileDocumentEditor.mentions.count", { count })}. ${first}`);
  }, [first, count, t]);

  const choose = (choice: MentionChoice | undefined) => {
    if (!choice || !mention || !account) return;
    chosen.current = true;
    if (mention.key) linked.current = mention.query;
    void input.current?.insertInline(mention.id, JSON.stringify(choice.node(account.newId))).catch(() => undefined);
    close(mention.id);
  };

  const receive = (event: InputEvent): boolean => {
    if (event.type === "mention") {
      const next = event.mention;
      if (next?.query !== mention?.query || next?.id !== mention?.id) setActive(undefined);
      // Undo or Backspace made the link text again, and it stays so, unless the person comes back to it.
      if (next?.key && tookBack.current && next.query === linked.current) {
        closed.current = next.id;
        linked.current = undefined;
      }
      setMention(next && next.id !== closed.current ? next : undefined);
      return true;
    }
    if (event.type === "listKey") {
      if (event.key === "choose") choose(choices[at]);
      else if (event.key === "close") {
        if (mention) close(mention.id);
      } else if (choices.length) {
        const next = choices[(at + (event.key === "down" ? 1 : choices.length - 1)) % choices.length]!;
        setActive(next.key);
        AccessibilityInfo.announceForAccessibility(label(next));
      }
      return true;
    }
    if (event.type === "edits") {
      if (!event.edits.some(({ edit }) => edit.type === "insertInline")) chosen.current = false;
      const last = event.edits.at(-1)?.edit.type;
      tookBack.current = last === "undo" || last === "delete";
    }
    return false;
  };
  /** Whether a refused edit was the choice just made. */
  const refused = () => {
    const was = chosen.current;
    chosen.current = false;
    return was;
  };

  const shown = mention && !mention.key && !loading && !looking && nothing && /^\S/.test(mention.query);
  return {
    receive,
    refused,
    list: mention && (choices.length > 0 || shown) ? { mention, choices, active: choices[at]?.key, label, choose, close: () => close(mention.id) } : undefined,
  };
}

type ListProps = NonNullable<ReturnType<typeof useMentionList>["list"]> & { view: Room; pages?: MentionPages };

export function MentionList({ mention, choices, active, label, choose, close, view, pages }: ListProps) {
  const { t, scheme } = useAccountPresentation();
  const scroll = useRef<ScrollViewInstance>(null);
  const index = choices.findIndex(({ key }) => key === active);
  const place = listPlace(mention, view);
  const [row, setRow] = useState<number>(hitTarget.min);
  const rows = Math.max(1, Math.floor(place.maxHeight / row));
  // The entry the arrow keys reach stays in sight.
  useEffect(() => scroll.current?.scrollTo({ y: Math.max(0, index - rows + 1) * row, animated: false }), [index, rows, row]);
  const secondary = colors.labelSecondary[scheme];
  const symbol = (choice: MentionChoice) => {
    if (choice.kind === "person") return "person";
    if (choice.kind === "group") return "person.2";
    if (choice.kind === "date") return choice.reminds ? "bell" : "calendar";
    const page = choice.pageId === undefined ? undefined : pages?.get(choice.pageId);
    const type = choice.kind === "row" ? resolvePageType("row", choice.pageType ?? null) : page?.kind === "database" ? "database" : resolvePageType(page?.kind ?? "page", page?.pageType ?? null);
    return (pageTypeGlyph[type as keyof typeof pageTypeGlyph] ?? pageTypeGlyph.unknown).sfSymbol;
  };
  return (
    <View
      style={[styles.list, place, { backgroundColor: material.chrome.fallbackFill[scheme], borderColor: material.chrome.fallbackBorder[scheme] }]}
      accessibilityLabel={t("mobileDocumentEditor.mentions")}
      onAccessibilityEscape={close}
    >
      {choices.length ? (
        <ScrollView ref={scroll} keyboardShouldPersistTaps="always">
          {choices.map((choice) => (
            <Pressable
              key={choice.key}
              accessibilityRole="button"
              accessibilityLabel={label(choice)}
              accessibilityState={{ selected: choice.key === active }}
              style={({ pressed }) => [styles.row, (pressed || choice.key === active) && { backgroundColor: colors.fillSecondary[scheme] }]}
              onPress={() => choose(choice)}
              onLayout={({ nativeEvent }) => setRow(nativeEvent.layout.height)}
            >
              <NativeShellSymbol name={symbol(choice)} color={secondary} style={styles.symbol} />
              <Text numberOfLines={1} style={[styles.title, typeStyle(typography.sidebarRow), { color: colors.labelPrimary[scheme] }]}>
                {choice.title}
              </Text>
              <Text numberOfLines={1} style={[styles.hint, typeStyle(typography.cardMeta), { color: secondary }]}>
                {choice.hint || t(choice.reminds ? "date.remindHint" : kinds[choice.kind])}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : (
        <Text style={[styles.none, typeStyle(typography.sidebarRow), { color: secondary }]}>{t("search.noResults")}</Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  list: {
    position: "absolute",
    borderRadius: radius.card,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "visible",
    shadowColor: shadow.floating.color,
    shadowOpacity: shadow.floating.opacity,
    shadowRadius: shadow.floating.radius,
    shadowOffset: { width: 0, height: shadow.floating.offsetY },
  },
  row: { minHeight: hitTarget.min, flexDirection: "row", alignItems: "center", gap: space[2], paddingHorizontal: space[3], borderRadius: radius.card },
  symbol: { width: 18, height: 18 },
  title: { flex: 1 },
  hint: { maxWidth: "50%" },
  none: { padding: space[3] },
});
