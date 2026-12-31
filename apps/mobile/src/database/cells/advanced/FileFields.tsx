import { useContext, useEffect, useRef, useState } from "react";
import { nibloftCore } from "../../../../modules/nibloft-core";
import { useAccountPreferences, useAccountPresentation } from "../../../account/preferences/AccountProvider";
import { useDownloadQueue, useDownloadView } from "../../../downloads/context";
import { intlLocale, type DatabaseProperty, type FileValue } from "../../../reuse/database";
import { fileCellLimit, type KeptFile } from "../../files/uploads";
import type { PickSource } from "../../files/native";
import { useFileCellRuntime, useFileCellsSupported, useKeptFiles } from "../../files/useFileCells";
import { formatFileSize } from "../../files/refusals";
import { useFilePreview } from "../../files/useFilePreview";
import { AdvancedCellContext } from "./context";
import { ChoiceRow, EditorButton, EditorText } from "./controls";

type Notice = "limit" | "tooLarge" | "diskFull" | "pickFailed" | "removeFailed";

export function FileFields({
  prop,
  rowId,
  rowTitle,
  value,
  cell,
  followsCell = false,
  setValue,
}: {
  prop?: Pick<DatabaseProperty, "id" | "name">;
  rowId?: string;
  rowTitle?: string;
  value: FileValue[] | null;
  /** The cell's current value, when `value` is a draft that may have started before files reached the cell. */
  cell?: FileValue[] | null;
  /** The draft takes in files that reach the cell, so a queued file is listed with the draft, not as a kept file. */
  followsCell?: boolean;
  setValue?: (next: FileValue[] | null) => void;
}) {
  const { t, locale } = useAccountPresentation();
  const { account } = useAccountPreferences();
  const context = useContext(AdvancedCellContext);
  const downloads = useDownloadQueue();
  const downloadView = useDownloadView(downloads);
  const database = context?.selection.databaseId;
  const databaseDownload = database && downloadView.pages.get(database);
  const rowDownload = rowId && downloadView.pages.get(rowId);
  const supported = useFileCellsSupported(account?.identity);
  // Adding needs the whole database: a shared row alone cannot edit its file cells (see scopedCellReason).
  const canAdd = !!setValue && supported && !!prop && !!rowId && !!database && !context?.selection.rowId;
  const runtime = useFileCellRuntime(account?.identity, !!setValue && supported);
  const kept = useKeptFiles(runtime, database, rowId, prop?.id ?? "");
  const [sizes, setSizes] = useState<ReadonlyMap<string, number>>();
  const [notice, setNotice] = useState<Notice>();
  /** About the file that was opened last. */
  const [fileNotice, setFileNotice] = useState<string>();
  const [opening, setOpening] = useState(false);
  const [picking, setPicking] = useState(false);
  const live = useRef(true);
  const preview = useFilePreview({
    identity: account?.identity,
    databaseId: database,
    rowId,
    runtime,
    online: !!context?.online,
    allowed: () => context?.model?.canRead() !== false,
    say: setFileNotice,
  });
  const number = (options: Intl.NumberFormatOptions) => new Intl.NumberFormat(intlLocale(locale, null), options);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  useEffect(() => {
    if (!downloads || !rowId || !value?.length) return;
    let current = true;
    void Promise.all(
      value.map(async ({ id }) => {
        const path = (await downloads.readAsset(rowId, id)) ?? (database ? await downloads.readAsset(database, id) : null);
        const size = path === null ? undefined : await nibloftCore.replicaSize(path);
        return [id, size] as const;
      }),
    ).then(
      (entries) => {
        if (current) setSizes(new Map(entries.filter((pair): pair is readonly [string, number] => pair[1] !== undefined)));
      },
      () => {
        if (current) setSizes(undefined);
      },
    );
    return () => {
      current = false;
    };
  }, [database, databaseDownload, downloads, rowDownload, rowId, value]);

  const queued = new Map(kept.flatMap((file) => (file.queued && file.attachmentId ? [[file.attachmentId, file] as const] : [])));
  const inDraft = new Set(value?.map(({ id }) => id));
  const inCell = cell === undefined ? undefined : new Set(cell?.map(({ id }) => id));
  // A file queued while the editor is open is in the cell but not in the draft: keep showing it with its state.
  const waiting = kept.filter(
    (file) =>
      !file.queued || (!followsCell && !!file.attachmentId && !inDraft.has(file.attachmentId) && (inCell === undefined || inCell.has(file.attachmentId))),
  );
  const count = (value?.length ?? 0) + waiting.length;

  async function open(id: string, name: string) {
    if (opening) return;
    setOpening(true);
    setNotice(undefined);
    await preview(id, name);
    if (live.current) setOpening(false);
  }

  async function add(source: PickSource) {
    if (!canAdd || !runtime || picking || !prop || !rowId || !context) return;
    const room = fileCellLimit - count;
    setNotice(undefined);
    if (room < 1) return setNotice("limit");
    setPicking(true);
    try {
      const result = await runtime.pick(
        source,
        { selection: context.selection, rowId, propertyId: prop.id, rowTitle: rowTitle ?? "", propertyName: prop.name },
        room,
      );
      if (live.current && result && "error" in result)
        setNotice(result.error === "too_large" ? "tooLarge" : result.error === "disk_full" ? "diskFull" : "pickFailed");
    } catch {
      if (live.current) setNotice("pickFailed");
    } finally {
      if (live.current) setPicking(false);
    }
  }

  async function removeKept(file: KeptFile) {
    if (!runtime) return;
    setNotice(undefined);
    try {
      const result = await runtime.uploads.remove(file.id);
      // Queued meanwhile: it is now part of the cell. Remove it from the draft if the draft holds it, otherwise from the
      // cell itself, since the draft only removes what it started with.
      if (result === "queued" && file.attachmentId) {
        if (value?.some(({ id }) => id === file.attachmentId)) {
          const rest = value.filter(({ id }) => id !== file.attachmentId);
          setValue?.(rest.length ? rest : null);
        } else await runtime.uploads.removeFromCell(file.id);
      }
    } catch {
      if (live.current) setNotice("removeFailed");
    }
  }

  function state(file: KeptFile) {
    if (file.state === "uploading") return t("mobileDatabase.fileUploading", { percent: number({ style: "percent" }).format(file.progress ?? 0) });
    if (file.state === "saving") return t("mobileDatabase.fileSaving");
    return t(context?.online ? "mobileDatabase.fileWaiting" : "mobileDatabase.fileWaitingOffline");
  }

  function details(name: string, size: number | undefined, file?: KeptFile) {
    const ext = /\.([a-z0-9]{1,12})$/i.exec(name)?.[1]?.toUpperCase();
    const formatted = size === undefined ? undefined : formatFileSize(size, intlLocale(locale, null));
    return [ext, formatted, file && state(file)].filter(Boolean).join(" · ");
  }

  return (
    <>
      {!count && <EditorText tone="secondary">{t("cell.empty")}</EditorText>}
      {value?.map((file) => {
        const local = queued.get(file.id);
        return (
          <ChoiceRow key={file.id}>
            <EditorButton
              label={file.name}
              detail={details(file.name, sizes?.get(file.id) ?? local?.size, local)}
              action={t("mobileDatabase.openItem", { name: file.name })}
              disabled={!rowId || !account || opening || (!downloads && !local)}
              hint={(!downloads && !local) || !rowId ? t("mobileSidebar.notDownloaded") : undefined}
              onPress={() => void open(file.id, file.name)}
            />
            {setValue && (
              <EditorButton
                label={t("common.remove")}
                action={t("mobileDatabase.removeItem", { name: file.name })}
                onPress={() => {
                  const rest = value.filter(({ id }) => id !== file.id);
                  setValue(rest.length ? rest : null);
                }}
              />
            )}
          </ChoiceRow>
        );
      })}
      {waiting.map((file) => (
        <ChoiceRow key={file.id}>
          <EditorButton
            label={file.filename}
            detail={details(file.filename, file.size, file)}
            action={t("mobileDatabase.openItem", { name: file.filename })}
            disabled={!rowId || !account || opening}
            onPress={() => void open(file.id, file.filename)}
          />
          <EditorButton label={t("common.remove")} action={t("mobileDatabase.removeItem", { name: file.filename })} onPress={() => void removeKept(file)} />
        </ChoiceRow>
      ))}
      {fileNotice && <EditorText tone="secondary">{fileNotice}</EditorText>}
      {notice && (
        <EditorText tone="error">
          {notice === "limit"
            ? t("mobileDatabase.fileLimitReached", { count: fileCellLimit })
            : notice === "tooLarge"
              ? t("mobileDatabase.fileTooLargeToKeep")
              : notice === "diskFull"
                ? t("mobileDatabase.fileDiskFull")
                : notice === "removeFailed"
                  ? t("mobileSidebar.editFailed")
                  : t("mobileImport.pickFailed")}
        </EditorText>
      )}
      {canAdd && (
        <>
          <EditorButton
            label={t("mobileDatabase.addFromFiles")}
            action={t("mobileDatabase.addFromFiles")}
            hint={context?.online ? undefined : t("mobileDatabase.addFilesOffline")}
            disabled={!runtime || picking}
            onPress={() => void add("files")}
          />
          <EditorButton
            label={t("mobileDatabase.addFromPhotos")}
            action={t("mobileDatabase.addFromPhotos")}
            hint={context?.online ? undefined : t("mobileDatabase.addFilesOffline")}
            disabled={!runtime || picking}
            onPress={() => void add("photos")}
          />
        </>
      )}
      {setValue && !canAdd && <EditorText tone="secondary">{t("mobileDatabase.addFilesUnavailable")}</EditorText>}
    </>
  );
}
