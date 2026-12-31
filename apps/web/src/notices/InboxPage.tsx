import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlarmClock,
  AtSign,
  Bell,
  BellOff,
  CalendarDays,
  Check,
  CircleDot,
  Clock,
  ListFilter,
  MessageSquare,
  Settings,
  SmilePlus,
  Undo2,
  UserCheck,
  Users,
  type LucideIcon,
} from "lucide-react";
import {
  COMMENT_REACTIONS,
  formatDate,
  intlLocale,
  NOTICE_LISTS,
  t,
  type Notice,
  type NoticeGroup,
  type NoticeKind,
  type NoticeList,
  type NoticeOption,
  type NoticesAnswer,
  type Reminder,
} from "@nibloft/shared";
import { Button, ErrorText } from "../components/ui";
import { toastError } from "../components/Toasts";
import { OPTION_CLASSES } from "../database/format";
import { Popover } from "../database/Popover";
import { api } from "../lib/api";
import { disablePush, enablePush, formatMentionDate, pushState, remindersKey, useReminders, type PushState } from "../lib/reminders";
import { pageTitle } from "../lib/tree";
import { laterChoices } from "./later";
import { noticesKey, useNotices } from "./queries";

const PAGE = 30;
/** Seen that long, a notice counts as read. */
const SEEN_AFTER = 1500;
const time = (at: string) => new Date(at).toLocaleString(intlLocale(), { dateStyle: "medium", timeStyle: "short" });

const ICONS: Record<NoticeKind, LucideIcon> = {
  assigned: UserCheck,
  added: Bell,
  entered: ListFilter,
  status: CircleDot,
  due: CalendarDays,
  assignee: Users,
  comment: MessageSquare,
  reaction: SmilePlus,
  reply: MessageSquare,
  mention: AtSign,
  page_mention: AtSign,
  reminder: AlarmClock,
};

/** What happened, in a sentence. */
function sentence({ kind, actorName: name, comment, reactions, date, items }: Notice): string {
  if (kind === "reminder") return t("notices.reminder", { when: formatMentionDate(date!) });
  if (kind === "mention" || kind === "reply" || kind === "page_mention") {
    const key = kind === "reply" ? "comments.repliedToYou" : kind === "mention" ? "comments.mentionedYou" : "mentions.mentionedYou";
    return t(key, { name: name ?? t("mentions.someone") });
  }
  if (items) {
    const what = kind === "entered" ? "importedView" : "imported";
    return name ? t(`notices.by.${what}`, { name, count: items }) : t(`notices.no.${what}`, { count: items });
  }
  if (reactions && reactions.people > 1) return t("notices.peopleReacted", { count: reactions.people });
  const count = comment?.count ?? 1;
  return name ? t(`notices.by.${kind}`, { name, count }) : t(`notices.no.${kind}`, { count });
}

function Chip({ option }: { option: NoticeOption | null }) {
  if (!option) return <span className="text-neutral-500 dark:text-neutral-400">{t("notices.none")}</span>;
  return (
    <span className={`inline-block max-w-full truncate rounded px-1.5 py-0.5 text-xs ${OPTION_CLASSES[option.color]}`}>
      {option.name ?? t("notices.unknown")}
    </span>
  );
}

/** From one value to another. The arrow is read as nothing, so both are named in their order. */
const Change = ({ before, after }: { before: ReactNode; after: ReactNode }) => (
  <span className="flex min-w-0 flex-wrap items-center gap-1.5">
    {before} <span aria-hidden>→</span> {after}
  </span>
);

