import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { CellValue, CoverCredit, DatabaseProperty, PageSummary, PropertiesView, RelatedRow } from "@nibloft/shared";
import { api } from "../lib/api";
import { busyRetry } from "../lib/busy-read";
import { buildTree, pageTitle, type TreeNode } from "../lib/tree";
import type { RowKeys } from "@nibloft/shared/row-keys";
import type { JSONContent } from "@tiptap/core";
import { PublicContent } from "../editor/PublicContent";
import { ReadState } from "../database/ReadState";
import { ReadOnlyCell } from "../database/Cell";
import { PropertyLabel } from "../database/RowProperties";
import { PropertySections } from "../database/PropertySections";
import type { ArrangedSection } from "@nibloft/shared/page-arrangement";
import { PublicDatabase } from "../database/DatabaseBlockView";
import { cellHasValue, hasDocumentBody, t } from "@nibloft/shared";
import { MobileBar, SidebarLayout } from "../components/SidebarLayout";
import { CoverBanner } from "../components/PageCover";
import { PageGlyph } from "../lib/icons";
import { ChunkErrorBoundary } from "../components/ChunkErrorBoundary";
import type { ItemMarks } from "@nibloft/shared/link-kinds";
import type { EmbedProvider } from "../plugins/embeds";
import { DatabasePluginWorkspace } from "../plugins/resourceScope";
import { useCode } from "../lib/screens";
import { Opening, WaitContext, type Wait } from "../page-types/Opening";
import { PublicFrame } from "../page-types/PublicFrame";
import { publicSurfaces, type PublicSurfaceCode, type PublicSurfaceProps } from "../page-types/registry";
import { hasTypedBody } from "../page-types/type";
import { answerOf, isTemporary, isUnavailable, lockOf, PublicLock, type Answer } from "./PublicLock";

