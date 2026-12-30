import { memo, useContext, useState, type ReactNode } from "react";
import { Image, Pressable, ScrollView, StyleSheet, Text, View, type LayoutChangeEvent, type ViewStyle } from "react-native";
import { annotationColor, blockColor as blockColorTokens, colors, hitTarget, radius, space, tw, typography, type AnnotationColor } from "../../design/tokens";
import { PluginBlock } from "../../plugins/fallback/PluginDocument";
import { BrowserHandoff } from "../../plugins/fallback/BrowserHandoff";
import { documentPlugin } from "../../plugins/fallback/document";
import { ExternalImage } from "./ExternalImage";
import { InheritedContext, openLink, ProseText, prosePlugins, typeStyle, useReader, type Reader, type TypeToken } from "./Prose";
import { codeLanguageLabel, linkTarget, listMarker, pageLinkLabel, pathOf, proseText, type ListItem, type ReadBlock } from "./model";
import { Spot, useJumpInto } from "./reveal";
import { itemKeyOf } from "../../search/itemLinks";
import { blockSpace, headingGap, itemSpace } from "./spacing";

const headingTokens: Record<1 | 2 | 3, TypeToken> = { 1: typography.heading1, 2: typography.heading2, 3: typography.heading3 };
const body = typography.contentBody;
const mono = "Menlo";

/** Space above a block that follows another one, more above headings. */
export function blockGap(block: ReadBlock) {
  if (block.kind === "heading") return headingGap[block.level];
  if (block.kind === "toggle" && block.level) return headingGap[block.level] - blockSpace;
  return blockSpace;
}

/** The blocks of one container, one under the other. */
export function BlockList({ blocks }: { blocks: readonly ReadBlock[] }) {
  return (
    <>
      {blocks.map((block, index) => (
        <Spot key={block.key} path={pathOf(block.key)} style={index ? { marginTop: blockGap(block) } : undefined}>
          <DocumentBlock block={block} />
        </Spot>
      ))}
    </>
  );
}

function Plugins({ names }: { names: string[] }) {
  const { pageId } = useReader();
  return (
    <>
      {names.map((name) => (
        <View key={name} style={{ marginTop: space[2] }}>
          <PluginBlock plugin={name} pageId={pageId} />
        </View>
      ))}
    </>
  );
}

/** One block of the Document. Memoised: a block's object is reused while the page's version stays the same. */
export const DocumentBlock = memo(function DocumentBlock({ block }: { block: ReadBlock }) {
  const reader = useReader();
  switch (block.kind) {
    case "paragraph":
    case "heading": {
      const plugins = prosePlugins(block.prose, reader.plugins);
      return (
        <>
          <ProseText prose={block.prose} token={block.kind === "heading" ? headingTokens[block.level] : body} header={block.kind === "heading"} />
          {!!plugins.length && <Plugins names={plugins} />}
        </>
      );
    }
    case "list":
      return <ListBlock block={block} />;
    case "quote":
      return <QuoteBlock block={block} />;
    case "callout":
      return <CalloutBlock block={block} />;
    case "code":
      return <CodeBlock block={block} />;
    case "divider":
      return <View accessibilityRole="none" style={[styles.divider, { backgroundColor: colors.separator[reader.scheme] }]} />;
    case "image":
      return <ImageBlock block={block} />;
    case "table":
      return <TableBlock block={block} />;
    case "toggle":
      return <ToggleBlock block={block} />;
    case "columns":
      return <ColumnsBlock block={block} />;
    case "tabs":
      return <TabsBlock block={block} />;
    case "fileQuote":
      return <FileQuoteBlock block={block} />;
    case "math":
      return (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.mathBlock}>
          <Text selectable style={[styles.mathText, { color: colors.labelPrimary[reader.scheme] }]}>
            {block.latex}
          </Text>
        </ScrollView>
      );
    case "contents":
      return <ContentsBlock block={block} />;
    case "linkCards":
      return <LinkCardsBlock block={block} />;
    case "fallback":
      return <FallbackBlock block={block} />;
  }
});

