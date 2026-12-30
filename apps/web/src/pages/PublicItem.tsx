import { useMemo, type ReactNode, type RefObject } from "react";
import type { CellValue, DatabaseProperty, PublicLayout, PublicSection, RelatedRow } from "@nibloft/shared";
import type { ArrangedSection } from "@nibloft/shared/page-arrangement";
import type { PresentationLayout, PresentationSection } from "@nibloft/shared/presentation";
import type { RowKeys } from "@nibloft/shared/row-keys";
import { LayoutSlots, type LayoutPart } from "../components/LayoutSlots";
import { PageTabBar, usePageTabs, usePanelId } from "../components/PageTabs";
import { ReadOnlyCell } from "../database/Cell";
import { PinnedList } from "../database/PinnedProperties";
import { PropertySections } from "../database/PropertySections";
import { PropertyLabel } from "../database/RowProperties";

export interface PublicRow {
  /** Those that visitors see, and no others. */
  properties: DatabaseProperty[];
  values: Record<string, CellValue>;
  keys?: RowKeys;
  related: Record<string, RelatedRow>;
  rollupTargets: Record<string, DatabaseProperty | null>;
}

const always = () => true;

/**
 * The server's answer in the form that `LayoutSlots` places. Tabs and sections are numbered here: a visitor is told of those they see
 * alone, so the second tab they get is their "Tab 2".
 */
function placed({ tabs }: PublicLayout) {
  const lists = new Map<string, ArrangedSection>();
  const place = (section: PublicSection, at: string): PresentationSection => {
    if (section.kind === "text") return { id: at, kind: "text", title: "", folded: false };
    lists.set(at, section);
    return { id: at, kind: "properties", title: section.title, folded: section.folded, items: [] };
  };
  const layout: PresentationLayout = {
    id: "public",
    name: "",
    tabs: tabs.map(({ name, main, side }, tab) => ({
      id: `${tab + 1}`,
      name,
      main: main.map((section, i) => place(section, `${tab} main ${i}`)),
      side: side.map((section, i) => place(section, `${tab} side ${i}`)),
    })),
  };
  return { layout, lists };
}

/** The page of a database's row under a public link, below its cover: what the server says stands on it, and where. */
export function PublicItem({
  rowId,
  token,
  arrangement,
  row,
  icon,
  title,
  text,
  page,
}: {
  rowId: string;
  token: string;
  arrangement: PublicLayout;
  /** Null: the page shows no properties. */
  row: PublicRow | null;
  icon: ReactNode;
  title: string;
  /** Its text, or the body of a file, notebook or whiteboard. */
  text: ReactNode;
  /** The column it stands in, whose own children the parts must be: it grows by the side one (`nt-columns-page` in index.css). */
  page: RefObject<HTMLElement | null>;
}) {
  const { layout, lists } = useMemo(() => placed(arrangement), [arrangement]);
  const tabs = usePageTabs({ layout, shows: always, ready: true, databaseId: null, page });
  const panel = usePanelId();
  const { header } = arrangement;
  const byId = new Map(row?.properties.map((property) => [property.id, property]));

  const cell = (property: DatabaseProperty) => (
    <ReadOnlyCell
      data={{ ...row!, people: {} }}
      prop={property}
      row={{ id: rowId, values: row!.values, keys: row!.keys }}
      rowHref={(id) => `/p/${token}/${id}`}
      fileUrl={(id) => `/api/public/${token}/attachments/${id}`}
    />
  );
  const properties: LayoutPart = (sections) => (
    <div className="mt-4 space-y-0.5 border-b border-neutral-200 pb-4 text-sm dark:border-neutral-800">
      <PropertySections databaseId="public" sections={sections.map(({ id }) => lists.get(id)!)}>
        {(id) => (
          <div key={id} className="flex items-start gap-2">
            <PropertyLabel prop={byId.get(id)!} />
            <div className="min-w-0 flex-1">{cell(byId.get(id)!)}</div>
          </div>
        )}
      </PropertySections>
    </div>
  );

  const heading = "text-3xl font-bold sm:text-4xl";
  const beside = header.icon === "beside" && !!icon;
  return (
    <>
      {icon && header.icon === "above" && <div className="mb-2 text-5xl">{icon}</div>}
      <div className={beside ? `flex items-start gap-3 ${heading}` : undefined}>
        {beside && <span className="shrink-0">{icon}</span>}
        <h1 className={`min-w-0 wrap-anywhere ${heading}`}>{title}</h1>
      </div>
      <PinnedList properties={header.pinned.map((id) => byId.get(id)!)}>{cell}</PinnedList>
      <PageTabBar tabs={tabs} panel={panel} className="mt-4" />
      <LayoutSlots
        layout={layout}
        tab={tabs.tab.id}
        panel={panel}
        keepSide={!tabs.single && layout.tabs.some(({ side }) => side.length > 0)}
        parts={{ properties }}
        text={text}
      />
    </>
  );
}
