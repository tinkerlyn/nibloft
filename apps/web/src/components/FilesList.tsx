import { useEffect, useEffectEvent, useRef, useState, type DragEvent, type SyntheticEvent } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, FileText, Image as ImageIcon, Pencil, Trash2, Upload } from "lucide-react";
import { FILENAME_MAX, intlLocale, t, type PageDetail, type PageFile } from "@nibloft/shared";
import { ReadState } from "../database/ReadState";
import { openImageViewer } from "../editor/imageViewer";
import { formatSize } from "../editor/nodes";
import { pickFiles } from "../editor/upload";
import { UploadRecoveryActions, useUploadState } from "../editor/UploadRecovery";
import { api, ApiError } from "../lib/api";
import { blockContentAction, captureContentAccess, contentLinkEvents } from "../lib/content-access";
import { pageFilesKey, pageFilesQuery } from "../lib/pageFiles";
import { keys } from "../lib/queries";
import { readerKeys, readerPath } from "../lib/reader";
import { ActionMenu, actionItem } from "./ActionMenu";
import type { FilesProps } from "./Files";
import { toast, toastError } from "./Toasts";
import { Button } from "./ui";

/** Shown at first. A page made by an import can have hundreds. */
const FIRST = 50;
const isPicture = ({ mimeType }: PageFile) => /^image\/(png|jpeg|gif|webp|avif)$/.test(mimeType);

/** Without folders, which can't be sent. */
const droppedFiles = ({ items, files }: DataTransfer) => {
  const folders = [...items].filter(({ kind }) => kind === "file").map((item) => !!item.webkitGetAsEntry?.()?.isDirectory);
  return [...files].filter((_, at) => !folders[at]);
};
const carriesFiles = ({ dataTransfer }: DragEvent) => dataTransfer.types.includes("Files");

export function FilesList({ pageId, canEdit, uploads: { recovery, target }, alone }: FilesProps) {
  const qc = useQueryClient();
  const read = useQuery(pageFilesQuery(pageId));
  const { busy, count: refused, locked, checking } = useUploadState(recovery);
  const [over, setOver] = useState(false);
  const [all, setAll] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const files = read.data;
  const shown = all ? files : files?.slice(0, FIRST);
  const blocked = !recovery || busy || !!refused || locked || checking;

  const add = (chosen: File[]) => {
    if (!chosen.length) return;
    if (blocked) return void toast({ text: t("pageFiles.waiting"), tone: "error" });
    void recovery.start(chosen, target());
  };
  const pick = async () => {
    const place = target();
    let unsent = false;
    await recovery?.start(
      async () => {
        const chosen = await pickFiles("*/*");
        unsent = !!chosen.length;
        return chosen;
      },
      { ...place, apply: (sent) => ((unsent = false), place.apply?.(sent)) },
    );
    if (!unsent) return;
    // Somebody may have locked the page meanwhile: the button is gone then, with what it would say.
    await qc.refetchQueries({ queryKey: keys.page(pageId), exact: true });
    if (qc.getQueryData<PageDetail>(keys.page(pageId))?.locked) toast({ text: t("error.pageLocked"), tone: "error" });
  };
  const paste = useEffectEvent((event: ClipboardEvent) => {
    const pasted = [...(event.clipboardData?.files ?? [])];
    const at = event.target as HTMLElement | null;
    if (!canEdit || event.defaultPrevented || !pasted.length || !at || at.isContentEditable || at.closest?.("input, textarea, select")) return;
    // With the layout, the row of tabs is of the page too: that is where the focus is after a tab was chosen.
    const page = root.current!.closest("[data-layout]")?.parentElement;
    if (!root.current!.contains(at) && !(alone && (at === document.body || page?.contains(at)))) return;
    event.preventDefault();
    add(pasted);
  });
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => paste(event);
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, []);

  const pictures = (files ?? []).filter(isPicture);
  return (
    <div
      ref={root}
      // A click here is enough for what is pasted next.
      tabIndex={-1}
      className={`mt-2 rounded-lg outline-none ${over ? "bg-blue-50 ring-2 ring-blue-400/60 dark:bg-blue-950/40" : ""}`}
      data-files-drop={over ? "over" : ""}
      {...(canEdit && {
        onDragOver: (event: DragEvent) => {
          if (!carriesFiles(event)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
          setOver(true);
        },
        onDragLeave: (event: DragEvent) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false);
        },
        onDrop: (event: DragEvent) => {
          setOver(false);
          if (!carriesFiles(event)) return;
          event.preventDefault();
          add(droppedFiles(event.dataTransfer));
        },
      })}
    >
      <ReadState read={read} lost={null} lines={3} className="pt-1" />
      {files && !files.length && <p className="py-1 text-neutral-500">{t("pageFiles.empty")}</p>}
      {!!shown?.length && (
        <ul className="-mx-1">
          {shown.map((file) => (
            <FileRow
              key={file.id}
              file={file}
              pageId={pageId}
              canEdit={canEdit}
              onPicture={
                isPicture(file)
                  ? () =>
                      openImageViewer(
                        pictures.map(({ url, filename }) => ({ src: `${url}?w=1920`, alt: filename })),
                        pictures.indexOf(file),
                      )
                  : undefined
              }
              onDeleted={() => root.current?.focus({ preventScroll: true })}
            />
          ))}
        </ul>
      )}
      {!!files && !all && files.length > FIRST && (
        <Button type="button" variant="ghost" className="-ml-3 text-neutral-500!" onClick={() => setAll(true)}>
          {t("pageFiles.showAll", { count: files.length })}
        </Button>
      )}
      {canEdit && (
        <>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
            <Button
              type="button"
              variant="ghost"
              className="-ml-3 inline-flex items-center gap-2 text-neutral-600! touch:min-h-11 dark:text-neutral-300!"
              disabled={blocked}
              // The files are chosen before the page is asked whether they may be added: the picker only opens on a click.
              onClick={() => void pick()}
              data-files-add
            >
              <Upload size={14} aria-hidden /> {busy ? t("common.uploading") : t("cell.addFile")}
            </Button>
            <span className="text-xs text-neutral-500 touch:hidden">{over ? t("pageFiles.drop") : t("pageFiles.hint")}</span>
          </div>
          <UploadRecoveryActions recovery={recovery} />
        </>
      )}
    </div>
  );
}

