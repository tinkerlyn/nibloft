import { useEffect, useRef, useState } from "react";
import type { KnownSection, ViewSection } from "@nibloft/shared/presentation";
import { lazyPart } from "../components/LazyPart";
import { usePrinting } from "../lib/print";
import { code } from "../lib/screens";
import type { RowPage } from "./rowPage";

const WAITING = <div className="h-40" data-print-wait />;
const LateView = lazyPart(
  code(() => import("./ViewSection")),
  (module) => module.ViewSectionBody,
  { fallback: WAITING },
);

interface Props {
  sections: readonly KnownSection[];
}

/** The sections of a row's page that show a view of a database. */
export function ViewSections({ sections, row }: Props & { row: RowPage }) {
  return sections.map((section) => section.kind === "view" && <ViewSlot key={section.id} section={section} row={row} />);
}

/** The place of a view. Its code and its rows are asked for once it comes near the screen, or the page is printed. */
function ViewSlot({ section, row }: { section: ViewSection; row: RowPage }) {
  const box = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const printing = usePrinting();
  useEffect(() => {
    if (near) return;
    if (typeof IntersectionObserver === "undefined") return setNear(true);
    const observer = new IntersectionObserver((entries) => entries.some((entry) => entry.isIntersecting) && setNear(true), { rootMargin: "300px" });
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, [near]);
  return (
    // The page isn't rearranged while somebody edits one of the rows.
    <div ref={box} data-view-section={section.id} {...row.watch(`view ${section.id}`, false)}>
      {near || printing ? <LateView section={section} pageId={row.rowId} /> : WAITING}
    </div>
  );
}
