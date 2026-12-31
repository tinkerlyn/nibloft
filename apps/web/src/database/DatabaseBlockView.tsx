import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { Link } from "react-router-dom";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Link2 } from "lucide-react";
import { atLeast, type DatabaseData, type ViewOwner } from "@nibloft/shared";
import { api } from "../lib/api";
import { busyRetry, isLost } from "../lib/busy-read";
import { pageTitle } from "../lib/tree";
import { pageIcon } from "../lib/icons";
import { DatabaseTable, DatabaseViews } from "./DatabaseTable";
import { dbKey, useDatabase, useDatabaseList } from "./hooks";
import { BlockMenu, TitleRow, blockLook, titleTextProps, useBlockOpen, type Head } from "./BlockLook";
import type { Chrome } from "./ViewBar";
import { ReadState } from "./ReadState";
import { t } from "@nibloft/shared";

/** Database embedded in a page's content. */
export function DatabaseBlockView({ node, extension, editor, updateAttributes }: NodeViewProps) {
  const pageId = node.attrs.pageId as string | null;
  const token = extension.options.publicToken as string | null;
  const hostId = extension.options.pageId as string | null;
  const linkId = node.attrs.linkId as string | null;
  // A linked view's own views: they belong to this block in this page.
  const owner = node.attrs.linked && hostId && linkId ? { pageId: hostId, blockId: linkId } : null;
  const look = blockLook(node.attrs);
  const chrome: Chrome = { hideViews: look.hideViews, hideTools: look.hideTools };
  const [open, setOpen] = useBlockOpen(`${token ?? hostId ?? ""}:${linkId ?? pageId ?? ""}`);
  const head: Head = {
    look,
    fold: look.collapsible ? { open, toggle: () => setOpen(!open) } : null,
    // Only the page's editors change how the block is shown.
    menu: editor.isEditable ? <BlockMenu look={look} onChange={(patch) => updateAttributes(patch)} /> : null,
  };
  return (
    <NodeViewWrapper className="database-block" contentEditable={false} data-drag-handle="" data-linked-view={node.attrs.linked ? "" : undefined}>
      {/* Let cards, calendar entries and table rows/columns start their native drags before
          Tiptap's wrapper can replace the drag image and select the whole block. */}
      <div onDragStart={(event) => event.stopPropagation()}>
        {node.attrs.linked && !pageId && !token ? (
          <LinkedViewSetup editable={editor.isEditable} onPick={(id) => updateAttributes({ pageId: id })} />
        ) : !pageId ? (
          <div className="rounded border border-dashed border-neutral-300 px-3 py-2 text-sm text-neutral-500 dark:border-neutral-700">🔒 {t("database.private")}</div>
        ) : token ? (
          <PublicDatabase id={pageId} token={token} owner={owner} chrome={chrome} head={head} />
        ) : node.attrs.linked ? (
          <LinkedDatabase id={pageId} owner={owner} chrome={chrome} head={head} />
        ) : (
          <LiveDatabase id={pageId} chrome={chrome} head={head} />
        )}
      </div>
    </NodeViewWrapper>
  );
}

/** Whether the rows show: a collapsible block that is folded keeps only its title. */
const showsRows = (head: Head) => !head.fold || head.fold.open;

function Heading({ title, to, head }: { title: string; to?: string; head: Head }) {
  const { look } = head;
  const text = (
    <>
      {!look.hideIcon && "🗃 "}
      <span {...titleTextProps(look)}>{pageTitle(title)}</span>
    </>
  );
  return (
    <TitleRow head={head}>
      <span className="min-w-0 truncate">
        {to && !look.hideLink ? (
          <Link to={to} className="hover:underline">
            {text}
          </Link>
        ) : (
          text
        )}
      </span>
    </TitleRow>
  );
}

function LiveDatabase({ id, chrome, head }: { id: string; chrome: Chrome; head: Head }) {
  // Shares the cache with the table below, so this costs no extra request.
  const db = useDatabase(id);
  return (
    <>
      {db.data && (atLeast(db.data.role, "editor") ? <EditableHeading data={db.data} head={head} /> : <Heading title={db.data.title} to={db.data.partial ? undefined : `/page/${id}`} head={head} />)}
      {showsRows(head) && <DatabaseTable id={id} compact chrome={chrome} />}
    </>
  );
}

function EditableHeading({ data, head }: { data: DatabaseData; head: Head }) {
  const qc = useQueryClient();
  const [title, setTitle] = useState(data.title);
  const { look } = head;
  const text = titleTextProps(look);
  const save = async () => {
    if (title === data.title) return;
    await api(`/pages/${data.id}`, { method: "PATCH", body: { title } });
    await Promise.all([qc.invalidateQueries({ queryKey: dbKey(data.id) }), qc.invalidateQueries({ queryKey: ["pages"] }), qc.invalidateQueries({ queryKey: ["page", data.id] })]);
  };
  return (
    <TitleRow head={head}>
      {!look.hideIcon && <span>🗃</span>}
      <input
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        placeholder={t("common.untitled")}
        aria-label={t("database.titleLabel")}
        data-color={text["data-color"]}
        style={text.style}
        className={`min-w-0 flex-1 bg-transparent outline-none placeholder:text-neutral-400 ${text.className}`}
      />
      {!look.hideLink && (
        <Link data-print-hide to={`/page/${data.id}`} title={t("database.openFull")} className="rounded p-1 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-neutral-800">
          <ExternalLink size={16} />
        </Link>
      )}
    </TitleRow>
  );
}

