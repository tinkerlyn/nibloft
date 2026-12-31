import { useEffect, useRef, useState } from "react";
import { SmilePlus } from "lucide-react";
import { COMMENT_REACTIONS, REACTION_SIGNS, t, type CommentInfo, type CommentReaction, type CommentThread, type ReactionSign } from "@nibloft/shared";
import { toastError } from "../components/Toasts";
import { Popover } from "../database/Popover";
import { api } from "../lib/api";
import { useSession } from "../lib/session";
import { useThreadUpdate } from "./queries";

/** None in a copy that was kept for offline before comments had reactions. */
const reactionsOf = (comment: CommentInfo): CommentReaction[] => comment.reactions ?? [];
const namesOf = ({ people }: CommentReaction) => people.map(({ name }) => name).join(", ");
const said = (reaction: CommentReaction) => t("comments.reactedWith", { reaction: t(`comments.reaction.${reaction.sign}`), names: namesOf(reaction) });

/** Gives this comment a sign, or takes one's own back. */
function useReact(comment: CommentInfo, pageId: string) {
  const me = useSession().user?.id;
  const update = useThreadUpdate(pageId);
  const busy = useRef(false);
  const mine = (sign: ReactionSign) => reactionsOf(comment).some((one) => one.sign === sign && one.people.some(({ id }) => id === me));
  async function toggle(sign: ReactionSign) {
    // Of two at once, the answer to the first could come last, without the second.
    if (busy.current) return;
    busy.current = true;
    try {
      await update(() => api<{ thread: CommentThread }>(`/comments/${comment.id}/reactions/${sign}`, { method: mine(sign) ? "DELETE" : "PUT" }));
    } catch (e) {
      toastError(e);
    }
    busy.current = false;
  }
  return { mine, toggle };
}

/** The signs to choose from, for whoever may react, and who gave which. */
function ReactionsMenu({ comment, pageId, canReact, anchor, onClose }: { comment: CommentInfo; pageId: string; canReact: boolean; anchor: HTMLElement; onClose: () => void }) {
  const { mine, toggle } = useReact(comment, pageId);
  const signs = useRef<HTMLDivElement>(null);
  useEffect(() => signs.current?.querySelector("button")?.focus({ preventScroll: true }), []);
  const close = () => {
    anchor.focus({ preventScroll: true });
    onClose();
  };
  const given = reactionsOf(comment);
  return (
    <Popover anchor={anchor} onClose={close} width={244} align="end">
      <div onClick={(e) => e.stopPropagation()} data-reactions-menu>
        {canReact && (
          <div ref={signs} role="group" aria-label={t("comments.react")} className="grid grid-cols-6 gap-0.5">
            {REACTION_SIGNS.map((sign) => (
              <button
                key={sign}
                type="button"
                title={t(`comments.reaction.${sign}`)}
                aria-label={t(`comments.reaction.${sign}`)}
                aria-pressed={mine(sign)}
                onClick={() => {
                  close();
                  void toggle(sign);
                }}
                className="flex h-9 items-center justify-center rounded text-lg outline-none hover:bg-neutral-100 focus-visible:ring-2 focus-visible:ring-blue-500 aria-pressed:bg-blue-100 dark:hover:bg-neutral-800 dark:aria-pressed:bg-blue-950"
              >
                {COMMENT_REACTIONS[sign]}
              </button>
            ))}
          </div>
        )}
        {given.length > 0 && (
          <ul aria-label={t("comments.reactions")} className={`space-y-1 px-1.5 py-1 ${canReact ? "mt-1 border-t border-neutral-200 pt-2 dark:border-neutral-700" : ""}`}>
            {given.map((reaction) => (
              <li key={reaction.sign} className="flex gap-2">
                <span role="img" aria-label={t(`comments.reaction.${reaction.sign}`)}>
                  {COMMENT_REACTIONS[reaction.sign]}
                </span>
                <span className="min-w-0 break-words">{namesOf(reaction)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Popover>
  );
}

export function AddReaction({ comment, pageId }: { comment: CommentInfo; pageId: string }) {
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  return (
    <>
      <button
        type="button"
        data-print-hide
        data-add-reaction
        onClick={(e) => {
          e.stopPropagation();
          setMenu(menu ? null : e.currentTarget);
        }}
        className="rounded p-0.5 text-neutral-400 opacity-0 group-hover:opacity-100 hover:bg-neutral-100 focus:opacity-100 aria-expanded:opacity-100 touch:opacity-100 dark:hover:bg-neutral-800"
        title={t("comments.react")}
        aria-label={t("comments.react")}
        aria-haspopup="true"
        aria-expanded={!!menu}
      >
        <SmilePlus size={14} />
      </button>
      {menu && <ReactionsMenu comment={comment} pageId={pageId} canReact anchor={menu} onClose={() => setMenu(null)} />}
    </>
  );
}

/** The signs under a comment, with how many people gave each. A click gives one too, or takes it back; for a reader it says who they are. */
export function Reactions({ comment, pageId, canReact }: { comment: CommentInfo; pageId: string; canReact: boolean }) {
  const { mine, toggle } = useReact(comment, pageId);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const given = reactionsOf(comment);
  if (!given.length) return null;
  return (
    <div role="group" aria-label={t("comments.reactions")} className="mt-1.5 flex flex-wrap gap-1 pl-7" data-reactions>
      {given.map((reaction) => (
        <button
          key={reaction.sign}
          type="button"
          title={said(reaction)}
          aria-label={said(reaction)}
          aria-pressed={canReact ? mine(reaction.sign) : undefined}
          onClick={(e) => {
            e.stopPropagation();
            if (canReact) void toggle(reaction.sign);
            else setMenu(e.currentTarget);
          }}
          className="flex items-center gap-1 rounded-full border border-neutral-200 px-1.5 py-0.5 text-xs text-neutral-600 tabular-nums outline-none hover:border-neutral-400 focus-visible:ring-2 focus-visible:ring-blue-500 touch:min-h-8 touch:px-2.5 aria-pressed:border-blue-400 aria-pressed:bg-blue-50 aria-pressed:text-blue-700 dark:border-neutral-700 dark:text-neutral-300 dark:aria-pressed:border-blue-700 dark:aria-pressed:bg-blue-950 dark:aria-pressed:text-blue-300"
          data-reaction={reaction.sign}
        >
          <span className="text-sm leading-none">{COMMENT_REACTIONS[reaction.sign]}</span> {reaction.people.length}
        </button>
      ))}
      {menu && <ReactionsMenu comment={comment} pageId={pageId} canReact={false} anchor={menu} onClose={() => setMenu(null)} />}
    </div>
  );
}
