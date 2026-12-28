import { lazy, Suspense, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LayoutList } from "lucide-react";
import { atLeast, t, type PageDetail } from "@nibloft/shared";
import { PageMenuItem } from "../components/PageMenu";
import { pageQuery } from "../lib/queries";
import { presentationKey } from "./presentation";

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

function ArrangeItem({ databaseId, onOpen }: { databaseId: string; onOpen: () => void }) {
  const qc = useQueryClient();
  // Known with the row's page to everybody who reads the whole database. Nobody else is asked about: they can't have the rest.
  const whole = !!qc.getQueryData(presentationKey(databaseId));
  // As its columns: for editors of the database (not only of the row), while it isn't locked.
  const database = useQuery({ ...pageQuery(databaseId), enabled: whole }).data;
  if (!whole || !database || database.locked || !atLeast(database.role, "editor")) return null;
  return (
    <PageMenuItem icon={<LayoutList size={15} />} onClick={onOpen}>
      {t("arrange.title")}
    </PageMenuItem>
  );
}
