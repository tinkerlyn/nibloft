import { StyleSheet, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { space } from "../../design/tokens";
import type { DatabaseProperty } from "../../reuse/database";
import type { ViewSection } from "../../reuse/presentation";
import type { DatabaseModel } from "../model";
import { Note, ValueButton } from "../view-config/controls";
import { Options } from "./Options";
import type { ShownDatabase } from "./shownDatabase";
import { useShownDatabase } from "./useArrangement";

/** "Customise page", the sections that show a view of a database: choosing one, and which of its rows. As `ArrangeView` on the web. */

/** The columns of a database in which its rows name rows of the one whose pages are arranged. */
const linksTo = (shown: ShownDatabase, hostId: string) => shown.relations.filter(({ config }) => config.databaseId === hostId);
const called = (...known: (Pick<DatabaseProperty, "id" | "name"> | undefined)[]) =>
  Object.fromEntries(known.flatMap((one) => (one ? [[one.id, one.name]] : [])));

const ignore = () => undefined;

type Props = { model: DatabaseModel; hostId: string; online: boolean };

function Waiting({ shown, online }: { shown: null | undefined; online: boolean }) {
  const { t } = useAccountPresentation();
  if (shown === undefined) return <Note>{t("common.loading")}</Note>;
  return <Note alert>{t(online ? "mobileDatabase.loadFailed" : "mobileView.sectionNeedsConnection")}</Note>;
}

/** The views of a database. The section starts with the rows that name the page, where there is a column for that. */
export function ViewChoice({
  model,
  databaseId,
  hostId,
  online,
  choose,
}: Props & { databaseId: string; choose: (view: Pick<ViewSection, "viewId" | "within">, names: Record<string, string>) => void }) {
  const { t } = useAccountPresentation();
  const shown = useShownDatabase(model, databaseId, online);
  if (!shown) return <Options options={[]} note={<Waiting shown={shown} online={online} />} choose={ignore} />;
  const [column] = linksTo(shown, hostId);
  return (
    <Options
      options={shown.views.map(({ id, name }) => ({ id, label: name }))}
      note={
        <View style={styles.notes}>
          <Note>{t("arrange.sharedViewHelp")}</Note>
          <Note>{t("mobileArrange.ownViewOnWeb")}</Note>
        </View>
      }
      choose={(viewId) =>
        choose(
          { viewId, ...(column && { within: column.id }) },
          called(
            shown.views.find(({ id }) => id === viewId),
            column,
          ),
        )
      }
    />
  );
}

/** What a section shows, on its own screen. */
export function ViewDetails({
  model,
  section,
  hostId,
  title,
  online,
  openRows,
}: Props & { section: ViewSection; title: string | undefined; openRows: () => void }) {
  const { t } = useAccountPresentation();
  const shown = useShownDatabase(model, section.databaseId, online);
  const database = title || t("common.untitled");
  const view = shown?.views.find(({ id }) => id === section.viewId);
  const columns = shown ? linksTo(shown, hostId) : [];
  return (
    <>
      {shown && <Note>{view ? t("arrange.sharedViewOf", { name: view.name, database }) : t("arrange.ownViewOf", { database })}</Note>}
      <Note>{t("arrange.viewAccess")}</Note>
      {!shown ? (
        <Waiting shown={shown} online={online} />
      ) : columns.length || section.within ? (
        <ValueButton label={t("arrange.viewItems")} value={rowsText(columns, section.within, t)} press={openRows} />
      ) : (
        <Note>{t("arrange.viewNoRelation", { name: database })}</Note>
      )}
    </>
  );
}

const rowsText = (columns: readonly DatabaseProperty[], within: string | undefined, t: ReturnType<typeof useAccountPresentation>["t"]) => {
  const column = columns.find(({ id }) => id === within);
  return column ? t("arrange.viewWithin", { name: column.name }) : t(within ? "arrange.goneColumn" : "arrange.viewAll");
};

/** Which rows of the view stand on a page: those that name it in a column, or all. */
export function ShownRowsChoice({
  model,
  section,
  hostId,
  online,
  choose,
}: Props & { section: ViewSection; choose: (within: string | null, names: Record<string, string>) => void }) {
  const { t } = useAccountPresentation();
  const shown = useShownDatabase(model, section.databaseId, online);
  if (!shown) return <Options options={[]} note={<Waiting shown={shown} online={online} />} choose={ignore} />;
  const columns = linksTo(shown, hostId);
  const { within } = section;
  const gone = within && !columns.some(({ id }) => id === within);
  return (
    <Options
      value={within ?? ""}
      options={[
        ...columns.map(({ id }) => ({ id, label: rowsText(columns, id, t) })),
        ...(gone ? [{ id: within, label: t("arrange.goneColumn") }] : []),
        { id: "", label: t("arrange.viewAll") },
      ]}
      choose={(id) => choose(id || null, called(columns.find((column) => column.id === id)))}
    />
  );
}

const styles = StyleSheet.create({ notes: { gap: space[2] } });
