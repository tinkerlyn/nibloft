import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, FileUp, LayoutTemplate, Plus } from "lucide-react";
import { atLeast, matchTitle, OPTIONAL_PAGE_TYPES, t, type DatabaseData, type KnownPageType, type NewRowValues } from "@nibloft/shared";
import { api, ApiError, createFilePage, createPage, isOfflineError, useOnline } from "../lib/api";
import { createSurface } from "../lib/create-surface";
import { storageChanged } from "../lib/client-policy";
import { checkFilePageRetry } from "../lib/draft-access";
import { canUseOfflineOwner } from "../lib/offline";
import { authorizedPageWorkspace } from "../lib/offline-authorization";
import { useSession } from "../lib/session";
import { useCapabilities } from "../lib/capabilities";
import { canBrowse, writableSpace } from "../lib/gallery";
import { keys, useRefreshPages, useWorkspaces } from "../lib/queries";
import { randomId } from "../lib/browser";
import { PageTypeIcon, pageTypeLabel } from "../page-types/PageTypeIcon";
import { ActionMenu, actionItem } from "./ActionMenu";
import { TemplateGallery } from "./TemplateGallery";
import { Button, Field, Modal } from "./ui";
import { YourStorage } from "./YourStorage";

type Destination = { workspaceId: string; parentId?: string } | { databaseId: string; prefill: NewRowValues };
type OptionalType = (typeof OPTIONAL_PAGE_TYPES)[number];

export const creationTypeLabel = (type: KnownPageType) => (type === "file" ? t("typedCreate.file") : pageTypeLabel(type));

export function useTypedCreation(enabled = true) {
  const { user } = useSession();
  const { creatable } = useCapabilities(enabled);
  const types = OPTIONAL_PAGE_TYPES.filter((type) => creatable.includes(type));
  const refresh = useRefreshPages();
  const qc = useQueryClient();
  const [upload, setUpload] = useState<{ destination: Destination; onCreated?: (id: string) => void } | null>(null);
  const working = useRef(false);

  const created = (id: string, destination: Destination, onCreated?: (id: string) => void) => {
    void refresh();
    if ("databaseId" in destination) void qc.invalidateQueries({ queryKey: ["database"] });
    onCreated?.(id);
  };

  const choose = async (type: OptionalType, destination: Destination, onCreated?: (id: string) => void) => {
    if (type === "file") {
      setUpload({ destination, onCreated });
      return;
    }
    if (working.current || !user) return;
    working.current = true;
    try {
      const active = () => canUseOfflineOwner(user.id);
      const id =
        "databaseId" in destination
          ? await createSurface(user.id, type, `/databases/${destination.databaseId}/rows`, destination.databaseId, { ...destination.prefill }, active)
          : await createSurface(
              user.id,
              type,
              "/pages",
              JSON.stringify([destination.workspaceId, destination.parentId]),
              {
                workspaceId: destination.workspaceId,
                parentId: destination.parentId ?? null,
                title: "",
                linkInParent: false,
              },
              active,
            );
      created(id, destination, onCreated);
    } catch (error) {
      alert(error instanceof Error ? error.message : String(error));
    } finally {
      working.current = false;
    }
  };

  const dialog =
    upload &&
    createPortal(
      <FileUploadDialog
        destination={upload.destination}
        onDismiss={() => setUpload(null)}
        onCreated={(page) => {
          qc.setQueryData(keys.page(page.id), page);
          setUpload(null);
          created(page.id, upload.destination, upload.onCreated);
        }}
      />,
      document.body,
    );
  return { types, choose, dialog };
}

function creationItems(types: readonly KnownPageType[], close: () => void, onChoice: (type: KnownPageType) => void) {
  return types.map((type) => (
    <button
      key={type}
      type="button"
      role="menuitem"
      className={actionItem}
      onClick={() => {
        close();
        onChoice(type);
      }}
    >
      <PageTypeIcon type={type} className="size-4" />
      {creationTypeLabel(type)}
    </button>
  ));
}

/** Database rows keep their primary action and a separate menu of optional types. */
export function CreationSplit({
  primary,
  types,
  onChoice,
  className = "inline-flex min-w-0 items-center",
  toggleClassName = "rounded p-1 text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800",
}: {
  primary: ReactElement;
  types: readonly OptionalType[];
  onChoice: (type: KnownPageType) => void;
  className?: string;
  toggleClassName?: string;
}) {
  if (!types.length) return primary;
  return (
    <span className={className}>
      {primary}
      <ActionMenu icon={<ChevronDown size={13} />} label={t("typedCreate.choose")} className={toggleClassName} width={205}>
        {(close) => creationItems(types, close, onChoice)}
      </ActionMenu>
    </span>
  );
}