/**
 * A database shown with views of its own. The title is the original's, and leads to it: renaming it here would rename
 * the database everywhere.
 */
function LinkedDatabase({ id, owner, chrome, head }: { id: string; owner: ViewOwner | null; chrome: Chrome; head: Head }) {
  const db = useDatabase(id, owner);
  if (isLost(db.error)) return <div className="rounded border border-dashed border-neutral-300 px-3 py-2 text-sm text-neutral-500 dark:border-neutral-700">🔒 {t("linkedView.unavailable")}</div>;
  return (
    <>
      {db.data && <LinkedHeading title={db.data.title} icon={db.data.icon} to={db.data.partial ? undefined : `/page/${id}`} head={head} />}
      {showsRows(head) && <DatabaseTable id={id} compact owner={owner} chrome={chrome} />}
    </>
  );
}

function LinkedHeading({ title, icon, to, head }: { title: string; icon: string | null; to?: string; head: Head }) {
  const { look } = head;
  const props = titleTextProps(look);
  const text = (
    <>
      {!look.hideIcon && <span>{pageIcon(icon) ?? "🗃"}</span>}
      <span {...props} className={`truncate ${props.className}`}>
        {pageTitle(title)}
      </span>
    </>
  );
  return (
    <TitleRow head={head} className="gap-1.5">
      {!look.hideIcon && (
        <span title={t("linkedView.hint")} className="text-neutral-400" data-print-hide>
          <Link2 size={16} />
        </span>
      )}
      {to && !look.hideLink ? (
        <Link to={to} title={t("linkedView.openOriginal")} className="flex min-w-0 items-center gap-1.5 hover:underline">
          {text}
        </Link>
      ) : (
        <span className="flex min-w-0 items-center gap-1.5">{text}</span>
      )}
    </TitleRow>
  );
}

/** Choosing the database a new linked view shows. */
function LinkedViewSetup({ editable, onPick }: { editable: boolean; onPick: (id: string) => void }) {
  const list = useDatabaseList();
  const [query, setQuery] = useState("");
  if (!editable)
    return <div className="rounded border border-dashed border-neutral-300 px-3 py-2 text-sm text-neutral-500 dark:border-neutral-700">{t("linkedView.none")}</div>;
  const norm = (v: string) => v.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const databases = (list.data ?? []).filter((d) => norm(pageTitle(d.title)).includes(norm(query)));
  return (
    <div className="rounded border border-neutral-200 p-2 text-sm dark:border-neutral-700">
      <div className="mb-1 flex items-center gap-1.5 px-1 font-medium">
        <Link2 size={14} className="text-neutral-400" /> {t("linkedView.choose")}
      </div>
      <input
        autoFocus
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t("linkedView.search")}
        aria-label={t("linkedView.search")}
        className="mb-1 w-full rounded border border-neutral-200 bg-transparent px-2 py-1.5 outline-none focus:border-neutral-400 dark:border-neutral-700"
      />
      <div className="max-h-64 overflow-y-auto">
        {databases.map((d) => (
          <button key={d.id} onClick={() => onPick(d.id)} className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-neutral-100 dark:hover:bg-neutral-800">
            <span className="w-4 text-center">{pageIcon(d.icon) ?? "🗃"}</span>
            <span className="truncate">{pageTitle(d.title)}</span>
          </button>
        ))}
        {list.isLoading && <p className="px-2 py-1 text-neutral-400">{t("common.loading")}</p>}
        {list.data && !databases.length && <p className="px-2 py-1 text-neutral-500">{t("relation.none")}</p>}
      </div>
    </div>
  );
}

export function PublicDatabase({ id, token, owner, chrome, head }: { id: string; token: string; owner?: ViewOwner | null; chrome?: Chrome; head?: Head }) {
  const suffix = owner ? `?${new URLSearchParams({ page: owner.pageId, block: owner.blockId })}` : "";
  const q = useQuery({
    queryKey: ["public", token, "database", id, owner?.pageId ?? null, owner?.blockId ?? null],
    queryFn: async () => (await api<{ database: DatabaseData }>(`/public/${token}/databases/${id}${suffix}`)).database,
    ...busyRetry,
  });
  // One the link doesn't show leaves no trace; what was already read stays.
  if (!q.data) return <ReadState read={q} lost={null} className="py-4" />;
  // A database page shared on its own: its usual title, nothing to fold.
  const shown = head ?? { look: blockLook({}), fold: null };
  return (
    <>
      {owner ? <LinkedHeading title={q.data.title} icon={q.data.icon} head={shown} /> : <Heading title={q.data.title} head={shown} />}
      {showsRows(shown) && <DatabaseViews data={q.data} compact chrome={chrome} rowHref={(r) => `/p/${token}/${r.id}`} fileUrl={(f) => `/api/public/${token}/attachments/${f}`} />}
    </>
  );
}
