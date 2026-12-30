import { useEffect, useRef, useState } from "react";
import { History } from "lucide-react";
import { t } from "@nibloft/shared";
import { usePrinting } from "../lib/print";
import { activityList } from "../lib/screens";
import { lazyPart } from "./LazyPart";
import { SkeletonLines } from "./Skeleton";

export interface ActivityProps {
  pageId: string;
  databaseId: string;
  /** In a tab of its own, or beside the text: it is what one came for there. Under the text it starts with the newest few. */
  whole: boolean;
}

const List = lazyPart(activityList, (m) => m.ActivityList, { fallback: <SkeletonLines count={3} className="mt-3 print:hidden" /> });

/**
 * Who changed what in an item, when and how. Neither the list nor its code comes with the page: both are asked for when the
 * place of the section is about to be seen (ActivityList.tsx).
 */
export function Activity(props: ActivityProps) {
  const place = useRef<HTMLElement>(null);
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined");
  const printing = usePrinting();
  useEffect(() => {
    if (near) return;
    const observer = new IntersectionObserver((entries) => entries.some((entry) => entry.isIntersecting) && setNear(true), { rootMargin: "200px 0px" });
    observer.observe(place.current!);
    return () => observer.disconnect();
  }, [near]);
  return (
    <section
      ref={place}
      aria-label={t("itemActivity.title")}
      className={`text-sm print:not-has-data-activity-entry:hidden ${props.whole ? "mt-4" : "mt-8 border-t border-neutral-200 pt-4 dark:border-neutral-800"}`}
      data-activity
    >
      <h2 className="flex items-center gap-1.5 font-medium text-neutral-500">
        <History size={14} aria-hidden /> {t("itemActivity.title")}
      </h2>
      {(near || printing) && <List key={props.pageId} {...props} />}
    </section>
  );
}