function ListBlock({ block }: { block: Extract<ReadBlock, { kind: "list" }> }) {
  return (
    <View>
      {block.items.map((item, index) => (
        <Spot key={item.key} path={pathOf(item.key)} style={index ? styles.itemGap : undefined}>
          <ListRow item={item} style={block.style} marker={block.style === "ordered" ? listMarker(block.numbering, block.start + index) : "•"} />
        </Spot>
      ))}
    </View>
  );
}

function ListRow({ item, style, marker }: { item: ListItem; style: "bullet" | "ordered" | "task"; marker: string }) {
  const reader = useReader();
  const inherited = useContext(InheritedContext);
  const { scheme } = reader;
  const color = item.color ? blockColorTokens[item.color].text[scheme] : undefined;
  const content = (
    <View style={styles.itemContent}>
      <BlockList blocks={item.children} />
    </View>
  );
  if (style === "task") {
    const checked = !!item.checked;
    const first = item.children[0];
    const label =
      first && (first.kind === "paragraph" || first.kind === "heading")
        ? proseText(first.prose, (link) => pageLinkLabel(link, reader.pageTitle, reader.t, reader.pageItem))
        : "";
    return (
      <View
        style={[styles.item, item.background && { backgroundColor: blockColorTokens[item.background].background[scheme] }]}
        accessible
        accessibilityRole="checkbox"
        accessibilityState={{ checked, disabled: true }}
        accessibilityLabel={label}
      >
        <View style={styles.checkboxColumn}>
          <View
            style={[
              styles.checkbox,
              checked
                ? { backgroundColor: colors.checkbox[scheme], borderColor: colors.checkbox[scheme] }
                : { borderColor: scheme === "dark" ? tw.neutral500 : tw.neutral400 },
            ]}
          >
            {checked && <Text style={styles.checkmark}>✓</Text>}
          </View>
        </View>
        <InheritedContext.Provider
          value={checked ? { ...inherited, color: colors.labelDone[scheme], strike: true } : color ? { ...inherited, color } : inherited}
        >
          {content}
        </InheritedContext.Provider>
      </View>
    );
  }
  return (
    <View style={[styles.item, item.background && { backgroundColor: blockColorTokens[item.background].background[scheme] }]}>
      <Text
        accessible={false}
        dynamicTypeRamp="body"
        style={[typeStyle(body), styles.marker, style === "ordered" && styles.number, { color: color ?? inherited.color ?? colors.labelPrimary[scheme] }]}
      >
        {marker}
      </Text>
      {color ? <InheritedContext.Provider value={{ ...inherited, color }}>{content}</InheritedContext.Provider> : content}
    </View>
  );
}

function QuoteBlock({ block }: { block: Extract<ReadBlock, { kind: "quote" }> }) {
  const { scheme } = useReader();
  const inherited = useContext(InheritedContext);
  // Web: `blockquote { border-l-4 border-neutral-300 pl-4 text-neutral-600 dark:border-neutral-600 dark:text-neutral-300 }`.
  const color = block.color ? blockColorTokens[block.color].text[scheme] : scheme === "dark" ? tw.neutral300 : tw.neutral600;
  return (
    <View
      style={[
        styles.quote,
        { borderLeftColor: colors.quoteBar[scheme] },
        block.background && { backgroundColor: blockColorTokens[block.background].background[scheme] },
      ]}
    >
      <InheritedContext.Provider value={{ ...inherited, color }}>
        <BlockList blocks={block.children} />
      </InheritedContext.Provider>
    </View>
  );
}

function CalloutBlock({ block }: { block: Extract<ReadBlock, { kind: "callout" }> }) {
  const { scheme } = useReader();
  const inherited = useContext(InheritedContext);
  const background = block.background ? blockColorTokens[block.background].background[scheme] : colors.fillSecondary[scheme];
  const children = (
    <View style={styles.calloutBody}>
      <BlockList blocks={block.children} />
    </View>
  );
  return (
    <View style={[styles.callout, { backgroundColor: background }]}>
      {!!block.emoji && (
        <Text accessible={false} style={styles.calloutEmoji}>
          {block.emoji}
        </Text>
      )}
      {block.color ? (
        <InheritedContext.Provider value={{ ...inherited, color: blockColorTokens[block.color].text[scheme] }}>{children}</InheritedContext.Provider>
      ) : (
        children
      )}
    </View>
  );
}

