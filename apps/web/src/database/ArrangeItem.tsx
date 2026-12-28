import { lazy, Suspense, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LayoutList } from "lucide-react";
import { t, type PageDetail } from "@nibloft/shared";
import { PageMenuItem } from "../components/PageMenu";
import { rowFromDatabase, rowQuery } from "./hooks";

const ArrangePage = lazy(() => import("./ArrangePage"));

/** "Customise page" in the menu of a row's page, for those who may, and the dialog it opens, which outlives the menu. */
export function useArrangePage(page: PageDetail, closeMenu: () => void) {
  // The database whose pages are being arranged: the dialog is for it, not for this row.
  const [arranging, setArranging] = useState<string | null>(null);
  const databaseId = page.kind === "row" ? page.parentId : null;
  return {
    item: databaseId && (
      <ArrangeItem
        databaseId={databaseId}
        rowId={page.id}
        onOpen={() => {
          closeMenu();
          setArranging(databaseId);
        }}
      />
    ),
    dialog: arranging && (
      <Suspense fallback={null}>
        <ArrangePage databaseId={arranging} onClose={() => setArranging(null)} />
      </Suspense>
    ),
  };
}

function ArrangeItem({ databaseId, rowId, onOpen }: { databaseId: string; rowId: string; onOpen: () => void }) {
  const qc = useQueryClient();
  const row = useQuery({ ...rowQuery(databaseId, rowId), placeholderData: () => rowFromDatabase(qc, databaseId, rowId) }).data;
  if (!row?.canArrange) return null;
  return (
    <PageMenuItem icon={<LayoutList size={15} />} onClick={onOpen}>
      {t("arrange.title")}
    </PageMenuItem>
  );
}
