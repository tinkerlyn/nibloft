import { useMemo } from "react";
import { ScrollView, StyleSheet, Text, View, type TextStyle } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { statusMark } from "../database/statusMark";
import { colors, optionChip, radius, space, typography } from "../design/tokens";
import type { LinkedPages } from "../document/linkedPages";
import { openLink, type Reader } from "../document/read/Prose";
import { itemSpoken, linkTarget, pageLinkLabel } from "../document/read/model";
import { filesPlacedIn, leadsTo, parseComment, type CommentBlock, type CommentFile, type CommentInline } from "../reuse/personal";
import { ShownFile } from "./CommentFiles";
import { useDiscussionType } from "./text";

/** What the links of a comment show, and where they lead. */
export type CommentLinks = Pick<LinkedPages, "title" | "item"> & Pick<Reader, "openPage" | "openItem">;
type Shared = { names: ReadonlyMap<string, string>; links: CommentLinks; files: readonly CommentFile[] };

/**
 * A comment with formatting. Drawn from the blocks that `parseComment` finds, with the few elements below and nothing else, as
 * on the web (`FormattedComment` there): links lead only to the addresses it lets through, and no picture is shown but those
 * that came with the comment.
 */
export function FormattedComment({ body, ...shared }: { body: string } & Shared) {
  const blocks = useMemo(() => parseComment(body), [body]);
  return <Blocks blocks={blocks} {...shared} />;
}

/** The files of a comment that have no place in its text. */
export function FilesUnder({ body, format, files }: { body: string; format: "plain" | "markdown"; files: readonly CommentFile[] }) {
  const placed = useMemo(() => new Set(filesPlacedIn({ body, format })), [body, format]);
  const rest = files.filter(({ id }) => !placed.has(id));
  return (
    rest.length > 0 && (
      <View style={styles.blocks}>
        {rest.map((file) => (
          <ShownFile key={file.id} file={file} />
        ))}
      </View>
    )
  );
}

function Blocks({ blocks, quoted, ...shared }: { blocks: CommentBlock[]; quoted?: boolean } & Shared) {
  const { scheme } = useAccountPresentation();
  const style = useDiscussionType(typography.cardBody);
  const text = { ...style, color: (quoted ? colors.labelSecondary : colors.labelPrimary)[scheme] };
  return (
    <View style={styles.blocks}>
      {blocks.map((block, at) => {
        switch (block.type) {
          case "paragraph":
            return <Paragraph key={at} content={block.content} style={text} {...shared} />;
          case "code":
            return (
              <ScrollView key={at} nestedScrollEnabled style={[styles.code, { backgroundColor: codeFill[scheme] }]}>
                <ScrollView horizontal contentContainerStyle={styles.codeText}>
                  <Text allowFontScaling={false} style={{ ...text, color: colors.labelPrimary[scheme], fontFamily: mono, fontSize: style.fontSize * 0.85 }}>
                    {block.text || "\u200b"}
                  </Text>
                </ScrollView>
              </ScrollView>
            );
          case "quote":
            return (
              <View key={at} style={[styles.quote, { borderColor: colors.separatorStrong[scheme] }]}>
                <Blocks blocks={block.content} quoted {...shared} />
              </View>
            );
          case "list": {
            const { start } = block;
            return (
              <View key={at} style={styles.list}>
                {block.items.map((item, index) => (
                  <View key={index} style={styles.item}>
                    <Text allowFontScaling={false} style={[text, styles.marker, { minWidth: style.fontSize * 1.4 }]}>
                      {start === null ? "•" : `${start + index}.`}
                    </Text>
                    <View style={styles.flex}>
                      <Blocks blocks={item} quoted={quoted} {...shared} />
                    </View>
                  </View>
                ))}
              </View>
            );
          }
        }
      })}
    </View>
  );
}

/** Without the spaces and line breaks at its ends: beside a picture, which has a line of its own here, they would be empty lines. */
function trimmed(content: CommentInline[]): CommentInline[] {
  const [first, last] = [content[0], content.at(-1)];
  if (first?.type === "break") return trimmed(content.slice(1));
  if (last?.type === "break") return trimmed(content.slice(0, -1));
  return content.flatMap((item) => {
    if (item.type !== "text") return [item];
    const start = item === first ? item.text.trimStart() : item.text;
    const text = item === last ? start.trimEnd() : start;
    return text ? [{ ...item, text }] : [];
  });
}