/** Read-only view of a page published with a public link. Works without an account. */
export function PublicPage() {
  const { token = "", pageId } = useParams();
  const qc = useQueryClient();
  const link = ["public", token];
  const site = useQuery({
    queryKey: link,
    queryFn: () => answerOf(api<{ root: PageSummary; pages: PageSummary[] }>(`/public/${token}`)),
    ...busyRetry,
  });
  const listed = site.data?.content;
  const currentId = pageId ?? listed?.root.id;
  const pageQuery = useQuery({
    queryKey: ["public", token, currentId],
    queryFn: async () => {
      const answer = await answerOf(
        api<{
          page: PageSummary & {
            updatedAt: string;
            content: JSONContent | null;
            embeds?: EmbedProvider[];
            items?: ItemMarks;
            row: PublicRow | null;
            fullWidth: boolean;
            propertiesView?: PropertiesView;
            cover: string | null;
            coverPosition: number;
            coverCredit?: CoverCredit | null;
            description?: string;
            body?: unknown;
          };
        }>(`/public/${token}/pages/${currentId}`).then((res) => res.page),
      );
      const { refusal } = answer;
      const locked = lockOf(refusal);
      if ((locked || isUnavailable(refusal)) && qc.getQueryData<Answer<unknown>>(link)?.content) {
        // A password or an expiry is the whole link's. A missing page may be only that, or the link was taken down since
        // its pages were listed. Either way, ask again for the link itself.
        if (locked) qc.setQueryData<Answer<unknown>>(link, { refusal });
        void qc.invalidateQueries({ queryKey: link, exact: true });
      }
      return answer;
    },
    enabled: !!currentId,
    ...busyRetry,
  });

  // The code of a Notebook, Whiteboard or PDF comes with its page, not after it.
  const listedType = [listed?.root, ...(listed?.pages ?? [])].find((p) => p?.id === currentId)?.pageType;
  useEffect(() => void publicSurfaces.get(listedType ?? "")?.preload(), [listedType]);

  if (site.isLoading && !site.failureReason) return null;
  const refusal = site.data?.refusal;
  const lock = lockOf(refusal);
  if (lock)
    return (
      <PublicLock
        key={token}
        lock={lock}
        unlockPath={`/public/${token}/unlock`}
        unavailable={t("public.unavailableHelp")}
        onUnlocked={() => qc.invalidateQueries({ queryKey: link }, { throwOnError: true })}
      />
    );
  // A passing failure doesn't take away what is already shown, nor does it undo a refusal.
  if (!listed) {
    const problem = refusal ?? site.failureReason;
    return (
      <div className="flex h-full items-center justify-center p-8 text-center text-neutral-500">
        <div>
          {isTemporary(problem) ? (
            <ReadState read={site} lost={null} lines={2} />
          ) : (
            <>
              <h1 className="text-xl font-semibold text-neutral-900 dark:text-neutral-100">{t("public.unavailable")}</h1>
              <p className="mt-2">{t("public.unavailableHelp")}</p>
            </>
          )}
        </div>
      </div>
    );
  }
  const { root, pages } = listed;
  const tree = buildTree([root, ...pages]);

  const page = { data: pageQuery.data?.content, refusal: pageQuery.data?.refusal };
  // A lock was the link's, which is open again by now: only what the page answers next counts.
  const pageProblem = !lockOf(page.refusal) ? (page.refusal ?? pageQuery.error) : pageQuery.isFetching ? null : (pageQuery.error ?? page.refusal);

  const surface = publicSurfaces.get(page.data?.pageType ?? "");

  const content = (
    <DatabasePluginWorkspace.Provider value={undefined}>
      {page.data?.cover && <CoverBanner cover={page.data.cover} position={page.data.coverPosition} credit={page.data.coverCredit} />}
      <div
        className={`mx-auto pb-24 ${page.data?.cover ? "pt-6" : "pt-(--nt-gutter-y)"} ${page.data?.fullWidth ? "max-w-none px-(--nt-gutter-full)" : page.data?.kind === "database" || surface ? "max-w-6xl px-(--nt-gutter)" : "max-w-3xl px-(--nt-gutter)"}`}
      >
        {page.data && (
          <>
            {(page.data.icon || hasTypedBody(page.data)) && (
              <div className="mb-2 text-5xl">
                <PageGlyph icon={page.data.icon} kind={page.data.kind} pageType={page.data.pageType} size={40} generic={false} />
              </div>
            )}
            <h1 className="text-3xl font-bold sm:text-4xl">{pageTitle(page.data.title)}</h1>
            {page.data.row && <PublicRowProperties row={page.data.row} token={token} rowId={page.data.id} view={page.data.propertiesView ?? "all"} />}
            {page.data.kind === "database" && page.data.description && (
              <p className="mt-2 whitespace-pre-wrap text-sm text-neutral-600 dark:text-neutral-300">{page.data.description}</p>
            )}
            {page.data.kind === "database" && (
              <div className="mt-6">
                <PublicDatabase id={page.data.id} token={token} />
              </div>
            )}
            {hasTypedBody(page.data) && (
              <div className="mt-6">
                {surface ? (
                  <ChunkErrorBoundary resetOn={page.data.id}>
                    <PublicSurface key={page.data.id} code={surface} page={page.data} token={token} body={page.data.body} />
                  </ChunkErrorBoundary>
                ) : (
                  <p className="text-sm text-neutral-500">{t("page.typeUnavailablePublic")}</p>
                )}
              </div>
            )}
            {hasDocumentBody(page.data) && page.data.content && (
              <div className="mt-6">
                <PublicContent content={page.data.content} token={token} pageId={page.data.id} embeds={page.data.embeds} items={page.data.items} />
              </div>
            )}
          </>
        )}
        {!pageQuery.data && isTemporary(pageQuery.failureReason) ? (
          <ReadState read={pageQuery} lost={null} />
        ) : isTemporary(pageProblem) ? (
          <p className="text-neutral-500">{pageProblem.message}</p>
        ) : (
          pageProblem && !page.data && <p className="text-neutral-500">{t("page.notFound")}</p>
        )}
      </div>
      {(page.data || pageProblem) && <footer className="pb-8 text-center text-xs text-neutral-400">{t("public.footer")}</footer>}
    </DatabasePluginWorkspace.Provider>
  );

  // A single page needs no sidebar.
  if (!pages.length)
    return (
      <main data-pane-scroller className="h-full overflow-y-auto">
        {content}
      </main>
    );
  return (
    <SidebarLayout
      sidebar={
        <div className="flex-1 overflow-y-auto p-2">
          <PublicTree nodes={tree} token={token} currentId={currentId} rootId={root.id} />
        </div>
      }
    >
      <div data-pane-scroller className="h-full overflow-y-auto">
        <MobileBar />
        {content}
      </div>
    </SidebarLayout>
  );
}

