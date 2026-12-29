import type { ReactNode } from "react";
import { Link, Navigate, useLocation, useParams } from "react-router-dom";
import { Download, ExternalLink, FileText } from "lucide-react";
import { intlLocale, t, type FileInfo } from "@nibloft/shared";
import { isPdfFile, useFileInfo } from "../lib/reader";
import { ApiError } from "../lib/api";
import { blockContentAction, captureContentAccess, contentLinkEvents } from "../lib/content-access";
import { useOpenResource } from "../lib/open-resource";
import { attachmentAccessId } from "../lib/resource-authorization";
import { useWorkspacePolicy } from "../lib/client-policy";
import { MenuButton } from "../components/SidebarLayout";
import { PageGlyph } from "../lib/icons";
import { pageTitle } from "../lib/tree";
import { formatSize } from "../editor/nodes";
import { lazyPart } from "../components/LazyPart";
import { code } from "../lib/screens";

// The reader and PDF.js load only when a PDF is opened.
const Reader = lazyPart(
  code(() => import("../reader/Reader")),
  (m) => m.default,
  { fallback: <ReaderFallback />, frame: (notice) => <NoReader>{notice}</NoReader> },
);

/** /file/:attachmentId — a file attached to a page: PDFs open in the reader, other files show a card to download them. */
export function FilePage() {
  const { attachmentId = "" } = useParams();
  const info = useFileInfo(attachmentId);
  useOpenResource(attachmentAccessId(attachmentId), info.data && [info.data.page.id]);
  useWorkspacePolicy(info.isError ? undefined : info.data?.workspace.id);
  const location = useLocation();
  if (info.isError) {
    const missing = info.error instanceof ApiError && (info.error.status === 404 || info.error.status === 403);
    return (
      <NoReader>
        <p className="m-auto p-6 text-center text-sm text-neutral-500" data-file-missing>
          {missing ? t("reader.notFound") : info.error.message}
        </p>
      </NoReader>
    );
  }
  if (!info.data) return <ReaderFallback />;
  if (!isPdfFile(info.data.file)) return <FileCard info={info.data} />;
  // A File page is its PDF: links to the PDF (search results, quotes) open the page, at the same place.
  if (info.data.page.pageType === "file") return <Navigate replace to={`/page/${info.data.page.id}${location.search}${location.hash}`} />;
  return <Reader info={info.data} />;
}

/** The place of the reader when it shows no document: the button of the menu stays, for a phone. */
function NoReader({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full flex-col">
      <header className="flex h-11 items-center px-(--nt-bar-gutter)">
        <MenuButton />
      </header>
      <div className="m-auto">{children}</div>
    </div>
  );
}

function ReaderFallback() {
  return <div role="status" aria-label={t("common.loading")} className="h-full bg-neutral-100 dark:bg-neutral-950" />;
}

/** A file the reader can't show: what it is, where it belongs, and how to get it. */
function FileCard({ info }: { info: FileInfo }) {
  const { file } = info;
  const allowed = captureContentAccess(attachmentAccessId(file.id), info.workspace.id);
  const guard = (event: React.SyntheticEvent) => blockContentAction(allowed, event);
  const links = contentLinkEvents(allowed);
  const image = /^image\/(png|jpeg|gif|webp|avif)$/.test(file.mimeType);
  const date = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium" }).format(new Date(file.createdAt));
  return (
    <div className="flex h-full flex-col" onCopyCapture={guard} onCutCapture={guard} onDragStartCapture={guard} onContextMenuCapture={guard}>
      <header className="flex h-11 shrink-0 items-center gap-1 border-b border-neutral-200 px-(--nt-bar-gutter) text-sm text-neutral-500 dark:border-neutral-800">
        <MenuButton />
        <Link to={`/page/${info.page.id}`} className="truncate rounded px-1 hover:bg-neutral-100 dark:hover:bg-neutral-800">
          <PageGlyph icon={info.page.icon} kind={info.page.kind as "page"} pageType={info.page.pageType} generic={false} /> {pageTitle(info.page.title)}
        </Link>
      </header>
      <div className="flex flex-1 items-start justify-center overflow-y-auto p-6 sm:pt-16">
        <div className="w-full max-w-md rounded-xl border border-neutral-200 bg-white p-5 shadow-sm dark:border-neutral-800 dark:bg-neutral-900" data-file-card>
          {image && <img src={`${file.url}?w=640`} alt="" className="mb-4 max-h-80 w-full rounded-lg bg-neutral-50 object-contain dark:bg-neutral-950" />}
          <div className="flex items-start gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-neutral-100 text-neutral-500 dark:bg-neutral-800">
              <FileText size={20} />
            </span>
            <div className="min-w-0">
              <p className="truncate font-medium" title={file.filename}>
                {file.filename}
              </p>
              <p className="text-xs text-neutral-500">
                {formatSize(file.size)} · {date}
              </p>
            </div>
          </div>
          <div className="mt-4 flex gap-2">
            <a
              href={`${file.url}?download`}
              download={file.filename}
              {...links}
              className="inline-flex items-center gap-2 rounded-md bg-neutral-900 px-3 py-2 text-sm font-medium text-white hover:bg-neutral-700 dark:bg-white dark:text-neutral-900 dark:hover:bg-neutral-200"
            >
              <Download size={15} /> {t("reader.download")}
            </a>
            <a
              href={file.url}
              target="_blank"
              rel="noopener"
              {...links}
              className="inline-flex items-center gap-2 rounded-md px-3 py-2 text-sm font-medium text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800"
            >
              <ExternalLink size={15} /> {t("reader.openOriginal")}
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}
