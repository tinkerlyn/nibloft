import { ArrowDown, ArrowDownToLine, ArrowUp, ArrowUpToLine, Check } from "lucide-react";
import { ORDER_STEPS, t, type DatabaseProperty, type RowGroup } from "@nibloft/shared";
import { GroupTitle } from "./grouping";
import { stepLabel, type OrderSteps } from "./ordering";
import { Popover } from "./Popover";

export const STEP_ICONS = { top: ArrowUpToLine, up: ArrowUp, down: ArrowDown, bottom: ArrowDownToLine };

export interface MoveChoice {
  prop: DatabaseProperty;
  groups: RowGroup[];
  /** The group the card is in now. */
  from: string;
  onMove: (to: string) => void;
  more?: () => void;
}

/**
 * Where a card or line can go, for a finger or the keyboard, where it can't be dragged: up and down in its group
 * (`order`), to other columns, and to other rows of columns.
 */
export default function MoveCard({ anchor, choices, order, onClose }: { anchor: HTMLElement; choices: MoveChoice[]; order?: OrderSteps; onClose: () => void }) {
  const steps = order ? ORDER_STEPS.filter((step) => order[step]) : [];
  return (
    <Popover anchor={anchor} onClose={onClose} width={260} align="end">
      <div className="max-h-96 overflow-y-auto" role="menu" aria-label={t("board.moveTo")}>
        {steps.length > 0 && (
          <div role="group" aria-label={t("order.title")}>
            <div className="truncate px-2 py-1 text-xs text-neutral-500">{t("order.title")}</div>
            {steps.map((step, at) => {
              const Icon = STEP_ICONS[step];
              return (
                <button
                  key={step}
                  role="menuitem"
                  autoFocus={!at}
                  onClick={() => {
                    onClose();
                    order![step]!();
                  }}
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-neutral-100 pointer-coarse:min-h-10 dark:hover:bg-neutral-800"
                >
                  <Icon size={14} className="shrink-0 text-neutral-500" />
                  {stepLabel(step)}
                </button>
              );
            })}
          </div>
        )}
        {choices.map(({ prop, groups, from, onMove, more }, i) => (
          <div key={prop.id} role="group" aria-label={prop.name} className={i || steps.length ? "mt-1 border-t border-neutral-200 pt-1 dark:border-neutral-700" : ""}>
            <div className="truncate px-2 py-1 text-xs text-neutral-500">{prop.name}</div>
            {groups.map((group, at) => (
              <button
                key={group.key}
                role="menuitemradio"
                aria-checked={group.key === from}
                autoFocus={!steps.length && !i && !at}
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
