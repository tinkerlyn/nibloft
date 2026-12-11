import { useContext, useEffect, useRef, useState } from "react";
import { nibloftCore } from "../../../../modules/nibloft-core";
import { useAccountPreferences, useAccountPresentation } from "../../../account/preferences/AccountProvider";
import { accountKey } from "../../../connection/types";
import { useDownloadQueue, useDownloadView } from "../../../downloads/context";
import { intlLocale, type FileValue } from "../../../reuse/database";
import { AdvancedCellContext } from "./context";
import { ChoiceRow, EditorButton, EditorText } from "./controls";

export function FileFields({ rowId, value, setValue }: { rowId?: string; value: FileValue[] | null; setValue?: (next: FileValue[] | null) => void }) {
  const { t, locale } = useAccountPresentation();
  const { account } = useAccountPreferences();
  const context = useContext(AdvancedCellContext);
  const downloads = useDownloadQueue();
  const downloadView = useDownloadView(downloads);
  const database = context?.selection.databaseId;
  const databaseDownload = database && downloadView.pages.get(database);
  const rowDownload = rowId && downloadView.pages.get(rowId);
  const [sizes, setSizes] = useState<ReadonlyMap<string, number>>();
  const [failure, setFailure] = useState(false);
  const [opening, setOpening] = useState<string>();
  const live = useRef(true);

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

  async function open(file: FileValue) {
    if (!downloads || !rowId || !account || opening) return;
    setOpening(file.id);
    setFailure(false);
    try {
      const path = (await downloads.readAsset(rowId, file.id)) ?? (database ? await downloads.readAsset(database, file.id) : null);
      if (!live.current || context?.model?.canRead() === false) return;
      if (path) {
        await nibloftCore.previewDatabaseFile(path, file.name, accountKey(account.identity));
      } else {
        if (context?.online) await downloads.recordOpen(rowId);
        if (live.current) setFailure(true);
      }
    } catch {
      if (live.current) setFailure(true);
    } finally {
      if (live.current) setOpening(undefined);
    }
  }

  return (
    <>
      {!value?.length && <EditorText tone="secondary">{t("cell.empty")}</EditorText>}
      {value?.map((file) => {
        const size = sizes?.get(file.id);
        const ext = /\.([a-z0-9]{1,12})$/i.exec(file.name)?.[1]?.toUpperCase();
        const formatted = size === undefined ? undefined : new Intl.NumberFormat(intlLocale(locale, null), { style: "unit", unit: "byte" }).format(size);
        return (
          <ChoiceRow key={file.id}>
            <EditorButton
              label={file.name}
              detail={[ext, formatted].filter(Boolean).join(" · ")}
              action={t("mobileDatabase.openItem", { name: file.name })}
              disabled={!downloads || !rowId || !account || opening !== undefined}
              hint={!downloads || !rowId ? t("mobileSidebar.notDownloaded") : undefined}
              onPress={() => void open(file)}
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
      {failure && <EditorText tone="error">{t("mobileSidebar.notDownloaded")}</EditorText>}
      {setValue && <EditorText tone="secondary">{t("mobileDatabase.addFilesUnavailable")}</EditorText>}
    </>
  );
}