function Details({ notice: { kind, views, status, due, assignees, comment, reactions, excerpt } }: { notice: Notice }) {
  const people = (key: "added" | "removed") => {
    const { names, others } = assignees![key];
    const all = [...names, ...(others ? [t("notices.others", { count: others })] : [])];
    return all.length ? <span className="block">{t(`notices.${key}`, { names: all.join(", ") })}</span> : null;
  };
  const text = comment?.excerpt ?? excerpt;
  const none = t("notices.none");
  return (
    <>
      {views && <span className="block">{t("notices.view", { count: views.length, names: views.map(({ name }) => name).join(", ") })}</span>}
      {status && <Change before={<Chip option={status.before} />} after={<Chip option={status.after} />} />}
      {due && <Change before={due.before ? formatDate(due.before) : none} after={due.after ? formatDate(due.after) : none} />}
      {/* That one was added oneself is what the sentence says. */}
      {assignees && kind !== "assigned" && people("added")}
      {assignees && people("removed")}
      {reactions && (
        <span className="flex flex-wrap gap-x-3">
          {reactions.signs.map(({ sign, names }) => (
            <span key={sign}>
              <span role="img" aria-label={t(`comments.reaction.${sign}`)}>
                {COMMENT_REACTIONS[sign]}
              </span>{" "}
              {names.join(", ")}
            </span>
          ))}
        </span>
      )}
      {text && <span className="line-clamp-2 break-words">{text}</span>}
    </>
  );
}

const WATCHED = new Set<NoticeKind>(["added", "status", "due", "assignee", "comment"]);