/**
 * One plus for spaces and pages. Its menu starts with an empty page and, where templates can be used, a page made
 * from one (the gallery opens with this space and parent as the destination), then the optional page types. Skip
 * the menu when an empty page is the only choice.
 */
export function NewPageControl({
  workspaceId,
  parentId,
  parentTitle = "",
  parentBreadcrumb = [],
  onCreated,
}: {
  workspaceId: string;
  parentId?: string;
  parentTitle?: string;
  parentBreadcrumb?: readonly { id: string }[];
  onCreated: (id: string) => void;
}) {
  const { user } = useSession();
  const { types, choose, dialog } = useTypedCreation();
  const workspaces = useWorkspaces();
  const [gallery, setGallery] = useState(false);
  const label = parentId ? t("tree.addSubpage") : t("page.new");
  const refresh = useRefreshPages();
  // Templates are copied into shared spaces by members and administrators who can write there.
  const space = workspaces.data?.find((w) => w.id === workspaceId);
  const templates = !!user && canBrowse(user.role) && !!space && writableSpace(space);
  async function addDocument() {
    const { page } = await createPage({ workspaceId, parentId: parentId ?? null, title: "" });
    await refresh();
    onCreated(page.id);
  }
  function create(type: KnownPageType) {
    if (type === "document") void addDocument();
    else void choose(type, { workspaceId, parentId }, onCreated);
  }
  return (
    <>
      {types.length || templates ? (
        <ActionMenu icon={<Plus size={17} />} label={label} className="nt-tree-action" width={225} align="end">
          {(close) => (
            <>
              <button
                type="button"
                role="menuitem"
                className={actionItem}
                data-new-page-empty
                onClick={() => {
                  close();
                  create("document");
                }}
              >
                <PageTypeIcon type="document" className="size-4" />
                {t("typedCreate.emptyPage")}
              </button>
              {templates && (
                <button
                  type="button"
                  role="menuitem"
                  className={actionItem}
                  data-new-page-template
                  onClick={() => {
                    close();
                    setGallery(true);
                  }}
                >
                  <LayoutTemplate size={16} />
                  {t("typedCreate.fromTemplate")}
                </button>
              )}
              {creationItems(types, close, create)}
            </>
          )}
        </ActionMenu>
      ) : (
        <button type="button" onClick={addDocument} className="nt-tree-action" title={label} aria-label={label}>
          <Plus size={17} />
        </button>
      )}
      {dialog}
      {gallery && user && (
        <TemplateGallery
          account={user.id}
          workspaceId={workspaceId}
          parent={parentId ? { id: parentId, title: parentTitle, breadcrumb: parentBreadcrumb } : undefined}
          onCreated={onCreated}
          onClose={() => setGallery(false)}
        />
      )}
    </>
  );
}

type UploadResult = Awaited<ReturnType<typeof createFilePage>>;

/** File creation takes relation IDs as props; resolve the view's relation filter texts as normal row creation does. */
async function uploadDestination(destination: Destination, signal: AbortSignal) {
  if (!("databaseId" in destination)) return destination;
  const { databaseId, prefill } = destination;
  const props = { ...prefill.values };
  const links = Object.entries(prefill.links);
  if (links.length) {
    const { database } = await api<{ database: DatabaseData }>(`/databases/${databaseId}`, { signal });
    const targets = new Map<string, Promise<DatabaseData | null>>();
    await Promise.all(
      links.map(async ([propId, titles]) => {
        const prop = database.properties.find((p) => p.id === propId);
        const target = prop?.config.databaseId;
        if (prop?.type !== "relation" || !target || propId in props) return;
        if (!targets.has(target)) {
          targets.set(
            target,
            api<{ database: DatabaseData }>(`/databases/${target}`, { signal }).then(
              (response) => response.database,
              (error: unknown) => {
                if (error instanceof ApiError && error.status === 404) return null;
                throw error;
              },
            ),
          );
        }
        const related = await targets.get(target);
        if (!related || !atLeast(related.role, prop.config.twinPropertyId ? "editor" : "viewer")) return;
        const ids = [...new Set(titles.map((title) => matchTitle(title, related.rows)).filter((id) => id !== null))];
        if (ids.length) props[propId] = ids;
      }),
    );
  }
  return { databaseId, props };
}