function CodeBlock({ block }: { block: Extract<ReadBlock, { kind: "code" }> }) {
  const { scheme, t } = useReader();
  const code = (
    <Text selectable dynamicTypeRamp="subheadline" style={[typeStyle(typography.contentCode), styles.code, { color: colors.labelPrimary[scheme] }]}>
      {block.text || "​"}
    </Text>
  );
  return (
    <View style={[styles.codeBlock, { backgroundColor: colors.fillSecondary[scheme] }]}>
      <Text dynamicTypeRamp="footnote" style={[typeStyle(typography.cardMeta), styles.codeLanguage, { color: colors.labelSecondary[scheme] }]}>
        {codeLanguageLabel(block.language) ?? t("documentReader.plainText")}
      </Text>
      {block.wrap ? (
        <View style={styles.codeContent}>{code}</View>
      ) : (
        <ScrollView horizontal contentContainerStyle={styles.codeContent}>
          {code}
        </ScrollView>
      )}
    </View>
  );
}

type ImageSize = { width: number; height: number };

function ImageBlock({ block }: { block: Extract<ReadBlock, { kind: "image" }> }) {
  const reader = useReader();
  const { scheme, t } = reader;
  const [width, setWidth] = useState(0);
  const path = block.attachmentId ? reader.images.get(block.attachmentId) : undefined;
  const label = block.alt || block.caption || t("image.quote");
  const align: ViewStyle["alignItems"] = block.align === "center" ? "center" : block.align === "right" ? "flex-end" : "flex-start";
  const onLayout = (event: LayoutChangeEvent) => setWidth(Math.round(event.nativeEvent.layout.width));
  const placeholderWidth = Math.min(block.width ?? width, width) || "100%";
  const missing = (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={`${label}. ${t("documentReader.imageMissing")}`}
      style={[styles.imageMissing, { backgroundColor: colors.fillSecondary[scheme], width: placeholderWidth }]}
    >
      <Text style={[typeStyle(typography.cardMeta), { color: colors.labelSecondary[scheme] }]}>{t("documentReader.imageMissing")}</Text>
    </View>
  );
  const show = (uri?: string, failed?: () => void, original?: ImageSize) =>
    uri && width > 0 ? (
      <ImageFrame key={path} block={block} label={label} width={width} uri={uri} original={original} onError={failed} missing={missing} />
    ) : null;
  return (
    <View onLayout={onLayout} style={{ alignItems: align }}>
      {path ? (
        show("file://" + path)
      ) : block.preview && reader.previews ? (
        <ExternalImage profile="document" presentation={reader} preview={block.preview} access={reader.previews} description={label}>
          {show}
        </ExternalImage>
      ) : (
        missing
      )}
      {!!block.caption && <Caption text={block.caption} align={block.align} />}
    </View>
  );
}

function ImageFrame({
  block,
  label,
  width,
  uri,
  original,
  onError,
  missing,
}: {
  block: Extract<ReadBlock, { kind: "image" }>;
  label: string;
  width: number;
  uri: string;
  original?: ImageSize;
  onError?: () => void;
  missing: ReactNode;
}) {
  const [localSize, setLocalSize] = useState<ImageSize | null>(null);
  // RN reports the resampled raster on load. Only local files need that measurement.
  const natural = original ?? localSize;
  const [failed, setFailed] = useState(false);
  if (failed) return missing;
  // The width set on the web, else the image's own, never wider than the page.
  const shownWidth = Math.max(1, Math.min(block.width ?? natural?.width ?? width, width || Infinity));
  const crop = block.crop;
  const ratio = crop ? (crop.r * crop.w) / crop.h : natural ? natural.width / natural.height : 4 / 3;
  const image = (
    <Image
      accessible={false}
      source={{ uri }}
      onLoad={(event) => {
        if (original) return;
        const { width: w, height: h } = event.nativeEvent.source;
        if (w > 0 && h > 0) setLocalSize({ width: w, height: h });
      }}
      onError={onError ?? (() => setFailed(true))}
      resizeMode="cover"
      style={
        crop
          ? {
              position: "absolute",
              width: shownWidth / crop.w,
              height: shownWidth / crop.w / crop.r,
              left: (-crop.x * shownWidth) / crop.w,
              top: (-crop.y * shownWidth) / crop.w / crop.r,
            }
          : StyleSheet.absoluteFill
      }
    />
  );
  return (
    <View accessible accessibilityRole="image" accessibilityLabel={label} style={[styles.imageFrame, { width: shownWidth, height: shownWidth / ratio }]}>
      {image}
    </View>
  );
}

