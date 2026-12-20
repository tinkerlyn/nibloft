import { useEffect, useState, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Bell, BookOpen, ExternalLink, Plus } from "lucide-react";
import { currentLocale, t } from "@nibloft/shared";
import { Button, Field, Select } from "../components/ui";
import { sessionStamp, subscribeToSessionChange } from "../lib/session-change";
import { useSession } from "../lib/session";
import { type BoardPage, type FeedbackBase, type Label, type Roadmap, FeedbackAccessContext, feedbackAccessDenied, feedbackItemPath, useFeedbackPages, useFeedbackQuery, useFeedbackSession } from "./api";
import { PageStatus, Participation, PostList, uniqueById, type PostListProps } from "./lists";
import { FeedbackDetail } from "./FeedbackDetail";
import { FeedbackCompose } from "./FeedbackCompose";
import { FeedbackAccount, PersonalSubmission } from "./FeedbackAccount";
import { FeedbackError, feedbackLink, feedbackMuted } from "./ui";

const accountSections = ["mine", "following", "notifications", "preferences"] as const;
const sectionLabels = { mine: "feedback.mine", following: "feedback.following", notifications: "feedback.inbox", preferences: "feedback.preferences" } as const;
const filters = ["q", "board", "status", "tag", "sort"] as const;

export function FeedbackPage({ base = "/feedback" }: { base?: FeedbackBase }) {
  const { user, loading } = useSession();
  const stamp = useSyncExternalStore(subscribeToSessionChange, sessionStamp, () => "");
  if (loading)
    return (
      <p className="p-6" role="status">
        {t("common.loading")}
      </p>
    );
  return <FeedbackArea key={`${user?.id ?? "anonymous"}:${stamp}`} account={user?.id ?? null} base={base} stamp={stamp} />;
}

