import { Schema, type MarkSpec, type NodeSpec } from "@tiptap/pm/model";

const blockId = { default: null };
const color = { default: null };
const edited = { editedBy: { default: null }, editedByName: { default: null }, editedAt: { default: null } };
const prose = { textAlign: { default: null }, color, blockId, ...edited };
const inlineAtom = { group: "inline", inline: true, atom: true, selectable: true };
const inlineAtomNodes = {
  linkChip: { ...inlineAtom, draggable: true, attrs: { href: { default: "" }, title: { default: "" }, icon: { default: null } } },
  mathInline: { ...inlineAtom, attrs: { latex: { default: "" } } },
  // The ID alone is stored: each reader's app looks the title up. Only a link without an ID keeps the words it had.
  pageLink: { ...inlineAtom, attrs: { pageId: { default: null }, title: { default: null } } },
  dateMention: {
    ...inlineAtom,
    attrs: { id: { default: null }, date: { default: null }, reminder: { default: null }, remindAt: { default: null }, remindUser: { default: null } },
  },
  userMention: {
    ...inlineAtom,
    attrs: { id: { default: null }, userId: { default: null }, groupId: { default: null }, name: { default: "" }, by: { default: null } },
  },
} satisfies Record<string, NodeSpec>;

// Keep mark order as well as specs in sync with baseExtensions. It controls mark precedence.
const nodes = {
  doc: { content: "block+" },
  paragraph: { content: "inline*", group: "block", attrs: prose },
  text: { group: "inline" },
  heading: { content: "inline*", group: "block", defining: true, attrs: { ...prose, level: { default: 1 } } },
  bulletList: { content: "listItem+", group: "block list", attrs: { blockId } },
  orderedList: { content: "listItem+", group: "block list", attrs: { blockId, start: { default: 1 }, type: { default: null } } },
  listItem: { content: "paragraph block*", defining: true, attrs: { color, blockId } },
  taskList: { content: "taskItem+", group: "block list", attrs: { blockId } },
  taskItem: {
    content: "paragraph block*",
    defining: true,
    attrs: { color, blockId, checked: { default: false }, repeat: { default: null }, repeatAt: { default: null } },
  },
  blockquote: { content: "block+", group: "block", defining: true, attrs: { color, blockId } },
  callout: { content: "block+", group: "block", defining: true, attrs: { color, blockId, emoji: { default: "💡" } } },
  codeBlock: {
    content: "text*",
    marks: "",
    group: "block",
    code: true,
    defining: true,
    attrs: { blockId, ...edited, language: { default: null }, wrap: { default: false } },
  },
  // Its own children stand in it once each: nothing may ever put a second title or content box in.
  details: {
    content: "detailsSummary detailsContent",
    group: "block",
    defining: true,
    isolating: true,
    allowGapCursor: false,
    attrs: { color, blockId, level: { default: null } },
  },
  detailsSummary: { content: "text*", defining: true, isolating: true, selectable: false, attrs: { blockId } },
  detailsContent: { content: "block+", defining: true, selectable: false, attrs: { blockId } },
  horizontalRule: { group: "block", attrs: { blockId } },
  hardBreak: { group: "inline", inline: true, selectable: false, linebreakReplacement: true },
  ...inlineAtomNodes,
} satisfies Record<string, NodeSpec>;

const marks = {
  link: {
    inclusive: true,
    attrs: {
      href: { default: null },
      target: { default: "_blank" },
      rel: { default: "noopener noreferrer nofollow" },
      class: { default: null },
      title: { default: null },
      icon: { default: null },
    },
  },
  bold: {},
  code: { excludes: "_", code: true },
  italic: {},
  strike: {},
  underline: {},
  textColor: { inclusive: false, attrs: { color: { default: null } } },
  highlight: { inclusive: false, attrs: { color: { default: "yellow" } } },
} satisfies Record<string, MarkSpec>;

export const documentSchema = new Schema({ nodes, marks });
export type InlineAtomName = keyof typeof inlineAtomNodes;
export type BlockName = Exclude<keyof typeof nodes, "doc" | "text" | "hardBreak" | InlineAtomName>;
export type MarkName = keyof typeof marks;

export type Attribute = string | number | boolean | null;
export type Attributes = Readonly<Record<string, Attribute>>;

const colors = ["gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"];

export function validUnicode(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
}

/** TipTap's generated specs mostly supply defaults. Enforce the web's stored primitive domains here too. */
export function validAttribute(key: string, value: unknown, owner: string): value is Attribute {
  if (typeof value === "string" && !validUnicode(value)) return false;
  if (value === null) return (key === "level" && owner === "details") || !["level", "start", "checked", "wrap"].includes(key);
  switch (key) {
    case "level":
      return value === 1 || value === 2 || value === 3;
    case "start":
      return typeof value === "number" && Number.isSafeInteger(value);
    case "checked":
    case "wrap":
      return typeof value === "boolean";
    case "editedAt":
      return typeof value === "number" && Number.isFinite(value);
    case "reminder":
      return typeof value === "number" && Number.isFinite(value);
    case "textAlign":
      return value === "left" || value === "center" || value === "right" || value === "justify";
    case "color":
      return (
        typeof value === "string" &&
        (colors.includes(value) || (owner !== "textColor" && owner !== "highlight" && value.endsWith("-bg") && colors.includes(value.slice(0, -3))))
      );
    default:
      return typeof value === "string";
  }
}
