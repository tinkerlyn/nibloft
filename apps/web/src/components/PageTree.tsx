import { createContext, memo, useMemo, useRef, useState, type DragEvent, type RefObject } from "react";
import { createPath, useLocation, useMatch, useNavigate } from "react-router-dom";
import { replaceEqualDeep } from "@tanstack/react-query";
import { MoreHorizontal } from "lucide-react";
import type { PageSummary } from "@nibloft/shared";
import { api } from "../lib/api";
import { useRefreshPages } from "../lib/queries";
import { buildTree, pageTitle, type TreeNode } from "../lib/tree";
import { currentLocale, hasDocumentBody, t } from "@nibloft/shared";
import { PageMenu, type MenuAnchor } from "./PageMenu";
import { TreeActions, TreeArrow } from "./TreeRow";
import { NewPageControl } from "./TypedCreation";
import { isTypedBody, PageGlyph } from "../lib/icons";
import { movePage } from "../database/newReaders";
import { DRAG_SPACE_TYPE, PendingSpaceMoveDialog, readDraggedSpace, type PendingSpaceMove } from "./SpaceMove";
import { toastError } from "./Toasts";

export const DRAG_TYPE = "application/x-nibloft-page";
/** A starred page dragged from the favorites. */
export const FAVORITE_TYPE = "application/x-nibloft-favorite";

type DropZone = "before" | "inside" | "after";

interface TreeProps {
  /** Pages of the whole tree. */
  pages: PageSummary[];
  workspaceId: string;
  /** False for read-only trees (no add, trash or drag). */
  editable: boolean;
}

interface ItemProps extends Omit<TreeProps, "pages"> {
  node: TreeNode;
  depth: number;
  breadcrumb: readonly PageSummary[];
  /** The page on screen, when it is this one or one below it. */
  current?: string;
  /** The language: the session can bring another one, chosen in another tab or on another device. */
  locale: string;
  /** What only handlers need: always the latest, without drawing the entries again when it changes. */
  tree: RefObject<{ pages: PageSummary[]; go: (id: string) => void }>;
}

/** The pages of the tree, for the open menu. */
const TreePages = createContext<PageSummary[]>([]);

const currentIn = (node: TreeNode, id?: string): string | undefined =>
  id && (node.page.id === id || node.children.some((child) => currentIn(child, id))) ? id : undefined;

/**
 * A space's pages. The tree itself is drawn on every navigation and change to the pages; an entry only when something it
 * shows changed. So an entry must not use the router's hooks (`Link` and `useNavigate` included): each one follows the
 * address.
 */
export function PageTree({ pages, ...props }: TreeProps) {
  const nodes = useMemo(() => buildTree(pages), [pages]);
  const current = useMatch("/page/:id/*")?.params.id;
  const here = createPath(useLocation());
  const navigate = useNavigate();
  const tree = useRef<ItemProps["tree"]["current"]>(null!);
  // As a link does: the page already on screen is not added to the history again.
  tree.current = { pages, go: (id) => navigate(`/page/${id}`, { replace: here === `/page/${id}` }) };
  if (nodes.length === 0) return <p className="px-2.5 py-1.5 text-xs text-neutral-400">{t("tree.empty")}</p>;
  return (
    <TreePages.Provider value={pages}>
      <ul className="space-y-0.5">
        {nodes.map((n) => (
          <TreeItem key={n.page.id} node={n} depth={0} breadcrumb={[]} current={currentIn(n, current)} locale={currentLocale()} tree={tree} {...props} />
        ))}
      </ul>
    </TreePages.Provider>
  );
}

/** Each read of the list brings new objects: what they say is compared. */
const TreeItem = memo(PageTreeItem, (before, after) => replaceEqualDeep(before, after) === before);

