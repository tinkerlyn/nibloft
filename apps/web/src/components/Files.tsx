import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Paperclip } from "lucide-react";
import { t } from "@nibloft/shared";
import type { UploadRecovery, UploadTarget } from "../editor/upload-recovery";
import { useUploadRecovery } from "../editor/UploadRecovery";
import { mayUseDraft } from "../lib/draft-access";
import { useNear } from "../lib/near";
import { pageFilesKey } from "../lib/pageFiles";
import { filesList } from "../lib/screens";
import { lazyPart } from "./LazyPart";
import { SkeletonLines } from "./Skeleton";

export interface PageUploads {
  recovery: UploadRecovery | undefined;
  target: () => UploadTarget;
  /** The section is on the screen: from now on files kept here because they couldn't be sent are offered again. */
  begin: () => void;
}

/** Of the page, not of its section: files go on being sent while another tab of the page is open. */
export function usePageUploads(pageId: string, canEdit: boolean): PageUploads {
  const qc = useQueryClient();
  const [begun, setBegun] = useState(false);
  const target = useCallback(
    (): UploadTarget => ({
      valid: () => mayUseDraft(pageId, true),
      apply: () => qc.invalidateQueries({ queryKey: pageFilesKey(pageId) }),
    }),
    [pageId, qc],
  );
  const recovery = useUploadRecovery(pageId, canEdit && begun, undefined, undefined, target, true);
  return { recovery, target, begin: useCallback(() => setBegun(true), []) };
}

export interface FilesProps {
  pageId: string;
  canEdit: boolean;
  uploads: PageUploads;
  /** In a tab without the text: files pasted on the page are for this list, wherever the focus is. */
  alone: boolean;
}

const List = lazyPart(filesList, (m) => m.FilesList, { fallback: <SkeletonLines count={3} className="mt-3" /> });

/**
 * The files attached to an item. As with its activity, neither the list nor its code comes with the page: both are asked for when
 * the place of the section is about to be seen (FilesList.tsx). It isn't printed.
 */
export function Files({ whole, waits = false, ...props }: FilesProps & { whole: boolean; waits?: boolean }) {
  const place = useRef<HTMLElement>(null);
  const near = useNear(place, waits);
  const { begin } = props.uploads;
  useEffect(() => {
    if (near) begin();
  }, [near, begin]);
  return (
    <section
      ref={place}
      aria-label={t("pageFiles.title")}
      className={`text-sm print:hidden ${whole ? "mt-4" : "mt-8 border-t border-neutral-200 pt-4 dark:border-neutral-800"}`}
      data-files
    >
      <h2 className="flex items-center gap-1.5 font-medium text-neutral-500">
        <Paperclip size={14} aria-hidden /> {t("pageFiles.title")}
      </h2>
      {near && <List key={props.pageId} {...props} />}
    </section>
  );
}
