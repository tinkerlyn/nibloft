import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { NodeViewContent, NodeViewWrapper, useEditorState, type NodeViewProps } from "@tiptap/react";
import { ArrowLeft, ArrowRight, Pencil, Plus, Trash2, Ungroup } from "lucide-react";
import { MAX_TAB_TITLE, t } from "@nibloft/shared";
import { Popover } from "../database/Popover";
import { TabsController, addTab, deleteTab, dispatchFromTabBar, moveTab, renameTab, tabKey, tabKeys, tabLabel, tabTitle } from "./tabsBlock";

/** How long a block dragged over a tab waits before that tab opens, to be dropped into it. */
const DRAG_OPEN_DELAY = 450;
/** How far the mouse goes, with its button down on a tab, before the tab is being dragged rather than clicked. */
const DRAG_THRESHOLD = 5;

/**
 * The tabs block in the editor (tabsBlock.ts): its row of tabs and, under it, the open tab's content.
 *
 * - A click opens a tab; a click on the open tab gives its menu (rename, move, delete), as for a database's views.
 *   A double click, or F2, renames it in place. "+" adds a tab.
 * - The row is a tablist: ←/→, Home and End go from tab to tab, ↓ goes into the open tab's content,
 *   Ctrl+Shift+←/→ moves the tab, and undo/redo work as in the page.
 * - Tabs are reordered by dragging them with the mouse, or from their menu. A block dragged over a tab opens it after
 *   a moment, to be dropped into it.
 * - Readers of a read-only page (public links, viewers) switch tabs and nothing else.
 */