/** A Notebook, Whiteboard or PDF. Its code isn't waited for with Suspense, which shows a loading state for 300 ms at least. */
function PublicSurface({ code, ...props }: PublicSurfaceProps & { code: PublicSurfaceCode }) {
  const [wait] = useState<Wait>(() => ({ since: performance.now() }));
  const Surface = useCode(code)?.default;
  return (
    <WaitContext.Provider value={wait}>
      {Surface ? (
        <Surface {...props} />
      ) : (
        <PublicFrame>
          <Opening type={props.page.pageType} />
        </PublicFrame>
      )}
    </WaitContext.Provider>
  );
}

interface PublicRow {
  properties: DatabaseProperty[];
  /** How the row's page is arranged, of what is sent. Absent: one list. */
  sections?: ArrangedSection[];
  values: Record<string, CellValue>;
  keys?: RowKeys;
  related: Record<string, RelatedRow>;
  rollupTargets: Record<string, DatabaseProperty | null>;
}

function PublicRowProperties({ row, token, rowId, view }: { row: PublicRow; token: string; rowId: string; view: PropertiesView }) {
  // The row's own choice in its page menu: all its properties, only those with a value, or none.
  const shown = row.properties.filter((p) => p.type !== "title" && view !== "hidden" && (view === "all" || cellHasValue(p, row.values[p.id])));
  if (!shown.length) return null;
  const line = (p: DatabaseProperty) => (
    <div key={p.id} className="flex items-start gap-2">
      <PropertyLabel prop={p} />
      <div className="min-w-0 flex-1">
        <ReadOnlyCell
          data={{ ...row, people: {} }}
          prop={p}
          row={{ id: rowId, values: row.values, keys: row.keys }}
          rowHref={(id) => `/p/${token}/${id}`}
          fileUrl={(id) => `/api/public/${token}/attachments/${id}`}
        />
      </div>
    </div>
  );
  const byId = new Map(shown.map((p) => [p.id, p]));
  const sections = row.sections?.flatMap((section) => {
    const propertyIds = section.propertyIds.filter((id) => byId.has(id));
    return propertyIds.length ? [{ ...section, propertyIds }] : [];
  });
  return (
    <div className="mt-4 space-y-0.5 border-b border-neutral-200 pb-4 text-sm dark:border-neutral-800">
      {sections ? (
        <PropertySections databaseId="public" sections={sections}>
          {(id) => line(byId.get(id)!)}
        </PropertySections>
      ) : (
        shown.map(line)
      )}
    </div>
  );
}

function PublicTree({ nodes, token, currentId, rootId, depth = 0 }: { nodes: TreeNode[]; token: string; currentId?: string; rootId: string; depth?: number }) {
  return (
    <ul>
      {nodes.map(({ page, children }) => (
        <li key={page.id}>
          <Link
            to={page.id === rootId ? `/p/${token}` : `/p/${token}/${page.id}`}
            className={`flex items-center gap-1.5 rounded px-2 py-1 text-sm ${page.id === currentId ? "bg-neutral-200/80 font-medium dark:bg-neutral-800" : "hover:bg-neutral-200/50 dark:hover:bg-neutral-800/60"}`}
            style={{ paddingLeft: 8 + depth * 12 }}
          >
            <span className="w-4 shrink-0 text-center">
              <PageGlyph icon={page.icon} kind={page.kind} pageType={page.pageType} />
            </span>
            <span className="truncate">{pageTitle(page.title)}</span>
          </Link>
          {children.length > 0 && <PublicTree nodes={children} token={token} currentId={currentId} rootId={rootId} depth={depth + 1} />}
        </li>
      ))}
    </ul>
  );
}