function FeedbackArea({ account, base, stamp }: { account: string | null; base: FeedbackBase; stamp: string }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const match = useParams()["*"] ?? "";
  const [sectionOrId, submissionId] = match.split("/");
  const isRoadmap = base === "/roadmap";
  const back = location.state?.feedbackBack;
  const accountSection = accountSections.find((section) => !isRoadmap && (section === sectionOrId || back === `/feedback/${section}`));
  const postId = sectionOrId && (isRoadmap || !accountSections.some((section) => section === sectionOrId)) ? sectionOrId : null;
  const compose = params.has("new") && !postId && !submissionId;
  const session = useFeedbackSession(account, stamp);
  const qc = useQueryClient();
  const [rejectedBinding, setRejectedBinding] = useState<string>();
  const binding = session.data?.sessionBinding;
  useEffect(() => {
    if (feedbackAccessDenied(session.error)) void qc.invalidateQueries({ queryKey: ["me"] });
  }, [qc, session.error]);
  const access = account && binding && binding !== rejectedBinding && !session.isError && session.data?.canParticipate
    ? { account, binding, stamp, onChanged: () => {
      setRejectedBinding(binding);
      void qc.invalidateQueries({ queryKey: ["me"] });
      void session.refetch();
    } }
    : null;
  const enabled = session.data?.enabled;
  const canWrite = !!access;
  const title = t(isRoadmap ? "feedback.roadmap" : "feedback.title");
  const locale = currentLocale();
  const resources = `https://nibloft.com${locale === "en" ? "" : `/${locale}`}/resources`;
  const parentPath = accountSection ? `/feedback/${accountSection}` : base;
  const openPostState = { feedbackBack: parentPath };
  const boardSearch = new URLSearchParams(location.search);
  boardSearch.delete("new");
  const postLink = (id: string) => ({ pathname: feedbackItemPath(base, id), search: params.has("new") ? "" : boardSearch.toString() });
  function closeItem() {
    if (back === parentPath) navigate(-1);
    else navigate({ pathname: parentPath, search: boardSearch.toString() }, { replace: true });
  }
  function closeCompose() {
    setParams(boardSearch, { replace: true });
  }
  return (
    <main className="mx-auto min-w-0 max-w-6xl space-y-6 px-4 py-6 sm:px-8 sm:py-10">
      <header className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
            <p className={`mt-2 ${feedbackMuted}`}>{t(isRoadmap ? "feedback.roadmapSubtitle" : "feedback.subtitle")}</p>
          </div>
          {enabled &&
            (canWrite ? (
              <Button
                type="button"
                className="min-h-11"
                onClick={() =>
                  setParams(
                    (p) => {
                      const next = new URLSearchParams(p);
                      next.set("new", "");
                      return next;
                    },
                    { replace: true },
                  )
                }
              >
                <Plus size={16} aria-hidden /> {t("feedback.new")}
              </Button>
            ) : (
              !account && <Participation session={session.data} />
            ))}
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
          <a className={`inline-flex items-center gap-1 ${feedbackLink}`} href={`${resources}/help-center`}>
            <BookOpen size={15} aria-hidden />
            {t("feedback.helpCenter")}
          </a>
          <a className={`inline-flex items-center gap-1 ${feedbackLink}`} href={`${resources}/changelog`}>
            <ExternalLink size={15} aria-hidden />
            {t("feedback.changelog")}
          </a>
        </div>
      </header>
      {session.isError && <FeedbackError error={session.error} retry={() => void session.refetch()} />}
      {rejectedBinding && <p role="status" className={feedbackMuted}>{t("feedback.sessionRequired")}</p>}
      {session.isPending && (
        <p role="status" className={feedbackMuted}>
          {t("common.loading")}
        </p>
      )}
      {enabled === false && <p className={feedbackMuted}>{t("feedback.disabled")}</p>}
      {enabled && (
        <FeedbackAccessContext.Provider key={access?.binding ?? "public"} value={access}>
          <nav aria-label={t("feedback.sections")} className="flex flex-wrap items-center gap-x-1 gap-y-1 border-b border-neutral-200 dark:border-neutral-800">
            <Section to="/feedback" active={!isRoadmap && !accountSection}>
              {t("feedback.board")}
            </Section>
            <Section to="/roadmap" active={isRoadmap}>
              {t("feedback.roadmap")}
            </Section>
            {account &&
              accountSections.map((section) => (
                <Section key={section} to={`/feedback/${section}`} active={accountSection === section}>
                  {section === "notifications" && <Bell size={15} aria-hidden />}
                  {t(sectionLabels[section])}
                </Section>
              ))}
          </nav>
          {account && !canWrite && <Participation account={account} session={session.data} />}
          {accountSection ? (
            canWrite && account ? (
              <FeedbackAccount key={accountSection} account={account} section={accountSection} postLink={postLink} postState={openPostState} />
            ) : (
              !account && <Participation session={session.data} />
            )
          ) : isRoadmap ? (
            <RoadmapBoard account={account} postLink={postLink} postState={openPostState} />
          ) : (
            <Board account={account} postLink={postLink} postState={openPostState} />
          )}
          {postId && <FeedbackDetail key={postId} id={postId} base={base} account={account} session={session.data} close={closeItem} />}
          {!postId && canWrite && account && accountSection === "mine" && submissionId && (
            <PersonalSubmission
              key={submissionId}
              account={account}
              id={submissionId}
              onClose={closeItem}
              submitted={location.state?.feedbackSubmitted === true}
            />
          )}
          {compose &&
            (canWrite && account ? (
              <FeedbackCompose
                account={account}
                close={closeCompose}
                postLink={postLink}
                submitted={(id) => navigate(`/feedback/mine/${encodeURIComponent(id)}`, { replace: true, state: { feedbackSubmitted: true } })}
              />
            ) : (
              <Participation account={account} session={session.data} />
            ))}
        </FeedbackAccessContext.Provider>
      )}
    </main>
  );
}

function Section({ to, active, children }: { to: string; active: boolean; children: React.ReactNode }) {
  return (
    <Link
      to={to}
      aria-current={active ? "page" : undefined}
      className="inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-t-md border-b-2 border-transparent px-3 text-sm text-neutral-600 hover:bg-neutral-100 focus-visible:outline-blue-500 aria-[current=page]:border-blue-600 aria-[current=page]:font-semibold aria-[current=page]:text-neutral-950 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:aria-[current=page]:text-neutral-50"
    >
      {children}
    </Link>
  );
}