function NoticeLine({ notice, pageId, fresh }: { notice: Notice; pageId: string; fresh: boolean }) {
  const { kind, at, comment, automatic, laterUntil } = notice;
  const Icon = ICONS[kind];
  return (
    <li className={`transition-colors ${fresh ? "bg-blue-50/60 dark:bg-blue-950/25" : ""}`} data-notice={kind} data-unread={fresh || undefined}>
      <Link
        to={comment ? `/page/${pageId}?comment=${comment.threadId}` : `/page/${pageId}`}
        className="flex items-start gap-3 px-3 py-2 outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-inset"
      >
        <Icon size={16} aria-hidden className={`mt-0.5 shrink-0 ${fresh ? "text-blue-600 dark:text-blue-400" : "text-neutral-400"}`} />
        <span className="min-w-0 flex-1 space-y-0.5 text-neutral-600 dark:text-neutral-300">
          <span className="block text-neutral-900 dark:text-neutral-100">
            {sentence(notice)}
            {fresh && <span className="ml-2 rounded-full bg-blue-600 px-1.5 text-[10px] leading-4 font-semibold text-white">{t("notices.unread")}</span>}
          </span>
          <Details notice={notice} />
          <span className="block text-xs text-neutral-500 dark:text-neutral-400">
            {[
              laterUntil ? t("notices.until", { when: time(laterUntil) }) : time(at),
              automatic && t("notices.automatic"),
              WATCHED.has(kind) && t("notices.youWatch"),
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </span>
      </Link>
    </li>
  );
}

type Action = "done" | "later" | "back";

function LaterMenu({ anchor, onPick, onClose }: { anchor: HTMLElement; onPick: (at: Date) => void; onClose: () => void }) {
  const list = useRef<HTMLDivElement>(null);
  const [choices] = useState(() => laterChoices());
  useEffect(() => list.current?.querySelector("button")?.focus({ preventScroll: true }), []);
  const onKey = (e: KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const items = [...list.current!.querySelectorAll("button")];
    items[(items.indexOf(document.activeElement as HTMLButtonElement) + step + items.length) % items.length]?.focus();
  };
  return (
    <Popover anchor={anchor} onClose={onClose} width={280} align="end">
      <div ref={list} role="menu" aria-label={t("notices.remindLater")} onKeyDown={onKey} data-later-menu>
        {choices.map(({ key, at }) => (
          <button
            key={key}
            type="button"
            role="menuitem"
            onClick={() => onPick(at)}
            className="flex w-full items-center justify-between gap-3 rounded px-2 py-1.5 text-left outline-none hover:bg-neutral-100 focus-visible:bg-neutral-100 touch:min-h-11 dark:hover:bg-neutral-800 dark:focus-visible:bg-neutral-800"
          >
            <span>{t(`notices.${key}`)}</span>
            <span className="text-xs text-neutral-500 dark:text-neutral-400">
              {at.toLocaleString(intlLocale(), { weekday: "short", hour: "2-digit", minute: "2-digit" })}
            </span>
          </button>
        ))}
      </div>
    </Popover>
  );
}

function Group({
  group,
  fresh,
  list,
  onAct,
}: {
  group: NoticeGroup;
  fresh: Set<string>;
  list: NoticeList;
  onAct: (action: Action, group: NoticeGroup, at?: Date) => void;
}) {
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const { pageId, title, icon, key, notices } = group;
  const name = `${key ? `${key} ` : ""}${pageTitle(title)}`;
  const button = (Icon: LucideIcon, label: string, onClick: (e: React.MouseEvent<HTMLButtonElement>) => void, more = {}) => (
    <Button
      type="button"
      variant="ghost"
      className="shrink-0 px-2 py-1 touch:min-h-11 touch:min-w-11"
      onClick={onClick}
      title={label}
      aria-label={`${label}: ${name}`}
      {...more}
    >
      <Icon size={16} aria-hidden /> <span className="hidden sm:inline">{label}</span>
    </Button>
  );
  return (
    <li className="overflow-hidden rounded-lg border border-neutral-200 text-sm dark:border-neutral-800" data-notice-group={pageId}>
      <div className="flex items-center gap-1 border-b border-neutral-200 bg-neutral-50 py-1 pr-1 pl-3 dark:border-neutral-800 dark:bg-neutral-800/40">
        <h2 className="min-w-0 flex-1">
          <Link
            to={`/page/${pageId}`}
            data-group-link
            className="flex items-center gap-2 rounded py-1 font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-blue-500"
          >
            <span aria-hidden className="shrink-0">
              {icon ?? "📄"}
            </span>
            {key && <span className="shrink-0 text-xs text-neutral-500 tabular-nums dark:text-neutral-400">{key}</span>}
            <span className="truncate">{pageTitle(title)}</span>
          </Link>
        </h2>
        {list === "open" &&
          button(Clock, t("notices.remindLater"), (e) => setMenu(e.currentTarget), { "aria-haspopup": "menu", "aria-expanded": !!menu, "data-later": "" })}
        {list === "later" && button(Undo2, t("notices.bringBack"), () => onAct("back", group), { "data-back": "" })}
        {list !== "done" && button(Check, t("reminders.done"), () => onAct("done", group), { "data-done": "" })}
      </div>
      <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
        {notices.map((notice) => (
          <NoticeLine key={notice.id} notice={notice} pageId={pageId} fresh={fresh.has(notice.id) || (list === "open" && notice.unread)} />
        ))}
      </ul>
      {menu && (
        <LaterMenu
          anchor={menu}
          onClose={() => {
            menu.focus();
            setMenu(null);
          }}
          onPick={(at) => {
            setMenu(null);
            onAct("later", group, at);
          }}
        />
      )}
    </li>
  );
}

/** Of what is hidden, what the server's list still has. The rest is forgotten: put off until later, it comes back. */
export function stillListed(gone: ReadonlySet<string>, { groups }: NoticesAnswer): ReadonlySet<string> {
  const listed = new Set(groups.flatMap(({ notices }) => notices.map(({ id }) => id)));
  const left = [...gone].filter((id) => listed.has(id));
  return left.length === gone.size ? gone : new Set(left);
}

/** Everything somebody was told, by the page or item it is about, and the reminders still to come. */
export function InboxPage() {
  const qc = useQueryClient();
  const [list, setList] = useState<NoticeList>("open");
  const [limit, setLimit] = useState(PAGE);
  const { data, error, isPlaceholderData } = useNotices(list, limit);
  // What was marked done or put off here, until the server's list says so: an answer under way may still have it.
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (data) setGone((old) => stillListed(old, data));
  }, [data]);
  // What was unread when it was first shown stays marked for this visit.
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const root = useRef<HTMLUListElement>(null);
  const tabs = useRef<HTMLDivElement>(null);
  const groups = (data?.groups ?? []).filter(({ notices }) => !notices.every(({ id }) => gone.has(id)));
  const open = list === "open" ? groups.flatMap(({ notices }) => notices) : [];
  const unread = open.flatMap((notice) => (notice.unread ? [notice.id] : [])).join(",");
  // Reminders stay unread until they are done.
  const toRead = open.flatMap((notice) => (notice.unread && notice.kind !== "reminder" ? [notice.id] : [])).join(",");

  const act = async (path: "read" | "done" | "later", body: object) => {
    try {
      await api(`/notices/${path}`, { method: "POST", body });
    } catch (e) {
      setGone(new Set());
      toastError(e);
    }
    await Promise.all([qc.invalidateQueries({ queryKey: noticesKey }), path !== "read" && qc.invalidateQueries({ queryKey: remindersKey })]);
  };

  useEffect(() => {
    if (unread) setFresh((old) => new Set([...old, ...unread.split(",")]));
  }, [unread]);
  useEffect(() => {
    if (!toRead) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Seen, so not in a tab behind others.
    const see = () => {
      clearTimeout(timer);
      if (document.visibilityState === "visible") timer = setTimeout(() => void act("read", { ids: toRead.split(",") }), SEEN_AFTER);
    };
    see();
    document.addEventListener("visibilitychange", see);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", see);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toRead]);

  function onAct(action: Action, group: NoticeGroup, at?: Date) {
    const ids = group.notices.map(({ id }) => id);
    // The next group takes its place, and the focus.
    const links = groupLinks();
    const index = groups.indexOf(group);
    (links[index + 1] ?? links[index - 1] ?? tabs.current?.querySelector<HTMLElement>("[aria-pressed=true]"))?.focus();
    setGone((old) => new Set([...old, ...ids]));
    void act(action === "done" ? "done" : "later", action === "done" ? { ids } : { ids, until: at?.toISOString() ?? null });
  }
  const groupLinks = () => [...(root.current?.querySelectorAll<HTMLElement>("[data-group-link]") ?? [])];
  /** Up and down go from group to group; Tab goes through all there is. */
  const onKey = (e: KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step || e.defaultPrevented || !(e.target as Element).closest("[data-notice-group]")) return;
    const links = groupLinks();
    const at = links.findIndex((link) => link.closest("[data-notice-group]")!.contains(e.target as Node));
    const next = links[at + step];
    if (!next) return;
    e.preventDefault();
    next.focus();
    next.scrollIntoView({ block: "nearest" });
  };
  const choose = (next: NoticeList) => {
    setList(next);
    setLimit(PAGE);
    setGone(new Set());
  };
  const shown = open.filter(({ kind }) => kind !== "reminder");

  return (
    <div className="mx-auto max-w-3xl px-(--nt-gutter) py-(--nt-gutter-y)">
      <div className="mb-4 flex items-center justify-between gap-2">
        <h1 className="text-2xl font-bold">{t("reminders.title")}</h1>
        <Link
          to="/account/notifications"
          title={t("notices.settings")}
          aria-label={t("notices.settings")}
          className="flex items-center justify-center rounded-md p-2 text-neutral-500 outline-none hover:bg-neutral-100 focus-visible:ring-2 focus-visible:ring-blue-500 touch:min-h-11 touch:min-w-11 dark:text-neutral-400 dark:hover:bg-neutral-800"
          data-notice-settings
        >
          <Settings size={18} aria-hidden />
        </Link>
      </div>
      <PushSwitch />
      <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1">
        <div ref={tabs} role="group" aria-label={t("reminders.title")} className="flex gap-1">
          {NOTICE_LISTS.map((each) => (
            <Button
              key={each}
              type="button"
              variant="ghost"
              aria-pressed={list === each}
              onClick={() => choose(each)}
              className="px-3 py-1.5 touch:min-h-11 aria-pressed:bg-neutral-200 aria-pressed:text-neutral-900 dark:aria-pressed:bg-neutral-700 dark:aria-pressed:text-white"
              data-notice-list={each}
            >
              {t(`notices.${each}`)}
            </Button>
          ))}
        </div>
        {shown.length > 0 && (
          <div className="flex flex-wrap gap-1 sm:ml-auto">
            {shown.some(({ unread }) => unread) && (
              <Button type="button" variant="ghost" className="px-2 py-1.5 touch:min-h-11" onClick={() => void act("read", {})} data-read-all>
                {t("notices.readAll")}
              </Button>
            )}
            {shown.some(({ unread }) => !unread) && (
              <Button type="button" variant="ghost" className="px-2 py-1.5 touch:min-h-11" onClick={() => void act("done", { read: true })} data-done-read>
                {t("notices.doneRead")}
              </Button>
            )}
          </div>
        )}
      </div>
      {!data && error && <ErrorText error={error} />}
      {data && !groups.length && !data.more && (
        <p className="mb-8 text-sm text-neutral-600 dark:text-neutral-400" data-inbox-empty>
          {t(list === "open" ? "notices.emptyOpen" : list === "later" ? "notices.emptyLater" : "notices.emptyDone")}
        </p>
      )}
      <ul ref={root} onKeyDown={onKey} className="mb-4 space-y-3" data-inbox={list}>
        {groups.map((group) => (
          <Group key={group.pageId} group={group} fresh={fresh} list={list} onAct={onAct} />
        ))}
      </ul>
      {data?.more && (
        <Button type="button" variant="ghost" className="mb-8" disabled={isPlaceholderData} onClick={() => setLimit(limit + PAGE)}>
          {t("notices.more")}
        </Button>
      )}
      {list === "open" && <Upcoming />}
    </div>
  );
}

/** The reminders that aren't due yet, soonest first. */
function Upcoming() {
  const qc = useQueryClient();
  const { data, isSuccess } = useReminders();
  const upcoming = (data ?? []).filter((r) => !r.due);
  if (isSuccess && !data.length) return <p className="mt-6 text-sm text-neutral-500 dark:text-neutral-400">{t("reminders.empty")}</p>;
  if (!upcoming.length) return null;

  async function dismiss(r: Reminder) {
    qc.setQueryData<Reminder[]>(remindersKey, (old) => old?.filter((x) => x.id !== r.id));
    try {
      await api(`/reminders/${r.id}/dismiss`, { method: "POST" });
    } catch (e) {
      toastError(e);
    }
    await qc.invalidateQueries({ queryKey: remindersKey });
  }

  return (
    <section className="mt-8">
      <h2 className="mb-2 text-sm font-medium tracking-wide text-neutral-500 uppercase dark:text-neutral-400">{t("reminders.upcoming")}</h2>
      <ul className="divide-y divide-neutral-200 rounded-lg border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800" data-reminders>
        {upcoming.map((r) => (
          <li key={r.id} className="flex items-start gap-3 px-3 py-2 text-sm" data-reminder={r.id}>
            <AlarmClock size={16} aria-hidden className="mt-0.5 shrink-0 text-neutral-400" />
            <Link to={`/page/${r.pageId}`} className="min-w-0 flex-1">
              <span className="block font-medium">{formatMentionDate(r.date)}</span>
              {r.text && <span className="block truncate text-neutral-600 dark:text-neutral-300">{r.text}</span>}
              <span className="block truncate text-xs text-neutral-500 dark:text-neutral-400">
                {r.pageIcon ?? "📄"} {pageTitle(r.pageTitle)} · {t("reminders.at", { when: time(r.remindAt) })}
              </span>
            </Link>
            <Button variant="ghost" onClick={() => void dismiss(r)} title={t("reminders.done")} aria-label={t("reminders.done")}>
              <Check size={14} /> <span className="hidden sm:inline">{t("reminders.done")}</span>
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Notifications on this device, even with the app closed. */
function PushSwitch() {
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void pushState().then(setState);
  }, []);
  if (!state) return null;

  async function run(action: () => Promise<PushState>) {
    setBusy(true);
    try {
      setState(await action());
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  }

  const box =
    "mb-6 flex flex-wrap items-center gap-2 rounded-lg bg-neutral-100 px-3 py-2 text-sm text-neutral-600 dark:bg-neutral-800/60 dark:text-neutral-300";
  if (state === "on")
    return (
      <div className={box} data-push="on">
        <Bell size={14} /> {t("reminders.notifyActive")}
        <Button variant="ghost" className="ml-auto" disabled={busy} onClick={() => run(disablePush)}>
          <BellOff size={14} /> {t("reminders.notifyOff")}
        </Button>
      </div>
    );
  if (state === "off")
    return (
      <div className="mb-6" data-push="off">
        <Button disabled={busy} onClick={() => run(enablePush)}>
          <Bell size={14} /> {t("reminders.notifyOn")}
        </Button>
      </div>
    );
  return (
    <p className={box} data-push={state}>
      <BellOff size={14} />{" "}
      {state === "denied" ? t("reminders.notifyDenied") : state === "insecure" ? t("reminders.notifyInsecure") : t("reminders.notifyUnsupported")}
    </p>
  );
}
