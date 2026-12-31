import { CreationSplit, useTypedCreation } from "../components/TypedCreation";
import { NewRowControl } from "./NewRowControl";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarPlus, Rss, Settings2, Trash2 } from "lucide-react";
import {
  calendarDateProp,
  calendarSources,
  daysBetween,
  OPTION_COLORS,
  t,
  type CalendarFeed,
  type CalendarFeedInfo,
  type CalendarSource,
  type DatabaseData,
  type DatabaseRow,
  type DateValue,
  type NewRowValues,
  type OptionColor,
} from "@nibloft/shared";
import { mayChange, mayMakeRows, placed } from "./rowRights";
import { api } from "../lib/api";
import { busyRetry, isLost, pollingAfter } from "../lib/busy-read";
import { useModuleOn } from "../lib/modules";
import { moduleQuery } from "../lib/queries";
import { sendOrQueue, useOfflineQueue, withQueuedChanges } from "../lib/offline";
import { pageTitle } from "../lib/tree";
import { CalendarGrid, calendarTypeButton, moveDate, placeRow, type CalendarEntry, type CalendarMode } from "./Calendar";
import { colorLabel, OPTION_CLASSES } from "./format";
import { databaseQuery, dbKey, useDatabaseList } from "./hooks";
import { Popover } from "./Popover";
import { ReadState } from "./ReadState";
import { copyText } from "../lib/browser";
import { useChangePolling } from "../lib/live-stream";
import { pageIcon } from "../lib/icons";
import { toastError } from "../components/Toasts";

export interface Loaded {
  source: CalendarSource;
  data: DatabaseData;
}

/**
 * Databases of calendar sources, as the reader sees them; `hidden` counts those they can't open, `unread` is the first
 * one there is nothing of yet for another reason.
 */
export function useSourceDatabases(sources: CalendarSource[], token: string | null) {
  const { pending, locked } = useOfflineQueue();
  const polling = useChangePolling("database", 5000);
  const queries = useQueries({
    queries: sources.map((s) => ({
      ...(token
        ? {
            queryKey: ["public", token, "database", s.databaseId],
            queryFn: async () => (await api<{ database: DatabaseData }>(`/public/${token}/databases/${s.databaseId}`)).database,
            ...busyRetry,
          }
        : databaseQuery(s.databaseId)),
      select: !token && (pending || locked) ? (data: DatabaseData) => withQueuedChanges(data) : undefined,
      ...(!token && { ...polling, refetchInterval: ({ state }: { state: { error: unknown; data: unknown } }) => pollingAfter(polling.refetchInterval, state) }),
    })),
  });
  const loaded: Loaded[] = sources.flatMap((source, i) => (queries[i]?.data ? [{ source, data: queries[i].data }] : []));
  const missing = queries.filter((q) => !q.data);
  return { loaded, hidden: missing.filter((q) => isLost(q.error)).length, unread: missing.find((q) => !isLost(q.error)) };
}

