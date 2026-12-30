import { createContext, memo, useContext, type ReactNode } from "react";
import { Alert, Linking, StyleSheet, Text, type TextStyle } from "react-native";
import { colors, blockColor as blockColorTokens, optionChip, tw, typography, type Scheme } from "../../design/tokens";
import { formatMentionDate } from "../../reuse/tasks";
import { displayHref } from "../../reuse/content";
import { statusGroupOf, type SelectOption, type StatusGroup } from "../../reuse/database";
import type { tIn } from "../../reuse/i18n";
import { documentPlugin } from "../../plugins/fallback/document";
import type { PluginCatalog } from "../../plugins/fallback/catalog";
import type { cardPreviews } from "./cardPreview";
import { itemSpoken, linkTarget, pageLinkLabel, type LinkTarget, type PageItems, type PageTitles, type Prose, type Span } from "./model";

export type Translate = (key: Parameters<typeof tIn>[1], values?: Parameters<typeof tIn>[2]) => string;

/** What every block of one reader shares: appearance, language, the page and the ways out of it. */
export type Reader = {
  scheme: Scheme;
  t: Translate;
  locale: Parameters<typeof formatMentionDate>[2];
  dateOrder?: Parameters<typeof formatMentionDate>[3];
  pageId: string;
  /** What this iPad calls a page: a Document names the pages it links to by their IDs alone. */
  pageTitle?: PageTitles;
  /** The key and status of an item a link leads to. */
  pageItem?: PageItems;
  /** Opens a page of this account in the same pane, at a block of it if one is named. Absent where no shell can navigate. */
  openPage?: (pageId: string, block?: string) => void;
  /** Opens an item by the address with its key (/item/WEB-12). Absent where no shell can navigate. */
  openItem?: (href: string) => void;
  /** Shows a block of this page, by its key: an entry of the contents block. Absent where the page itself is not shown. */
  showBlock?: (key: string) => void;
  /** File paths of the downloaded images of this page, by attachment ID; null when known missing. */
  images: ReadonlyMap<string, string | null>;
  previews?: ReturnType<typeof cardPreviews>;
  plugins?: PluginCatalog;
};

export const ReaderContext = createContext<Reader | null>(null);

export function useReader() {
  const reader = useContext(ReaderContext);
  if (!reader) throw new Error("A Document block must be inside a DocumentReader.");
  return reader;
}

/** Text style inherited by the prose inside a block: a quote's colour, a checked to-do's strike. */
export type Inherited = { color?: string; strike?: boolean; size?: TextStyle };
export const InheritedContext = createContext<Inherited>({});

export type TypeToken = { size: number; lineHeight: number; weight: string; textStyle: string };

export function typeStyle(token: TypeToken): TextStyle {
  return { fontSize: token.size, lineHeight: token.lineHeight, fontWeight: token.weight as TextStyle["fontWeight"] };
}

/** Only what is an address of this server is more than an address: the chip shows the whole of any other. */
const chipTarget = (href: string): LinkTarget => {
  const target = linkTarget(href);
  return target && (href.startsWith("/") || target.kind === "item") ? target : { kind: "web", href };
};

export function openLink(target: LinkTarget, reader: Reader) {
  if (target.kind === "page") {
    if (target.block) reader.openPage?.(target.pageId, target.block);
    else reader.openPage?.(target.pageId);
    return;
  }
  if (target.kind === "item" && (reader.openItem || target.href.startsWith("/"))) return reader.openItem?.(target.href);
  void Linking.openURL(target.href).catch(() => Alert.alert(reader.t("mobileSidebar.loadFailed")));
}

/** For a held link: it shows Copy, and without this React Native would also open the link when the finger lifts. */
const held = () => undefined;

const mono = "Menlo";
/** Web: apps/web/src/index.css `.user-mention { text-blue-700 }` (Tailwind blue-700; not in the iPad palette yet). */
const mentionBlue = "#1d4ed8";

function decoration(underline: boolean, strike: boolean): TextStyle["textDecorationLine"] {
  return underline && strike ? "underline line-through" : underline ? "underline" : strike ? "line-through" : "none";
}

const statusSign: Record<StatusGroup, string> = { backlog: "◌", todo: "○", in_progress: "◐", done: "●", cancelled: "✕" };

/** The status of a linked item, small and in its colour, after the title. */
function ItemStatus({ status, scheme }: { status: SelectOption; scheme: Scheme }) {
  // Without the chip's fill: behind a piece of a line of text it would be a square block as tall as the line.
  const color = optionChip[status.color].label[scheme];
  return <Text style={[styles.status, { color }]}>{`  ${statusSign[statusGroupOf(status)]}\u00a0${status.name}`}</Text>;
}