function Caption({ text, align }: { text: string; align: "left" | "center" | "right" }) {
  const { scheme } = useReader();
  // Web: `.image-caption { mt-1.5 text-sm leading-snug text-neutral-500 }`.
  return (
    <Text
      selectable
      dynamicTypeRamp="subheadline"
      style={[typeStyle(typography.cardBody), styles.caption, { color: colors.labelTertiary[scheme], textAlign: align, alignSelf: "stretch" }]}
    >
      {text}
    </Text>
  );
}

const MIN_COLUMN = 120;

function TableBlock({ block }: { block: Extract<ReadBlock, { kind: "table" }> }) {
  const { scheme } = useReader();
  const [available, setAvailable] = useState(0);
  const columns = Math.max(1, ...block.rows.map((row) => row.cells.reduce((sum, cell) => sum + cell.colspan, 0)));
  // Widths set on the web (the first row's cells), else an equal share of the page, at least MIN_COLUMN.
  const known: (number | null)[] = Array(columns).fill(null);
  let column = 0;
  for (const cell of block.rows[0]?.cells ?? []) {
    for (let i = 0; i < cell.colspan && column < columns; i++, column++) known[column] = cell.width ? cell.width / cell.colspan : null;
  }
  const fixed = known.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  const free = known.filter((value) => value === null).length;
  const share = free ? Math.max(MIN_COLUMN, (available - fixed) / free) : 0;
  const widths = known.map((value) => value ?? share);
  const border = colors.separatorStrong[scheme];
  return (
    <View onLayout={(event) => setAvailable(Math.floor(event.nativeEvent.layout.width))}>
      {available > 0 && (
        <ScrollView horizontal showsHorizontalScrollIndicator>
          <View style={[styles.table, { borderColor: border }]}>
            {block.rows.map((row) => {
              let at = 0;
              return (
                <View key={row.key} style={styles.tableRow}>
                  {row.cells.map((cell) => {
                    const width = widths.slice(at, at + cell.colspan).reduce((sum, value) => sum + value, 0) || MIN_COLUMN;
                    at += cell.colspan;
                    return (
                      <View
                        key={cell.key}
                        accessibilityRole={cell.header ? "header" : undefined}
                        style={[
                          styles.cell,
                          { width, borderColor: border },
                          cell.header && { backgroundColor: scheme === "dark" ? tw.neutral800 : tw.neutral50 },
                          cell.background && { backgroundColor: blockColorTokens[cell.background].background[scheme] },
                        ]}
                      >
                        <TableCellContent header={cell.header} blocks={cell.children} />
                      </View>
                    );
                  })}
                </View>
              );
            })}
          </View>
        </ScrollView>
      )}
    </View>
  );
}

function TableCellContent({ header, blocks }: { header: boolean; blocks: readonly ReadBlock[] }) {
  if (!header) return <BlockList blocks={blocks} />;
  // Header cells are bold, as `th { font-semibold }`.
  return (
    <>
      {blocks.map((block, index) => (
        <Spot key={block.key} path={pathOf(block.key)} style={index ? { marginTop: blockGap(block) } : undefined}>
          {block.kind === "paragraph" ? <ProseText prose={block.prose} token={body} style={{ fontWeight: "600" }} /> : <DocumentBlock block={block} />}
        </Spot>
      ))}
    </>
  );
}