/** Calendar block: the dated rows of one or several databases, each in its colour, on one calendar. */
export function CalendarBlockView({ node, updateAttributes, editor, extension }: NodeViewProps) {
  const token = extension.options.publicToken as string | null;
  const pageId = extension.options.pageId as string | null;
  const blockId = node.attrs.id as string | null;
  const sources = calendarSources(node.attrs.sources);
  const editable = editor.isEditable && !token;
  const [localMode, setLocalMode] = useState<CalendarMode>(node.attrs.mode === "week" ? "week" : "month");
  const setMode = (mode: CalendarMode) => (editable ? updateAttributes({ mode }) : setLocalMode(mode));
  const mode: CalendarMode = editable ? (node.attrs.mode === "week" ? "week" : "month") : localMode;
  const setSources = (next: CalendarSource[]) => updateAttributes({ sources: next });

  const navigate = useNavigate();
  const qc = useQueryClient();
  const { loaded, hidden, unread } = useSourceDatabases(sources, token);

  const entries = (() => {
    const map = new Map<string, CalendarEntry[]>();
    for (const { source, data } of loaded) {
      const prop = calendarDateProp(data.properties, source.propertyId);
      if (!prop) continue;
      const dated = !token && prop.type === "date";
      for (const row of data.rows) {
        const entry: CalendarEntry = {
          key: `${data.id}:${row.id}`,
          row,
          href: token ? `/p/${token}/${row.id}` : `/page/${row.id}`,
          movable: dated && mayChange(data, row),
          color: source.color,
          hint: pageTitle(data.title),
        };
        placeRow(map, entry, prop);
      }
    }
    return map;
  })();

  // Databases where the reader can add a dated row. Among several, one where they would have to choose a project isn't offered.
  const datable = loaded.filter(({ source, data }) => mayMakeRows(data) && calendarDateProp(data.properties, source.propertyId)?.type === "date");
  const writable = datable.length > 1 ? datable.filter(({ data }) => placed(data, {}) !== "ask") : datable;
  const typed = useTypedCreation(!token && writable.length > 1);
  const [adding, setAdding] = useState<{ day: string; anchor: HTMLElement } | null>(null);
  const prefill = ({ source, data }: Loaded, day: string) => {
    const prop = calendarDateProp(data.properties, source.propertyId)!;
    const row: NewRowValues = { values: { [prop.id]: { start: day, end: null } }, links: {} };
    const theirs = placed(data, row);
    return theirs && theirs !== "ask" ? theirs : row;
  };
  const openRow = (id: string) => navigate(`/page/${id}`);
  const addRow = async ({ data }: Loaded, { values }: NewRowValues) => {
    setAdding(null);
    const { row } = await api<{ row: DatabaseRow }>(`/databases/${data.id}/rows`, {
      method: "POST",
      body: { values },
    });
    await qc.invalidateQueries({ queryKey: dbKey(data.id) });
    openRow(row.id);
  };

  const onMove = async (entry: CalendarEntry, from: string, to: string) => {
    const [databaseId] = entry.key.split(":");
    const item = loaded.find((l) => l.data.id === databaseId);
    const prop = item && calendarDateProp(item.data.properties, item.source.propertyId);
    const value = prop && (entry.row.values[prop.id] as DateValue | null);
    if (!item || !prop || !value) return;
    const next = moveDate(value, daysBetween(from, to));
    try {
      await sendOrQueue(`/databases/${item.data.id}/rows/${entry.row.id}`, { values: { [prop.id]: next } });
    } catch (err) {
      toastError(err);
    }
    await qc.invalidateQueries({ queryKey: dbKey(item.data.id) });
  };

  const feeds = useModuleOn("core_calendar_feeds");
  const [panel, setPanel] = useState<{ kind: "sources" | "feed"; anchor: HTMLElement } | null>(null);
  const tool =
    "flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-neutral-500 hover:bg-neutral-100 hover:text-neutral-800 dark:hover:bg-neutral-800 dark:hover:text-neutral-200";

  return (
    <NodeViewWrapper className="calendar-block my-4" contentEditable={false} data-drag-handle="" data-calendar-block="">
      {sources.length > 0 && (
        <div className="mb-1 flex flex-wrap items-center gap-1.5 text-xs">
          {loaded.map(({ source, data }) => {
            const chip = (
              <span className={`inline-flex max-w-48 items-center truncate rounded px-1.5 py-0.5 ${OPTION_CLASSES[source.color]}`}>
                {pageTitle(data.title)}
              </span>
            );
            // Whoever has only a part of it finds no page of the database behind the link.
            return token || data.partial ? (
              <span key={data.id}>{chip}</span>
            ) : (
              <Link key={data.id} to={`/page/${data.id}`} className="hover:underline">
                {chip}
              </Link>
            );
          })}
          {hidden > 0 && (
            <span className="text-neutral-400">🔒 {t("calendarBlock.hidden", { count: hidden })}</span>
          )}
        </div>
      )}
      {unread?.failureReason && <ReadState read={unread} lost={null} lines={1} className="mb-2" />}
      {sources.length === 0 ? (
        <div className="flex flex-col items-start gap-2 rounded border border-dashed border-neutral-300 px-3 py-4 text-sm text-neutral-500 dark:border-neutral-700">
          <span>📅 {editable ? t("calendarBlock.empty") : t("calendarBlock.emptyReadOnly")}</span>
          {editable && (
            <button
              className="rounded bg-blue-600 px-2 py-1 text-xs text-white hover:bg-blue-700"
              onClick={(e) => setPanel({ kind: "sources", anchor: e.currentTarget })}
            >
              {t("calendarBlock.chooseDatabases")}
            </button>
          )}
        </div>
      ) : (
        <CalendarGrid
          mode={mode}
          onMode={setMode}
          entries={entries}
          onMove={token ? undefined : onMove}
          onAdd={writable.length ? (day, anchor) => (writable.length === 1 ? addRow(writable[0]!, prefill(writable[0]!, day)) : setAdding({ day, anchor })) : undefined}
          wrapAdd={
            writable.length === 1
              ? (day, primary) => (
                  <NewRowControl
                    data={writable[0]!.data}
                    primary={primary}
                    prefill={() => prefill(writable[0]!, day)}
                    add={(row) => void addRow(writable[0]!, row)}
                    onCreated={openRow}
                    toggleClassName={calendarTypeButton}
                  />
                )
              : undefined
          }
          tools={
            <>
              {editable && (
                <button className={tool} onClick={(e) => setPanel({ kind: "sources", anchor: e.currentTarget })}>
                  <Settings2 size={14} /> {t("calendarBlock.sources")}
                </button>
              )}
              {feeds && !token && pageId && blockId && (
                <button className={tool} onClick={(e) => setPanel({ kind: "feed", anchor: e.currentTarget })}>
                  <Rss size={14} /> {t("calendarBlock.subscribe")}
                </button>
              )}
            </>
          }
        />
      )}
      {adding && (
        <Popover anchor={adding.anchor} onClose={() => setAdding(null)} width={220}>
          <div className="px-2 pb-1 pt-1 text-xs font-medium text-neutral-500">{t("calendarBlock.addTo")}</div>
          {writable.map((w) => (
            <CreationSplit
              key={w.data.id}
              types={typed.types}
              onChoice={(type) => {
                if (type === "document") return;
                adding.anchor.focus();
                setAdding(null);
                void typed.choose(type, { databaseId: w.data.id, prefill: prefill(w, adding.day) }, openRow);
              }}
              className="flex items-center"
              primary={
                <button
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
                  onClick={() => addRow(w, prefill(w, adding.day))}
                >
                  <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${OPTION_CLASSES[w.source.color]}`} />
                  <span className="truncate">{pageTitle(w.data.title)}</span>
                </button>
              }
            />
          ))}
        </Popover>
      )}
      {typed.dialog}
      {panel?.kind === "sources" && (
        <SourcesPanel anchor={panel.anchor} sources={sources} loaded={loaded} onChange={setSources} onClose={() => setPanel(null)} />
      )}
      {feeds && panel?.kind === "feed" && pageId && blockId && (
        <FeedPanel anchor={panel.anchor} pageId={pageId} blockId={blockId} onClose={() => setPanel(null)} />
      )}
    </NodeViewWrapper>
  );
}

export function SourcesPanel({
  anchor,
  sources,
  loaded,
  onChange,
  onClose,
}: {
  anchor: HTMLElement;
  sources: CalendarSource[];
  loaded: Loaded[];
  onChange: (sources: CalendarSource[]) => void;
  onClose: () => void;
}) {
  const list = useDatabaseList();
  const [query, setQuery] = useState("");
  const used = new Set(sources.map((s) => s.databaseId));
  const candidates = (list.data ?? []).filter((d) => !used.has(d.id) && pageTitle(d.title).toLowerCase().includes(query.toLowerCase())).slice(0, 8);
  const set = (i: number, patch: Partial<CalendarSource>) => onChange(sources.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const select = "min-w-0 rounded border border-neutral-300 bg-transparent px-1 py-0.5 text-xs dark:border-neutral-700 dark:bg-neutral-900";

  return (
    <Popover anchor={anchor} onClose={onClose} width={340}>
      <div className="px-2 pb-1 pt-1 text-xs font-medium text-neutral-500">{t("calendarBlock.sources")}</div>
      {sources.map((s, i) => {
        const data = loaded.find((l) => l.source.databaseId === s.databaseId)?.data;
        const dates = data?.properties.filter((p) => p.type === "date" || p.type === "created_time" || p.type === "last_edited_time") ?? [];
        const current = data ? calendarDateProp(data.properties, s.propertyId) : undefined;
        return (
          <div key={s.databaseId} className="flex items-center gap-1.5 px-2 py-1 text-sm" data-source={s.databaseId}>
            <select
              aria-label={t("calendarBlock.color")}
              value={s.color}
              onChange={(e) => set(i, { color: e.target.value as OptionColor })}
              className={`w-6 shrink-0 cursor-pointer appearance-none rounded-full text-transparent ${OPTION_CLASSES[s.color]}`}
            >
              {OPTION_COLORS.map((c) => (
                <option key={c} value={c} className="text-neutral-900">
                  {colorLabel(c)}
                </option>
              ))}
            </select>
            <span className="min-w-0 flex-1 truncate">{data ? pageTitle(data.title) : "🔒"}</span>
            {dates.length > 0 && (
              <select
                aria-label={t("calendarBlock.dateProperty")}
                value={current?.id ?? ""}
                onChange={(e) => set(i, { propertyId: e.target.value })}
                className={`max-w-28 ${select}`}
              >
                {dates.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            )}
            {data && !dates.length && <span className="text-xs text-amber-600">{t("calendarBlock.noDate")}</span>}
            <button
              aria-label={t("calendarBlock.remove")}
              onClick={() => onChange(sources.filter((_, j) => j !== i))}
              className="rounded p-1 text-neutral-400 hover:bg-neutral-100 hover:text-red-600 dark:hover:bg-neutral-800"
            >
              <Trash2 size={14} />
            </button>
          </div>
        );
      })}
      <div className="mt-1 border-t border-neutral-200 px-2 pt-2 dark:border-neutral-700">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("calendarBlock.searchDatabase")}
          aria-label={t("calendarBlock.searchDatabase")}
          className="mb-1 w-full rounded border border-neutral-300 bg-transparent px-2 py-1 text-sm dark:border-neutral-700"
        />
        {candidates.map((d) => (
          <button
            key={d.id}
            onClick={() => onChange([...sources, { databaseId: d.id, propertyId: null, color: OPTION_COLORS[(sources.length + 5) % OPTION_COLORS.length]! }])}
            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            <CalendarPlus size={14} className="shrink-0 text-neutral-400" />
            <span className="truncate">
              {pageIcon(d.icon) ?? "🗃"} {pageTitle(d.title)}
            </span>
          </button>
        ))}
        {list.data && !candidates.length && <p className="px-2 py-1.5 text-xs text-neutral-400">{t("calendarBlock.noDatabase")}</p>}
      </div>
    </Popover>
  );
}

/** The reader's private iCal link for this block. */
export function FeedPanel({ anchor, pageId, blockId, onClose }: { anchor: HTMLElement; pageId: string; blockId: string; onClose: () => void }) {
  const qc = useQueryClient();
  const key = ["calendar-feed", pageId, blockId];
  const info = useQuery({ queryKey: key, queryFn: moduleQuery<CalendarFeedInfo>(`/calendar-feeds/${pageId}/${blockId}`) });
  const feed = info.data?.feed;
  const leftOut = info.data?.leftOut ?? [];
  const setFeed = (next: CalendarFeed | null) => qc.setQueryData<CalendarFeedInfo>(key, (known) => ({ leftOut: known?.leftOut ?? [], feed: next }));
  const [copied, setCopied] = useState(false);
  const path = `/calendar-feeds/${pageId}/${blockId}`;
  const create = async () => setFeed((await api<{ feed: CalendarFeed }>(path, { method: "POST" })).feed);
  const remove = async () => {
    await api(path, { method: "DELETE" });
    setFeed(null);
  };
  const btn = "rounded px-2 py-1 text-xs hover:bg-neutral-100 dark:hover:bg-neutral-800";

  return (
    <Popover anchor={anchor} onClose={onClose} width={340}>
      <div className="space-y-2 p-2 text-sm">
        <p className="text-xs text-neutral-500">{t("calendarBlock.feedHelp")}</p>
        {leftOut.length > 0 && (
          <p className="text-xs text-amber-700 dark:text-amber-400">{t("calendarBlock.feedLeftOut", { names: leftOut.map(pageTitle).join(", ") })}</p>
        )}
        {feed === null && (
          <button className="rounded bg-blue-600 px-2 py-1 text-xs text-white hover:bg-blue-700" onClick={create}>
            {t("calendarBlock.createFeed")}
          </button>
        )}
        {feed && (
          <>
            <input
              readOnly
              value={feed.url}
              onFocus={(e) => e.currentTarget.select()}
              aria-label={t("calendarBlock.feedLink")}
              className="w-full rounded border border-neutral-300 bg-transparent px-2 py-1 text-xs dark:border-neutral-700"
            />
            <div className="flex flex-wrap gap-1">
              <button
                className={`${btn} bg-neutral-100 dark:bg-neutral-800`}
                onClick={async () => {
                  setCopied(await copyText(feed.url));
                }}
              >
                {copied ? t("calendarBlock.copied") : t("calendarBlock.copy")}
              </button>
              <a className={`${btn} bg-neutral-100 dark:bg-neutral-800`} href={feed.url.replace(/^https?:/, "webcal:")}>
                {t("calendarBlock.openInApp")}
              </a>
              <button
                className={btn}
                onClick={async () => {
                  await remove();
                  await create();
                  setCopied(false);
                }}
              >
                {t("calendarBlock.resetFeed")}
              </button>
              <button className={`${btn} text-red-600`} onClick={remove}>
                {t("calendarBlock.deleteFeed")}
              </button>
            </div>
            <p className="text-xs text-neutral-400">{t("calendarBlock.feedPrivate")}</p>
          </>
        )}
      </div>
    </Popover>
  );
}
