import { t, type FileInfo } from "@nibloft/shared";
import { SkeletonBar } from "../components/Skeleton";
import { TopBar } from "./TopBar";

/** While the file opens: the bar already, and the shape of a page, with how much is loaded for a large file. */
export function ReaderSkeleton({ info, progress = 0, embedded = false }: { info: FileInfo; progress?: number; embedded?: boolean }) {
  return (
    <div className="flex h-full flex-col">
      {!embedded && <TopBar info={info} />}
      <div className="nt-skeleton relative flex-1 overflow-hidden bg-neutral-100 dark:bg-neutral-950" role="status" aria-label={t("common.loading")}>
        <div className="mx-auto mt-4 aspect-[1/1.414] w-[min(800px,calc(100%-32px))] rounded-sm bg-white p-[8%] shadow-sm dark:bg-neutral-900">
          <SkeletonBar className="mb-6 h-6 w-2/3" />
          <div className="space-y-3">
            <SkeletonBar className="h-3 w-full" />
            <SkeletonBar className="h-3 w-11/12" />
            <SkeletonBar className="h-3 w-4/5" />
          </div>
        </div>
        {progress > 0 && progress < 1 && (
          <div className="absolute inset-x-0 top-0 h-0.5 bg-blue-500/70 transition-[width]" style={{ width: `${Math.round(progress * 100)}%` }} />
        )}
      </div>
    </div>
  );
}