function FileRow({
  file,
  pageId,
  canEdit,
  onPicture,
  onDeleted,
}: {
  file: PageFile;
  pageId: string;
  canEdit: boolean;
  onPicture?: () => void;
  onDeleted: () => void;
}) {
  const { id, filename: name, size, url, createdAt, createdBy, inText } = file;
  const qc = useQueryClient();
  const [renaming, setRenaming] = useState(false);
  const [busy, setBusy] = useState(false);
  const allowed = captureContentAccess(pageId);
  const path = `/pages/${pageId}/attachments/${id}`;
  const added = new Date(createdAt);
  const said = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(intlLocale(), options).format(added);

  const change = async (send: () => Promise<unknown>) => {
    if (busy || !allowed()) return false;
    setBusy(true);
    try {
      return (await send()) !== false;
    } catch (error) {
      toastError(error);
      return false;
    } finally {
      setBusy(false);
      // Also after a refusal: somebody else may have changed the list.
      void qc.invalidateQueries({ queryKey: pageFilesKey(pageId) });
      void qc.invalidateQueries({ queryKey: readerKeys.info(id) });
    }
  };
  const rename = async (filename: string) => {
    setRenaming(false);
    if (filename && filename !== name)
      await change(async () => {
        await api(path, { method: "PATCH", body: { filename } });
        qc.setQueryData(pageFilesQuery(pageId).queryKey, (files) => files?.map((one) => (one.id === id ? { ...one, filename } : one)));
      });
  };
  const remove = async () => {
    // What the list says may be from before the last edit of the text, so the server looks again.
    let used = inText;
    if (!confirm(t(inText ? "pageFiles.confirmInText" : "pageFiles.confirm", { name }))) return;
    const gone = await change(async () => {
      for (;;)
        try {
          await api(`${path}${used ? "?used=1" : ""}`, { method: "DELETE" });
          qc.setQueryData(pageFilesQuery(pageId).queryKey, (files) => files?.filter((one) => one.id !== id));
          return true;
        } catch (error) {
          const asks = error instanceof ApiError && !used && ASKS[error.code];
          if (!asks) throw error;
          if (!confirm(t(asks, { name }))) return false;
          used = true;
        }
    });
    if (gone) onDeleted();
  };

  const Icon = onPicture ? ImageIcon : FileText;
  return (
    <li
      className={`group/file flex items-center gap-2.5 rounded-md px-1 py-1.5 hover:bg-neutral-50 dark:hover:bg-neutral-800/50 ${busy ? "opacity-50" : ""}`}
      data-file-row={id}
    >
      <span
        aria-hidden
        className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-md bg-neutral-100 text-neutral-500 dark:bg-neutral-800"
      >
        {onPicture ? <Thumbnail url={url} /> : <Icon size={16} />}
      </span>
      <div className="min-w-0 flex-1">
        {renaming ? (
          <Rename name={name} onDone={(next) => void rename(next)} onCancel={() => setRenaming(false)} />
        ) : (
          <div className="flex items-center gap-2">
            <Link
              to={readerPath(id)}
              className="truncate font-medium text-neutral-800 hover:underline dark:text-neutral-100"
              title={name}
              {...contentLinkEvents(allowed)}
              onClick={(event) => {
                if (blockContentAction(allowed, event) || !onPicture || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                onPicture();
              }}
            >
              {name}
            </Link>
            {inText && (
              <span
                className="shrink-0 rounded bg-neutral-100 px-1.5 py-0.5 text-xs text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300"
                title={t("pageFiles.inTextHelp")}
                data-in-text
              >
                {t("pageFiles.inText")}
              </span>
            )}
          </div>
        )}
        {/* In a narrow column the name of the person gives way, not the date. */}
        <p className="flex text-xs whitespace-pre text-neutral-500 dark:text-neutral-400">
          <span className="shrink-0">{formatSize(size)} · </span>
          {createdBy && (
            <>
              <span className="truncate">{createdBy.name}</span>
              <span> · </span>
            </>
          )}
          <time className="shrink-0" dateTime={createdAt} title={said({ dateStyle: "full", timeStyle: "short" })}>
            {said({ dateStyle: "medium" })}
          </time>
        </p>
      </div>
      <div className="flex shrink-0">
        <a
          href={`${url}?download`}
          download={name}
          className={iconButton}
          title={t("reader.download")}
          aria-label={t("pageFiles.download", { name })}
          {...contentLinkEvents(allowed)}
        >
          <Download size={15} aria-hidden />
        </a>
        {canEdit && (
          <ActionMenu label={t("pageFiles.actions", { name })} className={iconButton} width={180} align="end">
            {(close) => (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className={actionItem}
                  onClick={() => {
                    close();
                    setRenaming(true);
                  }}
                >
                  <Pencil size={14} aria-hidden /> {t("common.rename")}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={`${actionItem} text-red-600 dark:text-red-400`}
                  onClick={() => {
                    close();
                    void remove();
                  }}
                >
                  <Trash2 size={14} aria-hidden /> {t("common.delete")}
                </button>
              </>
            )}
          </ActionMenu>
        )}
      </div>
    </li>
  );
}

/** Refusals that a second question answers. */
const ASKS: Record<string, "pageFiles.confirmInText" | "pageFiles.confirmElsewhere"> = {
  file_in_text: "pageFiles.confirmInText",
  file_in_other_text: "pageFiles.confirmElsewhere",
};
const iconButton =
  "flex size-8 shrink-0 items-center justify-center rounded-md text-neutral-500 hover:bg-neutral-100 hover:text-neutral-800 touch:size-11 dark:hover:bg-neutral-800 dark:hover:text-neutral-200";

function Thumbnail({ url }: { url: string }) {
  const [broken, setBroken] = useState(false);
  if (broken) return <ImageIcon size={16} />;
  return <img src={`${url}?w=320`} alt="" loading="lazy" className="size-full object-cover" onError={() => setBroken(true)} />;
}

function Rename({ name, onDone, onCancel }: { name: string; onDone: (name: string) => void; onCancel: () => void }) {
  const [value, setValue] = useState(name);
  const input = useRef<HTMLInputElement>(null);
  const over = useRef(false);
  useEffect(() => {
    // Not the ending: whoever types a new name mostly wants to keep it.
    const end = name.lastIndexOf(".");
    input.current?.focus();
    input.current?.setSelectionRange(0, end > 0 ? end : name.length);
  }, [name]);
  const finish = (event: SyntheticEvent, keep: boolean) => {
    event.preventDefault();
    if (over.current) return;
    over.current = true;
    if (keep) onDone(value.trim());
    else onCancel();
  };
  return (
    <input
      ref={input}
      value={value}
      maxLength={FILENAME_MAX}
      aria-label={t("pageFiles.newName", { name })}
      className="w-full rounded border border-neutral-300 bg-transparent px-1.5 py-0.5 font-medium outline-none focus:border-neutral-500 dark:border-neutral-600"
      onChange={(event) => setValue(event.target.value)}
      onBlur={(event) => finish(event, true)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") finish(event, true);
        else if (event.key === "Escape") {
          event.stopPropagation();
          finish(event, false);
        }
      }}
    />
  );
}
