import { useMemo, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { parseComment, type CommentBlock, type CommentInline } from "@nibloft/shared/comment-format";
import { LinkedPage } from "../editor/LinkedPage";
import { linksInComments } from "../lib/queries";
import { MentionedPerson } from "./MentionedPerson";

/**
 * A comment with formatting. Drawn from the blocks that `parseComment` finds, with the few elements below and nothing
 * else: no HTML, no picture, no style of its own, and links only to the addresses it lets through.
 */
export function FormattedComment({ body, pageId }: { body: string; pageId: string }) {
  const blocks = useMemo(() => parseComment(body), [body]);
  return <Blocks blocks={blocks} source={linksInComments(pageId)} />;
}

function Blocks({ blocks, source }: { blocks: CommentBlock[]; source: string }) {
  return blocks.map((block, at) => {
    if (block.type === "paragraph")
      return (
        <p key={at}>
          {block.content.map((item, at) => (
            <Inline key={at} item={item} source={source} leads={leadsTo(block.content, at)} />
          ))}
        </p>
      );
    if (block.type === "code")
      return (
        // Reached with the keyboard, too, to scroll it sideways.
        <pre key={at} tabIndex={0}>
          <code>{block.text}</code>
        </pre>
      );
    if (block.type === "quote")
      return (
        <blockquote key={at}>
          <Blocks blocks={block.content} source={source} />
        </blockquote>
      );
    const items = block.items.map((item, at) => (
      <li key={at}>
        <Blocks blocks={item} source={source} />
      </li>
    ));
    return block.start === null ? (
      <ul key={at}>{items}</ul>
    ) : (
      <ol key={at} start={block.start}>
        {items}
      </ol>
    );
  });
}

const LIKE_AN_ADDRESS = /^(?:https?:\/\/|www\.|(?:[\w-]+\.)+[a-z]{2,}(?:[/:]|$))/i;
const hostOf = (address: string) => {
  try {
    return new URL(address, "https://this.invalid").host.replace(/^www\./, "");
  } catch {
    return "";
  }
};

/** At the end of a link whose words look like the address of another place: where it really leads. A touch screen shows no title. */
function leadsTo(content: CommentInline[], at: number): string | undefined {
  const hrefAt = (at: number) => {
    const item = content[at];
    return item && "href" in item ? item.href : undefined;
  };
  const href = hrefAt(at);
  if (!href || hrefAt(at + 1) === href) return;
  let from = at;
  while (hrefAt(from - 1) === href) from--;
  const words = content
    .slice(from, at + 1)
    .map((item) => ("text" in item ? item.text : ""))
    .join("")
    .trim();
  if (!LIKE_AN_ADDRESS.test(words)) return;
  // One of this server or a mail address is said whole.
  const host = /^https?:/i.test(href) ? hostOf(href) : "";
  return host && host === hostOf(/^https?:/i.test(words) ? words : `https://${words}`) ? undefined : host || href;
}

function Inline({ item, source, leads }: { item: CommentInline; source: string; leads?: string }) {
  if (item.type === "break") return <br />;
  let shown: ReactNode =
    item.type === "mention" ? (
      <MentionedPerson id={item.userId} />
    ) : item.type === "page" ? (
      <LinkedPage pageId={item.pageId} source={source} />
    ) : item.type === "code" ? (
      <code>{item.text}</code>
    ) : (
      item.text
    );
  if (item.italic) shown = <em>{shown}</em>;
  if (item.bold) shown = <strong>{shown}</strong>;
  if (!("href" in item) || !item.href) return shown;
  // Where it leads can be read by pointing at it, whatever its words say.
  if (item.href.startsWith("/") && !item.href.startsWith("/api/"))
    return (
      <Link to={item.href} title={item.href}>
        {shown}
        {leads && ` (${leads})`}
      </Link>
    );
  return (
    <a href={item.href} title={item.href} target="_blank" rel="noopener noreferrer nofollow">
      {shown}
      {leads && ` (${leads})`}
    </a>
  );
}
