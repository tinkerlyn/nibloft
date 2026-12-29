import { Check } from "lucide-react";
import { t, type DatabaseProperty, type RowGroup } from "@nibloft/shared";
import { GroupTitle } from "./grouping";
import { Popover } from "./Popover";

export interface MoveChoice {
  prop: DatabaseProperty;
  groups: RowGroup[];
  /** The group the card is in now. */
  from: string;
  onMove: (to: string) => void;
  more?: () => void;
}

/** The columns a card can go to, and the rows of columns: for a finger or the keyboard, where cards can't be dragged. */
export default function MoveCard({ anchor, choices, onClose }: { anchor: HTMLElement; choices: MoveChoice[]; onClose: () => void }) {
  return (
    <Popover anchor={anchor} onClose={onClose} width={260} align="end">
      <div className="max-h-96 overflow-y-auto" role="menu" aria-label={t("board.moveTo")}>
        {choices.map(({ prop, groups, from, onMove, more }, i) => (
          <div key={prop.id} role="group" aria-label={prop.name} className={i ? "mt-1 border-t border-neutral-200 pt-1 dark:border-neutral-700" : ""}>
            <div className="truncate px-2 py-1 text-xs text-neutral-500">{prop.name}</div>
            {groups.map((group, at) => (
              <button
                key={group.key}
                role="menuitemradio"
                aria-checked={group.key === from}
                autoFocus={!i && !at}
                onClick={() => {
                  onClose();
                  if (group.key !== from) onMove(group.key);
                }}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-neutral-100 pointer-coarse:min-h-10 dark:hover:bg-neutral-800"
              >
                <GroupTitle group={group} prop={prop} />
                {group.key === from && <Check size={14} className="ml-auto shrink-0 text-blue-600" />}
              </button>
            ))}
            {more && (
              <button
                role="menuitem"
                onClick={more}
                className="w-full rounded px-2 py-1.5 text-left text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
              >
                {t(i ? "board.moreLanes" : "board.moreColumns")}
              </button>
            )}
          </div>
        ))}
      </div>
    </Popover>
  );
}