/** One text, or several around the files that stand in it. The sign of a file that isn't the comment's shows nothing. */
function Paragraph({ content, style, files, ...shared }: { content: CommentInline[]; style: TextStyle } & Shared) {
  const pieces: (CommentInline[] | CommentFile)[] = [[]];
  for (const item of content) {
    if (item.type !== "file") (pieces.at(-1) as CommentInline[]).push(item);
    else {
      const file = files.find(({ id }) => id === item.fileId);
      if (file) pieces.push(file, []);
    }
  }
  const words = (content: CommentInline[], key?: number) => (
    <Text key={key} allowFontScaling={false} style={style}>
      {/* An empty line keeps its height, as on the web. */}
      {content.length ? content.map((item, at) => item.type !== "file" && <Inline key={at} item={item} size={style.fontSize!} leads={leadsTo(content, at)} {...shared} />) : "\u200b"}
    </Text>
  );
  if (pieces.length === 1) return words(pieces[0] as CommentInline[]);
  return (
    <View style={styles.pieces}>
      {pieces.map((piece, at) => {
        if (!Array.isArray(piece)) return <ShownFile key={at} file={piece} />;
        const rest = trimmed(piece);
        return rest.length > 0 && words(rest, at);
      })}
    </View>
  );
}

/** For a held link: without this, React Native would also open it when the finger lifts. */
const held = () => undefined;
/** Behind code: also to be seen in the dark on a thread that is selected, which has the colour of a quiet fill. */
const codeFill = { light: colors.fillSecondary.light, dark: colors.fillPressed.dark };
const mono = "Menlo";

function Inline({ item, size, leads, names, links }: { item: Exclude<CommentInline, { type: "file" }>; size: number; leads?: string } & Omit<Shared, "files">) {
  const { scheme, t } = useAccountPresentation();
  if (item.type === "break") return "\n";
  const style: TextStyle = { ...(item.bold && { fontWeight: "700" }), ...(item.italic && { fontStyle: "italic" }) };
  if (item.type === "mention")
    return <Text style={[{ fontWeight: "600" }, style, { color: colors.tint[scheme] }]}>{"@" + (names.get(item.userId) ?? "?")}</Text>;
  if (item.type === "page") {
    const { pageId } = item;
    const label = pageLinkLabel({ pageId, title: "" }, links.title, t);
    const known = typeof links.title(pageId) === "string" ? links.item(pageId) : undefined;
    return (
      <Text
        accessibilityRole="link"
        accessibilityLabel={known && itemSpoken(known, label)}
        onPress={links.openPage && (() => links.openPage!(pageId))}
        onLongPress={held}
        style={[{ fontWeight: "500", textDecorationLine: "underline", textDecorationColor: colors.separatorStrong[scheme] }, style]}
      >
        {known && <Text style={{ color: colors.labelSecondary[scheme] }}>{known.key + " "}</Text>}
        {label}
        {known?.status && (
          <Text style={{ color: optionChip[known.status.color].label[scheme], fontWeight: "400", fontSize: size * 0.8, textDecorationLine: "none" }}>
            {`  ${statusMark(known.status)}${known.status.name}`}
          </Text>
        )}
      </Text>
    );
  }
  if (item.type === "code")
    Object.assign(style, { fontFamily: mono, fontSize: size * 0.9, backgroundColor: codeFill[scheme] });
  const target = item.href ? linkTarget(item.href) : null;
  if (!target) return <Text style={style}>{item.text}</Text>;
  return (
    <Text
      accessibilityRole="link"
      onPress={() => openLink(target, { ...links, t })}
      onLongPress={held}
      style={[style, { color: colors.tint[scheme], textDecorationLine: "underline", textDecorationColor: colors.linkUnderline[scheme] }]}
    >
      {item.text}
      {leads && ` (${leads})`}
    </Text>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  blocks: { gap: space[2], alignItems: "stretch" },
  pieces: { gap: space[2], alignItems: "flex-start" },
  quote: { borderStartWidth: 2, paddingStart: space[3] },
  list: { gap: space[1] },
  item: { flexDirection: "row" },
  marker: { paddingEnd: space[1], textAlign: "right" },
  code: { maxHeight: 384, borderRadius: radius.control },
  codeText: { padding: space[2] },
});
