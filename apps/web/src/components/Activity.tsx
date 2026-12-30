import { useEffect, useRef, useState } from "react";
import { History } from "lucide-react";
import { t } from "@nibloft/shared";
import { activityList } from "../lib/screens";
import { lazyPart } from "./LazyPart";
import { SkeletonLines } from "./Skeleton";

export interface ActivityProps {
  pageId: string;
  databaseId: string;
  /** In a tab of its own, or beside the text: it is what one came for there. Under the text it starts with the newest few. */
  whole: boolean;
  /** The text above it isn't there yet: where the section stands until then says nothing about where it will. */
  waits?: boolean;
}

const List = lazyPart(activityList, (m) => m.ActivityList, { fallback: <SkeletonLines count={3} className="mt-3" /> });

/**
 * Who changed what in an item, when and how. Neither the list nor its code comes with the page: both are asked for when the
 * place of the section is about to be seen (ActivityList.tsx). It isn't printed: who gets the sheets of an item needn't be told
 * who worked on it.
 */
export function Activity({ waits = false, ...props }: ActivityProps) {
  const place = useRef<HTMLElement>(null);
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (near || waits) return;
    const observer = new IntersectionObserver((entries) => entries.some((entry) => entry.isIntersecting) && setNear(true), { rootMargin: "200px 0px" });
    observer.observe(place.current!);
    return () => observer.disconnect();
  }, [near, waits]);
  return (
    <section
      ref={place}
      aria-label={t("itemActivity.title")}
      className={`text-sm print:hidden ${props.whole ? "mt-4" : "mt-8 border-t border-neutral-200 pt-4 dark:border-neutral-800"}`}
      data-activity
    >
      <h2 className="flex items-center gap-1.5 font-medium text-neutral-500">
        <History size={14} aria-hidden /> {t("itemActivity.title")}
      </h2>
      {near && <List key={props.pageId} {...props} />}
    </section>
  );
}