function ToggleBlock({ block }: { block: Extract<ReadBlock, { kind: "toggle" }> }) {
  const { scheme, pageTitle, pageItem, t } = useReader();
  const inherited = useContext(InheritedContext);
  // Each reader keeps their own open state: closed when the page opens, as on the web, until a jump leads inside.
  const path = pathOf(block.key);
  const jump = useJumpInto()(`${path}.c`);
  const [state, setState] = useState({ open: false, jump: 0 });
  const open = state.open || jump > state.jump;
  const toggle = () => setState({ open: !open, jump });
  const token = block.level ? headingTokens[block.level] : body;
  const color = block.color ? blockColorTokens[block.color].text[scheme] : undefined;
  const summary = proseText(block.summary, (link) => pageLinkLabel(link, pageTitle, t, pageItem));
  const content = (
    <View style={styles.toggle}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={summary}
        accessibilityState={{ expanded: open }}
        onPress={toggle}
        hitSlop={(hitTarget.min - 24) / 2}
        style={({ pressed }) => [styles.toggleButton, { height: token.lineHeight }, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
      >
        <Text style={[styles.toggleChevron, { color: colors.labelTertiary[scheme], transform: [{ rotate: open ? "90deg" : "0deg" }] }]}>▶</Text>
      </Pressable>
      <View style={styles.toggleBody}>
        <Spot path={`${path}.s`}>
          <Pressable accessible={false} onPress={toggle}>
            <ProseText prose={block.summary} token={token} header={!!block.level} />
          </Pressable>
        </Spot>
        {open && block.children.length > 0 && (
          <View style={{ marginTop: space[2] }}>
            <BlockList blocks={block.children} />
          </View>
        )}
      </View>
    </View>
  );
  return (
    <View style={block.background && { backgroundColor: blockColorTokens[block.background].background[scheme] }}>
      {color ? <InheritedContext.Provider value={{ ...inherited, color }}>{content}</InheritedContext.Provider> : content}
    </View>
  );
}

function ColumnsBlock({ block }: { block: Extract<ReadBlock, { kind: "columns" }> }) {
  const [width, setWidth] = useState(0);
  // Web: side by side with a 40 pt gap; one under the other below 640 pt.
  const stacked = width > 0 && width < 640;
  const shares = block.columns.map((column) => column.width ?? 1 / block.columns.length);
  return (
    <View onLayout={(event) => setWidth(event.nativeEvent.layout.width)} style={stacked ? styles.columnsStacked : styles.columns}>
      {block.columns.map((column, index) => (
        <View key={column.key} style={stacked ? undefined : { flex: shares[index], minWidth: 0 }}>
          <BlockList blocks={column.children} />
        </View>
      ))}
    </View>
  );
}

function TabsBlock({ block }: { block: Extract<ReadBlock, { kind: "tabs" }> }) {
  const { scheme, t } = useReader();
  const [selected, setSelected] = useState(0);
  // A jump into a tab selects it, until the person picks another.
  const jumpInto = useJumpInto();
  const jumps = block.tabs.map((item) => jumpInto(pathOf(item.key)));
  const latest = Math.max(0, ...jumps);
  const [left, setLeft] = useState<{ jump: number }>();
  const index = latest > (left?.jump ?? 0) ? jumps.indexOf(latest) : Math.min(selected, block.tabs.length - 1);
  const tab = block.tabs[index];
  return (
    <View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} accessibilityRole="tablist" contentContainerStyle={styles.tabBar}>
        {block.tabs.map((item, i) => (
          <Pressable
            key={item.key}
            accessibilityRole="tab"
            accessibilityState={{ selected: i === index }}
            onPress={() => {
              setSelected(i);
              setLeft({ jump: latest });
            }}
            style={[styles.tab, { borderBottomColor: i === index ? colors.labelPrimary[scheme] : "transparent" }]}
          >
            <Text
              dynamicTypeRamp="subheadline"
              style={[typeStyle(typography.cardBody), { color: i === index ? colors.labelPrimary[scheme] : colors.labelSecondary[scheme], fontWeight: "500" }]}
            >
              {item.title || t("common.untitled")}
            </Text>
          </Pressable>
        ))}
      </ScrollView>
      <View style={[styles.tabRule, { backgroundColor: colors.separator[scheme] }]} />
      {tab && (
        <Spot path={pathOf(tab.key)} style={{ marginTop: space[3] }}>
          <BlockList blocks={tab.children} />
        </Spot>
      )}
    </View>
  );
}

function FileQuoteBlock({ block }: { block: Extract<ReadBlock, { kind: "fileQuote" }> }) {
  const { scheme, t } = useReader();
  const mark = annotationColor[(Object.hasOwn(annotationColor, block.color) ? block.color : "yellow") as AnnotationColor];
  return (
    <View style={[styles.fileQuote, { borderLeftColor: mark, backgroundColor: mark + "17" }]}>
      <Text selectable dynamicTypeRamp="body" style={[typeStyle(body), { color: scheme === "dark" ? tw.neutral300 : tw.neutral700 }]}>
        {block.quote}
      </Text>
      {block.page > 0 && (
        <Text dynamicTypeRamp="footnote" style={[typeStyle(typography.cardMeta), styles.fileQuotePage, { color: colors.labelTertiary[scheme] }]}>
          {t("fileQuote.page", { page: block.page })}
        </Text>
      )}
    </View>
  );
}

function ContentsBlock({ block }: { block: Extract<ReadBlock, { kind: "contents" }> }) {
  const { scheme, t, showBlock } = useReader();
  // Indented from the page's highest heading, as on the web.
  const top = Math.min(...block.headings.map(({ level }) => level));
  return (
    <View accessibilityRole="summary" accessibilityLabel={t("toc.title")} style={showBlock ? undefined : styles.contents}>
      {block.headings.length ? (
        block.headings.map(({ key, level, text }) => {
          const style = [typeStyle(body), { color: colors.labelSecondary[scheme], paddingLeft: (level - top) * space[4] }];
          if (!showBlock) {
            return (
              <Text key={key} dynamicTypeRamp="body" style={style}>
                {text}
              </Text>
            );
          }
          return (
            <Pressable
              key={key}
              accessibilityRole="link"
              accessibilityLabel={text}
              onPress={() => showBlock(key)}
              style={({ pressed }) => [styles.contentsEntry, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
            >
              <Text dynamicTypeRamp="body" style={[style, styles.contentsLink, { textDecorationColor: colors.linkUnderline[scheme] }]}>
                {text}
              </Text>
            </Pressable>
          );
        })
      ) : (
        <Text style={[typeStyle(body), { color: colors.labelTertiary[scheme] }]}>{t("toc.empty")}</Text>
      )}
    </View>
  );
}

/** The web uses an empty alt and drops a broken banner. Keep the whole card a single, usable link. */
function CardImage({ path }: { path: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return <Image accessible={false} source={{ uri: "file://" + path }} resizeMode="cover" style={styles.cardImage} onError={() => setFailed(true)} />;
}

function LinkCardsBlock({ block }: { block: Extract<ReadBlock, { kind: "linkCards" }> }) {
  const reader = useReader();
  const { scheme } = reader;
  return (
    <View style={styles.cards}>
      {block.cards.map((card, index) => {
        const path = card.attachmentId ? reader.images.get(card.attachmentId) : null;
        const target = card.href.startsWith("/") || itemKeyOf(card.href) !== undefined ? linkTarget(card.href) : null;
        let host = card.href;
        try {
          host = new URL(card.href).host || card.href;
        } catch {
          // Mail and telephone links keep their address.
        }
        const link = (uri?: string, failed?: () => void) => (
          <Pressable
            accessibilityRole="link"
            accessibilityLabel={[card.title || host, card.description, card.title && card.title !== host && !target && host].filter(Boolean).join(", ")}
            onPress={() => openLink(target ?? { kind: "web", href: card.href }, reader)}
            style={({ pressed }) => [styles.cardLink, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
          >
            {uri && <Image accessible={false} source={{ uri }} resizeMode="cover" style={styles.cardImage} onError={failed} />}
            {path && <CardImage key={path} path={path} />}
            <View style={styles.cardBody}>
              <Text
                numberOfLines={2}
                dynamicTypeRamp="subheadline"
                style={[typeStyle(typography.cardBody), { color: colors.labelPrimary[scheme], fontWeight: "600" }]}
              >
                {card.emoji && `${card.emoji} `}
                {card.title || host}
              </Text>
              {!!card.description && (
                <Text numberOfLines={2} dynamicTypeRamp="footnote" style={[typeStyle(typography.cardMeta), { color: colors.labelSecondary[scheme] }]}>
                  {card.description}
                </Text>
              )}
              <Text numberOfLines={1} dynamicTypeRamp="footnote" style={[typeStyle(typography.cardMeta), { color: colors.labelTertiary[scheme] }]}>
                {host}
              </Text>
            </View>
          </Pressable>
        );
        return (
          <View key={index} style={[styles.card, { borderColor: colors.separator[scheme] }]}>
            {card.preview && reader.previews ? (
              <ExternalImage profile="link" presentation={reader} preview={card.preview} access={reader.previews}>
                {link}
              </ExternalImage>
            ) : (
              link()
            )}
          </View>
        );
      })}
    </View>
  );
}

/** The name a reader sees for a block this view does not draw. */
export function fallbackName(block: Extract<ReadBlock, { kind: "fallback" }>, reader: Pick<Reader, "t" | "plugins">): string {
  const { t } = reader;
  switch (block.type) {
    case "database":
      return t("common.database");
    case "linkedDatabase":
      return t("documentReader.linkedDatabase");
    case "calendar":
      return t("view.calendar");
    case "synced":
      return t("synced.name");
    case "button":
      return t("command.button");
    case "video":
      return t("video.title");
    case "drawing":
      return t("drawing.title");
    case "widget":
      return t("documentReader.widget");
    case "file":
      return t("documentReader.file");
    case "plugin":
      return documentPlugin(block.name, reader.plugins)?.name ?? block.name;
    case "unknown":
      return t("documentReader.unknownBlock");
  }
}

/**
 * A block this view does not draw, as a labelled row: the PlaceholderBlock of components.md. It opens what it points
 * to when it can (a database, a synced block's source, a video); otherwise it offers the page on the web.
 */
function FallbackBlock({ block }: { block: Extract<ReadBlock, { kind: "fallback" }> }) {
  const reader = useReader();
  const { scheme, t, pageId } = reader;
  if (block.type === "plugin" && documentPlugin(block.name, reader.plugins)) {
    return <PluginBlock plugin={fallbackName(block, reader)} pageId={pageId} />;
  }
  const name = fallbackName(block, reader);
  const target = block.pageId;
  const title = target && (block.type === "database" || block.type === "linkedDatabase") ? (reader.pageTitle?.(target) || undefined)?.trim() : block.title;
  const open = target && reader.openPage ? () => reader.openPage!(target) : block.href ? () => openLink({ kind: "web", href: block.href! }, reader) : undefined;
  const row: ReactNode = (
    <>
      <View style={styles.fallbackText}>
        <Text dynamicTypeRamp="footnote" style={[typeStyle(typography.cardMeta), { color: colors.labelSecondary[scheme] }]}>
          {name}
        </Text>
        {!!title && (
          <Text dynamicTypeRamp="body" numberOfLines={2} style={[typeStyle(body), { color: colors.labelPrimary[scheme] }]}>
            {title}
          </Text>
        )}
      </View>
      {open ? (
        <Text style={[typeStyle(typography.cardBody), { color: colors.tint[scheme] }]}>{t("common.open")}</Text>
      ) : (
        <BrowserHandoff pageId={pageId} compact />
      )}
    </>
  );
  const style = [styles.fallback, { backgroundColor: colors.fillSecondary[scheme] }];
  return open ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title ? `${name}, ${title}` : name}
      accessibilityHint={t("common.open")}
      onPress={open}
      style={({ pressed }) => [style, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
    >
      {row}
    </Pressable>
  ) : (
    <View accessible={false} style={style}>
      {row}
    </View>
  );
}

const styles = StyleSheet.create({
  divider: { height: StyleSheet.hairlineWidth * 2, marginVertical: space[4] },
  itemGap: { marginTop: itemSpace },
  item: { flexDirection: "row", alignItems: "flex-start" },
  itemContent: { flex: 1, minWidth: 0 },
  marker: { width: space[6], textAlign: "center" },
  number: { width: "auto", minWidth: space[6], paddingRight: space[1.5], textAlign: "right" },
  checkboxColumn: { width: 26, height: body.lineHeight, justifyContent: "center", alignItems: "flex-start", paddingLeft: space[0.5] },
  checkbox: { width: 18, height: 18, borderRadius: 4, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  checkmark: { color: "#ffffff", fontSize: 13, lineHeight: 15, fontWeight: "700" },
  quote: { borderLeftWidth: 4, paddingLeft: space[4] },
  callout: { borderRadius: radius.popover, paddingVertical: space[4], paddingRight: space[4], paddingLeft: space[4], flexDirection: "row" },
  calloutEmoji: { fontSize: 20, lineHeight: body.lineHeight, width: space[8] },
  calloutBody: { flex: 1, minWidth: 0 },
  codeBlock: { borderRadius: radius.popover, overflow: "hidden" },
  codeLanguage: { paddingHorizontal: space[4], paddingTop: space[2] },
  codeContent: { paddingHorizontal: space[4], paddingTop: space[1], paddingBottom: space[4] },
  code: { fontFamily: mono },
  imageMissing: { minHeight: 120, borderRadius: radius.control, alignItems: "center", justifyContent: "center", padding: space[3] },
  imageFrame: { overflow: "hidden", borderRadius: radius.control },
  caption: { marginTop: space[1.5] },
  table: { borderTopWidth: 1, borderLeftWidth: 1, marginVertical: space[2] },
  tableRow: { flexDirection: "row", alignItems: "stretch" },
  cell: { borderRightWidth: 1, borderBottomWidth: 1, paddingHorizontal: space[2], paddingVertical: space[1] },
  toggle: { flexDirection: "row", gap: space[1] },
  toggleButton: { width: 24, alignItems: "center", justifyContent: "center", borderRadius: radius.control },
  toggleChevron: { fontSize: 10 },
  toggleBody: { flex: 1, minWidth: 0 },
  columns: { flexDirection: "row", gap: space[10] },
  columnsStacked: { gap: space[2] },
  tabBar: { gap: space[1] },
  tab: { paddingHorizontal: space[3], minHeight: hitTarget.min, justifyContent: "center", borderBottomWidth: 2 },
  tabRule: { height: StyleSheet.hairlineWidth },
  fileQuote: {
    borderLeftWidth: 3,
    borderTopRightRadius: radius.control,
    borderBottomRightRadius: radius.control,
    paddingVertical: space[1.5],
    paddingLeft: 14,
    paddingRight: space[3],
  },
  fileQuotePage: { marginTop: space[1] },
  mathBlock: { flexGrow: 1, justifyContent: "center", paddingVertical: space[2] },
  mathText: { fontFamily: mono, fontSize: typography.contentBody.size },
  contents: { gap: space[0.5] },
  contentsEntry: { minHeight: hitTarget.min, justifyContent: "center", borderRadius: radius.control },
  contentsLink: { textDecorationLine: "underline" },
  cards: { flexDirection: "row", flexWrap: "wrap", gap: space[3] },
  card: { width: 240, maxWidth: "100%", borderWidth: 1, borderRadius: radius.card, overflow: "hidden" },
  cardLink: { flexGrow: 1, minHeight: hitTarget.min },
  cardImage: { width: "100%", aspectRatio: 1.91 },
  cardBody: { padding: space[3], gap: space[1] },
  fallback: {
    minHeight: hitTarget.min + space[2],
    borderRadius: radius.card,
    paddingHorizontal: space[3],
    paddingVertical: space[1],
    flexDirection: "row",
    alignItems: "center",
    gap: space[3],
  },
  fallbackText: { flex: 1, gap: space[0.5] },
});