export function TabsBlockView({ editor, node, getPos }: NodeViewProps) {
  const [controller] = useState(() => new TabsController(editor.view, getPos));
  controller.getPos = getPos;
  const open = useSyncExternalStore(controller.subscribe, controller.snapshot, controller.snapshot);
  const editable = useEditorState({ editor, selector: ({ editor: e }) => e.isEditable });
  const list = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{ key: string; anchor: HTMLElement } | null>(null);
  const [renaming, setRenamingState] = useState<{ key: string; value: string } | null>(null);
  // The same, read by the handlers: ending a rename blurs the field, which would end it a second time.
  const renamingRef = useRef(renaming);
  const setRenaming = (value: { key: string; value: string } | null) => {
    renamingRef.current = value;
    setRenamingState(value);
  };
  // While a tab is dragged: which one, and the gap it would be dropped in (0: before the first tab).
  const [drag, setDrag] = useState<{ from: number; gap: number } | null>(null);
  const dragged = useRef(false);
  const dragOver = useRef<{ index: number; timer: number } | null>(null);

  useLayoutEffect(() => {
    controller.attach();
    controller.sync();
    return () => controller.detach();
  }, [controller]);
  // The block changed (its tabs, or their titles): the panels follow.
  useLayoutEffect(() => controller.sync());
  useEffect(() => () => window.clearTimeout(dragOver.current?.timer), []);

  const tabs: { key: string; title: string; label: string }[] = [];
  node.forEach((panel, _, i) => tabs.push({ key: tabKey(panel, i), title: tabTitle(panel), label: tabLabel(panel, i) }));
  const active = Math.min(open.index, tabs.length - 1);
  const indexOf = (key: string) => tabs.findIndex((tab) => tab.key === key);

  // The open tab stays in sight in a row that scrolls (phones, narrow columns).
  useLayoutEffect(() => {
    const row = list.current;
    const tab = row?.children[active] as HTMLElement | undefined;
    if (!row || !tab || row.scrollWidth <= row.clientWidth) return;
    if (tab.offsetLeft < row.scrollLeft) row.scrollLeft = tab.offsetLeft - 8;
    else if (tab.offsetLeft + tab.offsetWidth > row.scrollLeft + row.clientWidth) row.scrollLeft = tab.offsetLeft + tab.offsetWidth - row.clientWidth + 8;
  }, [active, tabs.length]);

  const tabButton = (index: number) => list.current?.querySelectorAll<HTMLElement>('[role="tab"]')[index] ?? null;

  /** Opens a tab. The cursor follows when it was in the tab being hidden; `focus` keeps the keys in the row of tabs. */
  function select(index: number, opts: { focus?: boolean; moveSelection?: boolean } = {}) {
    controller.show(index);
    if (opts.moveSelection !== false) controller.moveSelectionInto(index);
    if (opts.focus) requestAnimationFrame(() => tabButton(index)?.focus());
  }

  /** Puts the cursor in the tab's content, to write in it: where it was in that tab, else at its start. */
  function enterPanel(index: number) {
    controller.show(index);
    controller.moveSelectionInto(index, true);
    editor.view.focus();
  }

  function run(make: (blockPos: number) => ReturnType<typeof renameTab>) {
    const b = controller.block();
    const tr = b && make(b.pos);
    if (tr) dispatchFromTabBar(editor.view, tr);
    return !!tr;
  }

  function add() {
    const b = controller.block();
    const added = b && addTab(editor.state, b.pos);
    if (!added) return;
    dispatchFromTabBar(editor.view, added.tr);
    controller.show(added.index);
    controller.moveSelectionInto(added.index, true);
    const key = tabKey(controller.block()!.node.child(added.index), added.index);
    setRenaming({ key, value: "" });
  }

  function move(from: number, to: number, focus = false) {
    if (to < 0 || to >= tabs.length || !run((pos) => moveTab(editor.state, pos, from, to))) return;
    if (focus) requestAnimationFrame(() => tabButton(to)?.focus());
  }

  function remove(index: number) {
    run((pos) => deleteTab(editor.state, pos, index));
    // The tab opened instead (or the content left in the page) takes the keys.
    if (controller.block()) requestAnimationFrame(() => tabButton(controller.snapshot().index)?.focus());
    else editor.view.focus();
  }

  function startRename(index: number) {
    setMenu(null);
    const tab = tabs[index];
    if (tab) setRenaming({ key: tab.key, value: tab.title });
  }

  /**
   * Ends renaming a tab, keeping the new title or not. The keys then go to the tab ("tab"), to its content ("write"),
   * or stay where they went ("none": the field lost the focus to something else).
   */
  function endRename(save: boolean, then: "tab" | "write" | "none") {
    const current = renamingRef.current;
    if (!current) return;
    setRenaming(null);
    const b = controller.block();
    const index = b ? tabKeys(b.node).indexOf(current.key) : -1;
    if (index < 0) return;
    if (save) run((pos) => renameTab(editor.state, pos, index, current.value));
    if (then === "write") enterPanel(index);
    else if (then === "tab") requestAnimationFrame(() => tabButton(index)?.focus());
  }

  function onKeyDown(e: ReactKeyboardEvent, index: number) {
    const last = tabs.length - 1;
    const go = (to: number) => {
      e.preventDefault();
      select(to, { focus: true });
    };
    if (editable && (e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      return move(index, index + (e.key === "ArrowLeft" ? -1 : 1), true);
    }
    const letter = e.key.toLowerCase();
    if (editable && (e.ctrlKey || e.metaKey) && !e.altKey && (letter === "z" || letter === "y")) {
      // Undo and redo from here too: right after a tab is deleted or moved from its menu, the keys are in the row.
      e.preventDefault();
      dispatchFromTabBar(editor.view, () => (letter === "y" || e.shiftKey ? editor.commands.redo() : editor.commands.undo()));
      // The keys go to the tab then open, or to the page when the tabs themselves were undone.
      requestAnimationFrame(() => (list.current?.isConnected ? tabButton(controller.snapshot().index)?.focus() : editor.view.focus()));
      return;
    }
    if (e.key === "ArrowLeft") go(index === 0 ? last : index - 1);
    else if (e.key === "ArrowRight") go(index === last ? 0 : index + 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(last);
    else if (e.key === "ArrowDown" && editable) {
      e.preventDefault();
      enterPanel(index);
    } else if (e.key === "F2" && editable) {
      e.preventDefault();
      startRename(index);
    } else if ((e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) && editable) {
      e.preventDefault();
      setMenu({ key: tabs[index]!.key, anchor: e.currentTarget as HTMLElement });
    }
  }

  /** Reordering with the mouse: the tab is dropped in the gap nearest the pointer. */
  function onPointerDown(e: React.PointerEvent<HTMLButtonElement>, index: number) {
    if (!editable || e.button !== 0 || e.pointerType !== "mouse" || tabs.length < 2) return;
    const startX = e.clientX;
    let gap: number | null = null;
    const gapAt = (x: number) => {
      const buttons = [...(list.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
      return buttons.filter((b) => {
        const r = b.getBoundingClientRect();
        return r.left + r.width / 2 < x;
      }).length;
    };
    const onMove = (ev: PointerEvent) => {
      if (gap === null && Math.abs(ev.clientX - startX) < DRAG_THRESHOLD) return;
      gap = gapAt(ev.clientX);
      setDrag({ from: index, gap });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      setDrag(null);
      if (gap === null) return;
      // The click that ends a drag doesn't open the tab's menu.
      dragged.current = true;
      window.setTimeout(() => (dragged.current = false), 0);
      move(index, gap > index ? gap - 1 : gap);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  /** A block dragged over a closed tab opens it after a moment, to be dropped there. The selection stays: it is what moves. */
  function onDragOver(index: number) {
    if (index === active || dragOver.current?.index === index) return;
    window.clearTimeout(dragOver.current?.timer);
    dragOver.current = { index, timer: window.setTimeout(() => select(index, { moveSelection: false }), DRAG_OPEN_DELAY) };
  }
  function onDragLeave() {
    window.clearTimeout(dragOver.current?.timer);
    dragOver.current = null;
  }

  const menuIndex = menu ? indexOf(menu.key) : -1;
  const dropGap = drag && drag.gap !== drag.from && drag.gap !== drag.from + 1 ? drag.gap : null;

  return (
    <NodeViewWrapper className="nt-tabs" data-tabs-view>
      <div className="nt-tabs-bar" contentEditable={false} data-tabs-bar>
        <div ref={list} role="tablist" aria-label={t("tabsBlock.label")} aria-orientation="horizontal" className="nt-tabs-list" onDragLeave={onDragLeave}>
          {tabs.map((tab, i) =>
            renaming?.key === tab.key && editable ? (
              <input
                key={tab.key}
                autoFocus
                className="nt-tab nt-tab-input"
                value={renaming.value}
                maxLength={MAX_TAB_TITLE}
                placeholder={t("tabsBlock.untitled", { number: i + 1 })}
                aria-label={t("tabsBlock.title")}
                style={{ width: `${Math.min(28, Math.max(8, (renaming.value || tab.label).length + 3))}ch` }}
                onChange={(e) => setRenaming({ key: tab.key, value: e.target.value })}
                onFocus={(e) => e.currentTarget.select()}
                onBlur={() => endRename(true, "none")}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    endRename(true, "write");
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    endRename(false, "tab");
                  }
                }}
                data-tab-rename
              />
            ) : (
              <button
                key={tab.key}
                type="button"
                role="tab"
                id={controller.tabId(i)}
                aria-controls={controller.panelId(i)}
                aria-selected={i === active}
                tabIndex={i === active ? 0 : -1}
                className="nt-tab"
                data-untitled={tab.title ? undefined : ""}
                data-drop={dropGap === i ? "before" : dropGap === tabs.length && i === tabs.length - 1 ? "after" : undefined}
                data-dragging={drag?.from === i && dropGap !== null ? "" : undefined}
                title={editable && i === active ? t("tabsBlock.hint") : tab.label}
                onClick={(e) => {
                  if (dragged.current || e.detail > 1) return;
                  if (i !== active) select(i);
                  else if (editable) setMenu({ key: tab.key, anchor: e.currentTarget });
                }}
                onDoubleClick={() => editable && startRename(i)}
                onContextMenu={(e) => {
                  if (!editable) return;
                  e.preventDefault();
                  if (i !== active) select(i);
                  setMenu({ key: tab.key, anchor: e.currentTarget });
                }}
                onKeyDown={(e) => onKeyDown(e, i)}
                onPointerDown={(e) => onPointerDown(e, i)}
                onDragOver={() => onDragOver(i)}
                data-tab-index={i}
              >
                <span className="nt-tab-label">{tab.label}</span>
              </button>
            ),
          )}
        </div>
        {editable && (
          <button type="button" className="nt-tabs-add" onClick={add} title={t("tabsBlock.add")} aria-label={t("tabsBlock.add")} data-tabs-add>
            <Plus size={16} />
          </button>
        )}
      </div>
      <NodeViewContent className="nt-tabs-panels" />
      {menu && menuIndex >= 0 && editable && (
        <TabMenu
          anchor={menu.anchor}
          index={menuIndex}
          count={tabs.length}
          onClose={() => setMenu(null)}
          onRename={() => startRename(menuIndex)}
          onMove={(dir) => move(menuIndex, menuIndex + dir, true)}
          onDelete={() => remove(menuIndex)}
        />
      )}
    </NodeViewWrapper>
  );
}

/** The menu of a tab: rename, move left or right, delete (the last tab left gives its content back to the page). */
function TabMenu({
  anchor,
  index,
  count,
  onClose,
  onRename,
  onMove,
  onDelete,
}: {
  anchor: HTMLElement;
  index: number;
  count: number;
  onClose: () => void;
  onRename: () => void;
  onMove: (dir: -1 | 1) => void;
  onDelete: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const id = requestAnimationFrame(() => ref.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(id);
  }, []);
  const act = (fn: () => void) => () => {
    onClose();
    fn();
  };
  const item = (id: string, label: string, icon: ReactNode, run: () => void, opts: { disabled?: boolean; danger?: boolean } = {}) => (
    <button
      key={id}
      type="button"
      role="menuitem"
      disabled={opts.disabled}
      onClick={act(run)}
      data-action={id}
      className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-neutral-100 focus:bg-neutral-100 focus:outline-none disabled:opacity-40 disabled:hover:bg-transparent dark:hover:bg-neutral-800 dark:focus:bg-neutral-800 touch:py-2.5 ${opts.danger ? "text-red-600 dark:text-red-400" : ""}`}
    >
      <span className="flex w-5 shrink-0 justify-center text-neutral-500">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );
  return (
    <Popover anchor={anchor} onClose={onClose} width={220}>
      <div
        ref={ref}
        role="menu"
        aria-label={t("tabsBlock.options")}
        data-tab-menu
        onKeyDown={(e) => {
          if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
          e.preventDefault();
          const items = [...(ref.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
          const at = items.indexOf(document.activeElement as HTMLButtonElement);
          items[(at + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
        }}
      >
        {item("rename", t("tabsBlock.rename"), <Pencil size={16} />, onRename)}
        {item("left", t("tabsBlock.moveLeft"), <ArrowLeft size={16} />, () => onMove(-1), { disabled: index === 0 })}
        {item("right", t("tabsBlock.moveRight"), <ArrowRight size={16} />, () => onMove(1), { disabled: index === count - 1 })}
        <div className="my-1 h-px bg-neutral-200 dark:bg-neutral-800" />
        {count > 1
          ? item("delete", t("tabsBlock.delete"), <Trash2 size={16} />, onDelete, { danger: true })
          : item("unwrap", t("tabsBlock.unwrap"), <Ungroup size={16} />, onDelete)}
      </div>
    </Popover>
  );
}