function isInside(all: PageSummary[], pageId: string, ancestorId: string): boolean {
  const byId = new Map(all.map((p) => [p.id, p]));
  let cur = byId.get(pageId);
  while (cur) {
    if (cur.id === ancestorId) return true;
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return false;
}

function PageTreeItem({ node, depth, workspaceId, editable, breadcrumb, current, locale, tree }: ItemProps) {
  const [open, setOpen] = useState(false);
  const [drop, setDrop] = useState<DropZone | null>(null);
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [pending, setPending] = useState<PendingSpaceMove | null>(null);
  const refresh = useRefreshPages();
  const { page, children } = node;
  const canHaveSubpages = hasDocumentBody(page);
  const glyph = <PageGlyph icon={page.icon} kind={page.kind} pageType={page.pageType} />;

  async function rename(title: string) {
    setRenaming(false);
    if (title === page.title) return;
    await api(`/pages/${page.id}`, { method: "PATCH", body: { title } }).catch(toastError);
    await refresh();
  }

  function zoneFor(e: DragEvent<HTMLElement>): DropZone {
    const rect = e.currentTarget.getBoundingClientRect();
    const y = (e.clientY - rect.top) / rect.height;
    if (!canHaveSubpages) return y < 0.5 ? "before" : "after";
    return y < 0.25 ? "before" : y > 0.75 ? "after" : "inside";
  }

  async function onDrop(e: DragEvent<HTMLElement>) {
    e.preventDefault();
    const zone = zoneFor(e);
    setDrop(null);
    const draggedId = e.dataTransfer.getData(DRAG_TYPE);
    if (!draggedId || draggedId === page.id || isInside(tree.current.pages, page.id, draggedId)) return;
    // From another space's tree: asked first, since who can see it changes.
    const source = readDraggedSpace(e.dataTransfer);
    const crossing = !!source && source.workspaceId !== workspaceId;
    let body: { parentId: string | null; index?: number };
    if (zone === "inside") {
      body = { parentId: page.id };
      setOpen(true);
    } else {
      const siblings = tree.current.pages.filter((p) => p.parentId === page.parentId && p.id !== draggedId).sort((a, b) => a.position - b.position);
      const idx = siblings.findIndex((p) => p.id === page.id);
      body = { parentId: page.parentId, index: zone === "before" ? idx : idx + 1 };
    }
    if (crossing) {
      setPending({ page: { id: draggedId, title: source.title, workspaceId: source.workspaceId }, to: workspaceId, ...body });
      return;
    }
    await movePage(draggedId, body).catch(toastError);
    await refresh();
  }

  const dropStyle =
    drop === "inside"
      ? "bg-blue-100 dark:bg-blue-950"
      : drop === "before"
        ? "shadow-[inset_0_2px_0_#3b82f6]"
        : drop === "after"
          ? "shadow-[inset_0_-2px_0_#3b82f6]"
          : "";

  return (
    <li>
      <div
        className={`nt-tree-row ${dropStyle}`}
        style={{ paddingLeft: depth * 12 }}
        draggable={editable}
        onDragStart={(e) => {
          e.dataTransfer.setData(DRAG_TYPE, page.id);
          e.dataTransfer.setData(DRAG_SPACE_TYPE, JSON.stringify({ workspaceId: page.workspaceId, title: page.title }));
          e.dataTransfer.effectAllowed = "move";
        }}
        onDragOver={(e) => {
          if (!editable || !e.dataTransfer.types.includes(DRAG_TYPE)) return;
          e.preventDefault();
          setDrop(zoneFor(e));
        }}
        onDragLeave={() => setDrop(null)}
        onDrop={onDrop}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
      >
        <TreeArrow name={pageTitle(page.title)} expanded={open} disabled={!children.length} onToggle={() => setOpen(!open)} />
        {renaming ? (
          <input
            autoFocus
            defaultValue={page.title}
            aria-label={t("common.rename")}
            className="min-w-0 flex-1 rounded border border-blue-500 bg-white px-1 py-0.5 text-sm outline-none dark:bg-neutral-900"
            onFocus={(e) => e.currentTarget.select()}
            onBlur={(e) => void rename(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") setRenaming(false);
            }}
          />
        ) : (
          <>
            {/* Keep one-tap page navigation. On touch the icon reveals this row's actions. */}
            <button
              type="button"
              className="nt-tree-reveal hidden h-11 min-w-8 shrink-0 items-center justify-center text-sm touch:flex"
              aria-label={`${t("page.options")} · ${pageTitle(page.title)}`}
              onClick={(e) => e.currentTarget.focus({ preventScroll: true })}
            >
              {glyph}
            </button>
            <a
              href={`/page/${page.id}`}
              aria-current={current === page.id ? "page" : undefined}
              onClick={(e) => {
                if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                e.preventDefault();
                tree.current.go(page.id);
              }}
              className={`flex min-w-0 flex-1 items-center gap-2.5 rounded-md px-1.5 py-1.5 text-sm touch:min-h-11 ${current === page.id ? "font-medium" : ""}`}
            >
              <span className={`shrink-0 text-center touch:hidden ${page.icon && isTypedBody(page.pageType) ? "min-w-4" : "w-4"}`}>{glyph}</span>
              <span className="truncate">{pageTitle(page.title)}</span>
            </a>
          </>
        )}
        <TreeActions>
          <button
            className="nt-tree-action"
            onClick={(e) => setMenu(e.currentTarget)}
            title={t("page.options")}
            aria-label={t("page.options")}
            aria-haspopup="menu"
            aria-expanded={!!menu}
          >
            <MoreHorizontal size={16} />
          </button>
          {editable && canHaveSubpages && (
            <NewPageControl
              workspaceId={workspaceId}
              parentId={page.id}
              parentTitle={page.title}
              parentBreadcrumb={breadcrumb}
              onCreated={(id) => {
                setOpen(true);
                tree.current.go(id);
              }}
            />
          )}
        </TreeActions>
      </div>
      {pending && <PendingSpaceMoveDialog move={pending} onClose={() => setPending(null)} />}
      {menu && (
        <TreePages.Consumer>
          {(all) => <PageMenu page={page} all={all} anchor={menu} editable={editable} onClose={() => setMenu(null)} onRename={() => setRenaming(true)} />}
        </TreePages.Consumer>
      )}
      {open && children.length > 0 && (
        <ul className="nt-unfold mt-0.5 space-y-0.5">
          {children.map((c) => (
            <TreeItem
              key={c.page.id}
              node={c}
              depth={depth + 1}
              workspaceId={workspaceId}
              editable={editable}
              breadcrumb={[...breadcrumb, page]}
              current={currentIn(c, current)}
              locale={locale}
              tree={tree}
            />
          ))}
        </ul>
      )}
    </li>
  );
}
