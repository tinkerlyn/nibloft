import { useState, type DragEvent } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { displayHref, linkCards, safeHref, t, type LinkCard } from "@nibloft/shared";
import { LinkIcon } from "./LinkIcon";
import type { LinkEditorStorage } from "./links";

/** A grid of cards linking to web pages, like a gallery: each opens its page in a new tab. */
export function LinkCardsView({ node, editor, getPos, updateAttributes, selected }: NodeViewProps) {
  const cards = linkCards(node.attrs.cards);
  const editable = editor.isEditable;
  const [dragged, setDragged] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);

  const edit = (index: number) => {
    const pos = getPos();
    const open = (editor.storage as unknown as { linkEditor?: LinkEditorStorage }).linkEditor?.open;
    if (typeof pos === "number" && open) open({ kind: "card", pos, index });
  };
  const remove = (index: number) => {
    const next = cards.filter((_, i) => i !== index);
    if (next.length) return updateAttributes({ cards: next });
    const pos = getPos();
    if (typeof pos === "number")
      editor
        .chain()
        .focus()
        .deleteRange({ from: pos, to: pos + node.nodeSize })
        .run();
  };
  const drop = (e: DragEvent, index: number) => {
    if (dragged === null) return;
    e.preventDefault();
    e.stopPropagation();
    const next = [...cards];
    const [moved] = next.splice(dragged, 1);
    next.splice(index > dragged ? index - 1 : index, 0, moved!);
    setDragged(null);
    setOver(null);
    updateAttributes({ cards: next });
  };

  return (
    <NodeViewWrapper className="link-cards-block my-2" contentEditable={false} data-link-cards="">
      <div className={`link-cards-grid rounded-lg ${selected ? "ring-2 ring-blue-400 ring-offset-2 dark:ring-offset-neutral-950" : ""}`}>
        {cards.map((card, i) => (
          <Card
            key={i}
            card={card}
            editable={editable}
            dropBefore={over === i && dragged !== null && dragged !== i && dragged !== i - 1}
            onEdit={() => edit(i)}
            onRemove={() => remove(i)}
            onDragStart={(e) => {
              setDragged(i);
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("application/x-nibloft-link-card", String(i));
            }}
            onDragOver={(e) => {
              if (dragged === null) return;
              e.preventDefault();
              e.stopPropagation();
              setOver(i);
            }}
            onDrop={(e) => drop(e, i)}
            onDragEnd={() => {
              setDragged(null);
              setOver(null);
            }}
          />
        ))}
        {editable && (
          <button
            type="button"
            onClick={() => edit(cards.length)}
            onDragOver={(e) => {
              if (dragged === null) return;
              e.preventDefault();
              e.stopPropagation();
              setOver(cards.length);
            }}
            onDrop={(e) => drop(e, cards.length)}
            className={`link-card-add flex min-h-24 items-center justify-center gap-1.5 rounded-lg border border-dashed text-sm text-neutral-500 hover:bg-neutral-50 hover:text-neutral-700 dark:hover:bg-neutral-900 dark:hover:text-neutral-300 ${
              over === cards.length && dragged !== null ? "border-blue-400" : "border-neutral-300 dark:border-neutral-700"
            }`}
          >
            <Plus size={15} /> {t("link.addCard")}
          </button>
        )}
      </div>
    </NodeViewWrapper>
  );
}

function Card({
  card,
  editable,
  dropBefore,
  onEdit,
  onRemove,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
}: {
  card: LinkCard;
  editable: boolean;
  dropBefore: boolean;
  onEdit: () => void;
  onRemove: () => void;
  onDragStart: (e: DragEvent) => void;
  onDragOver: (e: DragEvent) => void;
  onDrop: (e: DragEvent) => void;
  onDragEnd: () => void;
}) {
  const href = safeHref(card.href);
  const [brokenImage, setBrokenImage] = useState<string | null>(null);
  const tool =
    "rounded-md bg-white/90 p-1.5 text-neutral-600 shadow-sm hover:bg-white hover:text-neutral-900 dark:bg-neutral-800/90 dark:text-neutral-300 dark:hover:bg-neutral-800";
  return (
    <div
      className={`link-card group relative ${dropBefore ? "link-card-drop" : ""}`}
      data-link-card=""
      draggable={editable}
      onDragStart={editable ? onDragStart : undefined}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
    >
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer nofollow"
        draggable={false}
        title={card.href}
        // In an editable page a link does nothing on its own.
        onClick={(e) => {
          e.preventDefault();
          if (href) window.open(new URL(href, location.href).href, "_blank", "noopener,noreferrer");
        }}
        className="flex h-full flex-col overflow-hidden rounded-lg border border-neutral-200 bg-white text-inherit no-underline transition hover:border-neutral-300 hover:shadow-md dark:border-neutral-800 dark:bg-neutral-900 dark:hover:border-neutral-700"
      >
        {card.image && card.image !== brokenImage && (
          <img
            key={card.image}
            src={card.image}
            alt=""
            draggable={false}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setBrokenImage(card.image)}
            className="aspect-[1.91/1] w-full border-b border-neutral-200 bg-neutral-100 object-cover dark:border-neutral-800 dark:bg-neutral-800"
          />
        )}
        <span className="flex flex-1 flex-col gap-1 p-3">
          <span className="flex items-start gap-1.5 font-medium leading-snug">
            {card.icon && <LinkIcon icon={card.icon} className="mt-[0.2em] h-4 w-4 shrink-0 text-base leading-none" />}
            <span className="line-clamp-2">{card.title || displayHref(card.href) || t("link.untitled")}</span>
          </span>
          {card.description && <span className="line-clamp-3 text-sm text-neutral-500 dark:text-neutral-400">{card.description}</span>}
          <span className="mt-auto truncate pt-1 text-xs text-neutral-400">{displayHref(card.href)}</span>
        </span>
      </a>
      {editable && (
        <span className="absolute top-2 right-2 hidden gap-1 group-hover:flex group-focus-within:flex">
          <button type="button" className={tool} title={t("link.edit")} aria-label={t("link.edit")} onClick={onEdit}>
            <Pencil size={14} />
          </button>
          <button type="button" className={tool} title={t("link.removeCard")} aria-label={t("link.removeCard")} onClick={onRemove}>
            <Trash2 size={14} />
          </button>
        </span>
      )}
    </div>
  );
}