function FileUploadDialog({
  destination,
  onDismiss,
  onCreated,
}: {
  destination: Destination;
  onDismiss: () => void;
  onCreated: (page: UploadResult["page"]) => void;
}) {
  const online = useOnline();
  const target = "databaseId" in destination ? authorizedPageWorkspace(destination.databaseId) : destination.workspaceId;
  // Someone who only has a page share has no policy to read for its space.
  const workspaceId = useWorkspaces().data?.find((space) => space.id === target)?.id;
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const attempt = useRef<{ key: string; destination: Awaited<ReturnType<typeof uploadDestination>> } | null>(null);
  const closeRef = useRef<(() => void) | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [refused, setRefused] = useState(false);
  const [dragging, setDragging] = useState(false);
  const abort = useCallback(() => request.current?.abort(), []);
  useEffect(() => () => abort(), [abort]);
  // A PDF dropped beside the drop zone would replace the app with the PDF.
  useEffect(() => {
    const ignore = (e: DragEvent) => e.preventDefault();
    window.addEventListener("dragover", ignore);
    window.addEventListener("drop", ignore);
    return () => {
      window.removeEventListener("dragover", ignore);
      window.removeEventListener("drop", ignore);
    };
  }, []);

  function pick(picked: FileList | null) {
    if (!picked?.length || request.current) return;
    attempt.current = null;
    setFile(null);
    setRefused(false);
    setTitle("");
    const next = picked[0]!;
    if (picked.length !== 1 || !(next.type === "application/pdf" || (!next.type && /\.pdf$/i.test(next.name)))) {
      setError(t("typedCreate.notPdf"));
      return;
    }
    setFile(next);
    setTitle(next.name.replace(/\.pdf$/i, "").slice(0, 500));
    setError("");
  }

  async function submit() {
    if (!file || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setError("");
    setProgress(0);
    let checked = !refused;
    try {
      if (!online) throw new Error(t("typedCreate.offline"));
      if (!checked) {
        await checkFilePageRetry(destination);
        checked = true;
        if (controller.signal.aborted) return;
      }
      const current = attempt.current ?? { key: randomId(), destination: await uploadDestination(destination, controller.signal) };
      if (controller.signal.aborted) return;
      attempt.current = current;
      const { page } = await createFilePage({
        ...current.destination,
        file,
        title: title.trim() || undefined,
        idempotencyKey: current.key,
        onProgress: setProgress,
        signal: controller.signal,
      });
      if (!controller.signal.aborted) onCreated(page);
    } catch (e) {
      if (!controller.signal.aborted) {
        // A retry that couldn't reach the server leaves the file refused.
        setRefused(!checked || (refused && isOfflineError(e)) || (e instanceof ApiError && e.code === "storage_limit"));
        setError(isOfflineError(e) ? t("typedCreate.offline") : e instanceof Error ? e.message : String(e));
      }
    } finally {
      request.current = null;
      setProgress(null);
    }
  }

  const busy = progress !== null;
  return (
    <Modal title={t("typedCreate.uploadTitle")} closeRef={closeRef} onClose={onDismiss} onRequestClose={abort} locked={busy} trapFocus>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <input
          ref={input}
          hidden
          type="file"
          accept=".pdf,application/pdf"
          onChange={(e) => {
            pick(e.currentTarget.files);
            e.currentTarget.value = "";
          }}
        />
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            void storageChanged();
            input.current?.click();
          }}
          onDragOver={(e) => {
            e.preventDefault();
            if (!busy) setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            pick(e.dataTransfer.files);
          }}
          className={`flex w-full flex-col items-center gap-2 rounded-lg border border-dashed px-3 py-5 text-sm focus-visible:outline-blue-500 ${dragging ? "border-blue-500 bg-blue-50 dark:bg-blue-950" : "border-neutral-300 text-neutral-500 hover:bg-neutral-50 dark:border-neutral-700 dark:hover:bg-neutral-800"}`}
        >
          {file ? <Check size={18} /> : <FileUp size={18} />}
          <span className="max-w-full break-all">{file?.name ?? t("typedCreate.drop")}</span>
          {file && <span className="text-xs">{t("typedCreate.change")}</span>}
        </button>
        <Field
          label={t("typedCreate.title")}
          maxLength={500}
          value={title}
          disabled={busy}
          onChange={(e) => {
            attempt.current = null;
            setTitle(e.target.value);
          }}
        />
        <YourStorage workspaceId={workspaceId} adding={file?.size} />
        {busy && (
          <div className="space-y-1">
            <progress value={progress} max={100} aria-label={t("typedCreate.progress")} className="block h-2 w-full accent-blue-600" />
            <p role="status" className="text-xs text-neutral-500">
              {progress === 100 ? t("typedCreate.finishing") : t("typedCreate.uploading", { percent: progress })}
            </p>
          </div>
        )}
        {(error || !online) && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            {error || t("typedCreate.offline")}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          {busy ? (
            <Button type="button" variant="ghost" onClick={abort} disabled={progress === 100}>
              {t("typedCreate.stop")}
            </Button>
          ) : (
            <Button type="button" variant="ghost" onClick={() => closeRef.current?.()}>
              {refused ? t("reader.discardUnsaved", { count: 1 }) : t("common.cancel")}
            </Button>
          )}
          <Button type="submit" disabled={!file || busy || !online}>
            {t(refused ? "surfaceSync.retry" : "typedCreate.submit")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