function spanText(span: Span, reader: Reader, key: number, inherited: Inherited): ReactNode {
  const { scheme } = reader;
  switch (span.kind) {
    case "break":
      return "\n";
    case "text": {
      const style: { -readonly [K in keyof TextStyle]: TextStyle[K] } = {};
      if (span.bold) style.fontWeight = "700";
      if (span.italic) style.fontStyle = "italic";
      if (span.color) style.color = blockColorTokens[span.color].text[scheme];
      if (span.highlight) style.backgroundColor = blockColorTokens[span.highlight].background[scheme];
      if (span.code) {
        style.fontFamily = mono;
        style.fontSize = Math.round(typography.contentBody.size * 0.9);
        style.color = span.color ? style.color : colors.inlineCode[scheme];
        style.backgroundColor = span.highlight ? style.backgroundColor : colors.fillSecondary[scheme];
      }
      const link = span.link;
      if (link) {
        style.color = span.color ? style.color : colors.tint[scheme];
        style.textDecorationColor = colors.linkUnderline[scheme];
      }
      const line = decoration(!!span.underline || !!link, !!span.strike || !!inherited.strike);
      if (line !== "none") style.textDecorationLine = line;
      return (
        <Text
          key={key}
          style={style}
          {...(link ? { accessibilityRole: "link" as const, onPress: () => openLink(link, reader), onLongPress: held, suppressHighlighting: false } : {})}
        >
          {span.text}
        </Text>
      );
    }
    case "page": {
      const pageId = span.pageId;
      const title = pageLinkLabel(span, reader.pageTitle, reader.t);
      const item = pageId && typeof reader.pageTitle?.(pageId) === "string" ? reader.pageItem?.(pageId) : undefined;
      return (
        <Text
          key={key}
          accessibilityRole="link"
          onPress={pageId && reader.openPage ? () => reader.openPage!(pageId) : undefined}
          onLongPress={held}
          accessibilityLabel={item && itemSpoken(item, title)}
          style={[styles.page, { textDecorationColor: colors.separatorStrong[scheme] }]}
        >
          {item ? (
            <>
              <Text style={{ color: colors.labelSecondary[scheme] }}>{item.key}</Text>
              {` ${title}`}
              {item.status && <ItemStatus status={item.status} scheme={scheme} />}
            </>
          ) : (
            title
          )}
        </Text>
      );
    }
    case "user":
      return (
        <Text key={key} style={[styles.user, { color: scheme === "dark" ? tw.blue300 : mentionBlue }]}>
          @{span.name}
        </Text>
      );
    case "date": {
      let label: string;
      try {
        label = formatMentionDate(span.date, new Date(), reader.locale, reader.dateOrder);
      } catch {
        label = span.date;
      }
      return (
        <Text key={key} style={{ color: span.reminder ? colors.tint[scheme] : colors.labelSecondary[scheme] }}>
          {span.reminder ? label : "@" + label}
        </Text>
      );
    }
    case "chip": {
      const href = span.href;
      return (
        <Text
          key={key}
          accessibilityRole="link"
          onPress={() => openLink(chipTarget(href), reader)}
          onLongPress={held}
          style={[styles.chip, { color: colors.labelPrimary[scheme], backgroundColor: colors.fillSecondary[scheme] }]}
        >
          {" " + (span.title || displayHref(href)) + " "}
        </Text>
      );
    }
    case "math":
      return (
        <Text key={key} style={[styles.math, { color: colors.labelPrimary[scheme] }]}>
          {span.latex}
        </Text>
      );
    case "unknown": {
      const plugin = documentPlugin(span.name, reader.plugins);
      return (
        <Text key={key} style={{ color: colors.labelSecondary[scheme] }}>
          {span.text || plugin?.name || span.name}
        </Text>
      );
    }
  }
}

/** The plugins whose marks or inline nodes a block holds: they show as a placeholder after it, as before. */
export function prosePlugins(prose: Prose, plugins: PluginCatalog | undefined): string[] {
  const names = new Set<string>();
  for (const span of prose.spans) {
    if (span.kind === "unknown") {
      const plugin = documentPlugin(span.name, plugins);
      if (plugin) names.add(plugin.name);
    } else if (span.kind === "text") {
      for (const mark of span.unknownMarks ?? []) {
        const plugin = documentPlugin(mark, plugins);
        if (plugin) names.add(plugin.name);
      }
    }
  }
  return [...names];
}

type ProseProps = {
  prose: Prose;
  token: TypeToken;
  header?: boolean;
  style?: TextStyle;
  /** The VoiceOver label, when the text alone is not enough (a to-do's state is given by its row). */
  label?: string;
};

/** One block of inline content as one selectable text, so a long press copies it. */
export const ProseText = memo(function ProseText({ prose, token, header, style }: ProseProps) {
  const reader = useReader();
  const inherited = useContext(InheritedContext);
  const { scheme } = reader;
  const color = prose.color ? blockColorTokens[prose.color].text[scheme] : (inherited.color ?? colors.labelPrimary[scheme]);
  const spans = prose.spans.map((span, index) => spanText(span, reader, index, inherited));
  return (
    <Text
      selectable
      accessibilityRole={header ? "header" : undefined}
      dynamicTypeRamp={token.textStyle as never}
      style={[
        typeStyle(token),
        { color },
        inherited.strike && { textDecorationLine: "line-through", textDecorationColor: color },
        prose.align && { textAlign: prose.align },
        prose.background && { backgroundColor: blockColorTokens[prose.background].background[scheme] },
        style,
      ]}
    >
      {/* An empty line keeps its height, as on the web. */}
      {spans.length ? spans : "​"}
    </Text>
  );
});

const styles = StyleSheet.create({
  page: { fontWeight: "500", textDecorationLine: "underline" },
  status: { fontWeight: "400", fontSize: Math.round(typography.contentBody.size * 0.75), textDecorationLine: "none" },
  user: { fontWeight: "500" },
  chip: { fontWeight: "500" },
  math: { fontFamily: mono },
});
