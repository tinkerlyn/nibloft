import { afterEach, describe, expect, it, vi } from "vitest";
import looks from "../../../../packages/shared/test/fixtures/comment-looks.json";
import { FormattedComment } from "../../src/discussion/FormattedComment";
import type { CommentFile } from "../../src/reuse/personal";
import { nativeRoot, type Element } from "../database/native-tree";

/*
 * What the iPad draws of each comment in the list that the web's test (commentFormat.test.tsx) has, too, and that both must show
 * in the same way: the same words, marks, lists, quotes, code and files, and links that lead to the same addresses. Where the
 * list has `ipad`, it differs: a link into another part of the app than a page or an item is only its words, as in Documents, one
 * to a comment opens its page, and one to a page that can't be read says so when it is tapped, too.
 */

const ui = vi.hoisted(() => ({ openURL: vi.fn(async (_url: string) => undefined) }));
vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(new URL("../../../web/package.json", import.meta.url))("react");
});
vi.mock("react-native", async () => {
  const { native } = await import("../database/native-tree");
  return {
    Alert: { alert: vi.fn() },
    Linking: { openURL: ui.openURL },
    ScrollView: native("ScrollView"),
    StyleSheet: { create: (rules: unknown) => rules, hairlineWidth: 0.5 },
    Text: native("Text"),
    View: native("View"),
    useWindowDimensions: () => ({ width: 1194, height: 834, fontScale: 1 }),
  };
});
vi.mock("../../modules/shell", () => ({ shellTextScales: () => ({}) }));
vi.mock("../../src/discussion/CommentFiles", async () => {
  const { native } = await import("../database/native-tree");
  return { ShownFile: native("File") };
});
vi.mock("../../src/account/preferences/AccountProvider", async () => {
  const { tIn } = await import("../../src/reuse/i18n");
  return { useAccountPresentation: () => ({ t: tIn.bind(null, "en"), locale: "en", scheme: "light" }), useAccountPreferences: () => ({}) };
});

const ITEM = "0b4f1c1e-8a55-4d1c-9a0c-0f6b7f4f9a11";
const files = [
  { id: "1c4f1c1e-8a55-4d1c-9a0c-0f6b7f4f9a22", filename: "roof.png" },
  { id: "2d4f1c1e-8a55-4d1c-9a0c-0f6b7f4f9a33", filename: "plan.pdf" },
] as CommentFile[];
const opened = vi.fn();
const links = {
  title: (id: string) => (id === ITEM ? "Fix login" : null),
  item: (id: string) => (id === ITEM ? { key: "WEB-12", status: { id: "o", name: "Doing", color: "blue" as const, group: "in_progress" as const } } : undefined),
  openPage: (id: string, block?: string) => opened(`/page/${id}${block ? `#${block}` : ""}`),
  openItem: opened,
};

const tree = { current: undefined as ReturnType<typeof nativeRoot> | undefined };
afterEach(async () => {
  await tree.current?.unmount();
  vi.unstubAllGlobals();
});

const styleOf = (element: Element): Record<string, any> => Object.assign({}, ...[element.props.style].flat(Infinity).filter(Boolean));
const inside = (element: Element) => element.childNodes.filter((node): node is Element => "all" in node);

/** Where a link leads: a tap on it, with nothing really opened. */
function addressOf(link: Element) {
  opened.mockClear();
  ui.openURL.mockClear();
  link.props.onPress();
  const calls = [...opened.mock.calls, ...ui.openURL.mock.calls];
  expect(calls).toHaveLength(1);
  return calls[0]![0] as string;
}

type Marks = { b?: boolean; i?: boolean; code?: boolean; link?: string };
/** The texts of a line with their marks. A text in a text has the marks of both, as in React Native. */
function runsOf(text: Element, marks: Marks = {}): [string, string][] {
  const style = styleOf(text);
  const here = {
    b: marks.b || style.fontWeight === "700",
    i: marks.i || style.fontStyle === "italic",
    code: marks.code || style.fontFamily === "Menlo",
    link: marks.link ?? (text.props.accessibilityRole === "link" ? addressOf(text) : undefined),
  };
  const name = [here.b && "b", here.i && "i", here.code && "code", here.link && `link ${here.link}`].filter(Boolean).join(" ");
  return text.childNodes.flatMap((node) => ("all" in node ? runsOf(node, here) : [[name, node.nodeValue] as [string, string]]));
}

function linesOf(element: Element, signs = ""): string[] {
  const { kind, props } = element;
  if (kind === "File") return [`${signs}{${props.file.filename}}`];
  if (kind === "ScrollView") return element.text.split("\n").map((line) => `${signs}| ${line}`);
  if (kind === "Text") {
    const lines: [string, string][][] = [[]];
    for (const [marks, text] of runsOf(element))
      text.split("\n").forEach((part, at) => {
        if (at) lines.push([]);
        const last = lines.at(-1)!.at(-1);
        if (last?.[0] === marks) last[1] += part;
        else if (part) lines.at(-1)!.push([marks, part]);
      });
    return lines.map((runs) => signs + runs.map(([marks, text]) => (marks ? `[${marks}|${text}]` : text)).join(""));
  }
  const children = inside(element);
  if (styleOf(element).borderStartWidth) return children.flatMap((child) => linesOf(child, `${signs}> `));
  // An entry of a list: its sign, and what it holds.
  if (styleOf(element).flexDirection === "row") return linesOf(children[1]!, `${signs}${children[0]!.text === "•" ? "-" : children[0]!.text} `);
  return children.flatMap((child) => linesOf(child, signs));
}

describe("a comment on the iPad looks as on the web", () => {
  it.each(looks as { body: string; shown: string[]; ipad?: string[] }[])("$body", async ({ body, shown, ipad }) => {
    const root = (tree.current = nativeRoot());
    await root.render(<FormattedComment body={body} files={files} links={links} names={new Map([["ada", "Ada"]])} />);
    const lines = inside(root.container).flatMap((element) => linesOf(element));
    // The sign of an item's status is a text here and a picture on the web; an empty line of code keeps its height with a sign that isn't seen.
    expect(lines.map((line) => line.replace(/ {2}\S\u00a0(?=Doing)/, " ").replaceAll("\u200b", ""))).toEqual(ipad ?? shown);
  });
});