function Board({ account, ...links }: PostListProps & { account: string | null }) {
  const [params, setParams] = useSearchParams();
  const selected = Object.fromEntries(
    filters.flatMap((filter) => {
      const value = params.get(filter);
      return value ? [[filter, value]] : [];
    }),
  );
  const [search, setSearch] = useState<{ routeQuery: string; value: string }>();
  const routeQuery = selected.q ?? "";
  const query = useFeedbackPages<BoardPage>(account, "/posts", selected);
  const metadata = query.data?.pages[0];
  function apply(name: (typeof filters)[number], value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(name, value);
    else next.delete(name);
    setParams(next);
  }
  function clear() {
    const next = new URLSearchParams(params);
    for (const filter of filters) next.delete(filter);
    setSearch(undefined);
    setParams(next);
  }
  const searchValue = search?.routeQuery === routeQuery ? search.value : routeQuery;
  const items = uniqueById(query.data?.pages.flatMap((page) => page.items) ?? []);
  return (
    <section className="space-y-4" aria-label={t("feedback.board")}>
      <form
        className="flex flex-wrap items-end gap-2"
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          apply("q", searchValue.trim());
        }}
      >
        <div className="min-w-36 flex-1">
          <Field
            label={t("feedback.search")}
            type="search"
            value={searchValue}
            onChange={(e) => setSearch({ routeQuery, value: e.target.value })}
            maxLength={120}
          />
        </div>
        <Button type="submit">{t("feedback.searchAction")}</Button>
      </form>
      <div className="flex flex-wrap items-end gap-3">
        <Facet label={t("feedback.boardFilter")} value={selected.board} options={metadata?.boards} onChange={(v) => apply("board", v)} />
        <Facet label={t("feedback.status")} value={selected.status} options={metadata?.statuses} onChange={(v) => apply("status", v)} />
        <Facet label={t("feedback.tag")} value={selected.tag} options={metadata?.tags} onChange={(v) => apply("tag", v)} />
        <label className="grid gap-1 text-sm font-medium">
          {t("feedback.sort")}
          <Select value={selected.sort === "new" ? "new" : "top"} onChange={(e) => apply("sort", e.target.value)}>
            <option value="top">{t("feedback.top")}</option>
            <option value="new">{t("feedback.recent")}</option>
          </Select>
        </label>
        {!!Object.keys(selected).length && (
          <Button variant="ghost" onClick={clear}>
            {t("feedback.clear")}
          </Button>
        )}
      </div>
      {items.length > 0 && <PostList items={items} {...links} />}
      {query.isSuccess && !items.length && (
        <p className={feedbackMuted} role="status">
          {t("feedback.noResults")}
        </p>
      )}
      <PageStatus query={query} />
    </section>
  );
}

function Facet({ label, value = "", options, onChange }: { label: string; value?: string; options?: Label[]; onChange: (value: string) => void }) {
  return (
    <label className="grid max-w-full gap-1 text-sm font-medium">
      {label}
      <Select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{t("feedback.all")}</option>
        {value && !options?.some(({ slug }) => slug === value) && <option value={value}>{value}</option>}
        {options?.map(({ id, slug, name }) => (
          <option key={id} value={slug}>
            {name}
          </option>
        ))}
      </Select>
    </label>
  );
}

function RoadmapBoard({ account, ...links }: PostListProps & { account: string | null }) {
  const query = useFeedbackQuery<Roadmap>(account, "/roadmap");
  return (
    <>
      <PageStatus query={query} />
      {query.isSuccess && !query.data.columns.length && <p className={feedbackMuted}>{t("feedback.noRoadmap")}</p>}
      <div className="grid items-start gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,17rem),1fr))]">
        {query.data?.columns.map((column) => (
          <section key={column.id} className="min-w-0 space-y-3 rounded-xl bg-neutral-100/70 p-3 dark:bg-neutral-900/70">
            <h2 className="px-1 text-sm font-semibold wrap-anywhere">{column.name}</h2>
            {column.items.length ? <PostList items={column.items} {...links} /> : <p className={`px-1 ${feedbackMuted}`}>{t("feedback.noRoadmap")}</p>}
          </section>
        ))}
      </div>
    </>
  );
}
