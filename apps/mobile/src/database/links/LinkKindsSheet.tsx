import { useState } from "react";
import { Alert, ScrollView, StyleSheet, Text, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { ConnectionError, isUnreachable } from "../../connection/errors";
import { colors, hitTarget, space } from "../../design/tokens";
import { roleProperty, type DatabaseProperty, type MessageKey } from "../../reuse/database";
import {
  canAdoptLink, columnsOfKind, LINK_KINDS, LINK_ROLES, MAX_LINKED_ROWS, type LinkConflicts, type LinkKind, type LinkRole, type SetStructure,
} from "../../reuse/links";
import type { DatabaseModel, DatabaseSelection } from "../model";
import { isUnsure } from "../model/numbering";
import { useColumns, type Columns } from "../schema/useColumns";
import { Action, ChoiceField, Note, SettingsGroup, SettingsRow, styles, SwitchRow, type OpenPicker } from "../view-config/controls";
import { PickingSheet } from "./PickingSheet";

/** The names of the columns the server makes. */
const HOLDS = {
  parent: "subItems.parentColumn",
  children: "subItems.childrenColumn",
  blockedBy: "dependencies.blockedByColumn",
  blocks: "dependencies.blocksColumn",
  duplicates: "duplicates.duplicatesColumn",
  duplicatedBy: "duplicates.duplicatedByColumn",
  related: "related.column",
} as const satisfies Record<LinkRole, MessageKey>;

type Props = {
  model: DatabaseModel;
  selection: DatabaseSelection;
  online: boolean;
  send: () => void;
  close: () => void;
  /** Opens a row, after the sheet has closed. */
  openRow: (id: string) => void;
};

/**
 * "Organise rows": the kinds of links between the rows of a database, switched on or off for all of it, as on the web
 * (`LinkKinds` there). A column that is there can become one. The server does it, so it takes a connection.
 */
export function LinkKindsSheet({ model, selection, online, send, close, openRow }: Props) {
  const { t } = useAccountPresentation();
  const { columns, problem, change } = useColumns(model, selection, send);
  const [adopting, setAdopting] = useState<LinkKind>();
  const [busy, setBusy] = useState<LinkKind>();
  const [error, setError] = useState<string>();

  /** What went wrong; undefined when it is done and the copy has the new columns. */
  const save = async (kind: LinkKind, change: SetStructure): Promise<unknown> => {
    const release = model.protectViewing(selection);
    setBusy(kind);
    setError(undefined);
    try {
      await model.linkKinds.save(selection.databaseId, change);
    } catch (reason) {
      if (!conflictsOf(reason)) {
        const text = reason instanceof ConnectionError && (reason.details.refusal ?? (isUnreachable(reason) ? t("mobileLinkKinds.offline") : undefined));
        setError(isUnsure(reason) ? t("mobileLinkKinds.unsure") : text || t("mobileProperty.numberPerFailed"));
      }
      return reason;
    } finally {
      // The columns and the links come with the next change of the copy.
      await model.refreshForViewing(selection).catch(() => undefined);
      setBusy(undefined);
      release();
    }
    send();
  };
  const toggle = async (kind: LinkKind, on: readonly DatabaseProperty[]) => {
    if (!on.length) return void save(kind, { [kind]: true });
    const count = await model.countLinkedRows(selection, on.map(({ id }) => id));
    const names = on.map(({ name }) => `“${name}”`).join(", ");
    Alert.alert(t(`${kind}.title`), t("linkKinds.confirmOff", { kind: t(`${kind}.title`), names, count }), [
      { text: t("common.cancel"), style: "cancel" },
      { text: t("common.delete"), style: "destructive", onPress: () => void save(kind, { [kind]: false }) },
    ]);
  };

  const properties = columns?.properties ?? [];
  const fitting = properties.filter((property) => canAdoptLink(selection.databaseId, properties, property));
  const blocks = roleProperty(properties, "blocks");
  return (
    <PickingSheet
      heading={adopting ? t(`${adopting}.title`) : t("subItems.section")}
      back={
        adopting
          ? () => {
              setError(undefined);
              setAdopting(undefined);
            }
          : undefined
      }
      close={close}
      dismiss="common.close"
    >
      {(open) => (
        <ScrollView contentContainerStyle={styles.content}>
          {!online && <Note>{t("mobileLinkKinds.offline")}</Note>}
          {(error || problem) && <Note alert>{error ?? t(problem!)}</Note>}
          {columns === undefined ? (
            <Note>{t("common.loading")}</Note>
          ) : columns === null ? (
            <Note alert>{t("mobileProperty.unavailable")}</Note>
          ) : adopting ? (
            <AdoptColumn
              key={adopting}
              kind={adopting}
              fitting={fitting}
              columns={columns}
              disabled={!online || !!busy}
              open={open}
              openRow={(id) => {
                close();
                openRow(id);
              }}
              adopt={async (adopt) => {
                const reason = await save(adopting, { adopt });
                if (!reason) setAdopting(undefined);
                return conflictsOf(reason);
              }}
            />
          ) : (
            (Object.keys(LINK_KINDS) as LinkKind[]).map((kind) => {
              const on = columnsOfKind(properties, kind);
              const waiting = on.some(({ id }) => columns.unsent.has(id));
              const shift = kind === "dependencies" ? blocks : undefined;
              const adoptable = !on.length && fitting.length > 0;
              return (
                <View key={kind} style={styles.field}>
                  <SettingsGroup>
                    <SwitchRow
                      label={t(`${kind}.title`)}
                      // Where it goes, while the server is at it.
                      value={busy === kind ? !on.length : on.length > 0}
                      disabled={!online || !!busy || waiting}
                      change={() => void toggle(kind, on)}
                      last={!shift && !adoptable}
                    />
                    {shift && (
                      <SwitchRow
                        label={t("dependencies.shift")}
                        value={!!shift.config.shiftDependents}
                        change={(shiftDependents) =>
                          void change(shift.id, (now) => ({ kind: "update", expected: now, config: { ...now.config, shiftDependents } }))
                        }
                        last
                      />
                    )}
                    {adoptable && <SettingsRow label={t("linkKinds.adopt")} disabled={!online || !!busy} press={() => setAdopting(kind)} last />}
                  </SettingsGroup>
                  <Note>{t(`${kind}.help`)}</Note>
                  {waiting && <Note>{t("mobileProperty.waiting")}</Note>}
                </View>
              );
            })
          )}
        </ScrollView>
      )}
    </PickingSheet>
  );
}

const conflictsOf = (reason: unknown) => (reason instanceof ConnectionError ? reason.details.linkConflicts : undefined);

/** Which column, and which side of the links it holds. Rows whose links break a rule of the kind are named. */
function AdoptColumn({
  kind,
  fitting,
  columns: { properties, unsent },
  disabled,
  open,
  openRow,
  adopt,
}: {
  kind: LinkKind;
  fitting: readonly DatabaseProperty[];
  columns: Columns;
  disabled: boolean;
  open: OpenPicker;
  openRow: (id: string) => void;
  adopt: (adopt: NonNullable<SetStructure["adopt"]>) => Promise<LinkConflicts | undefined>;
}) {
  const { t, scheme } = useAccountPresentation();
  const roles: readonly LinkRole[] = LINK_KINDS[kind];
  const [chosen, setChosen] = useState("");
  const [role, setRole] = useState(roles[0]!);
  const [conflicts, setConflicts] = useState<LinkConflicts>();
  const column = fitting.find(({ id }) => id === chosen) ?? fitting[0];
  if (!column) return <Note>{t("mobileProperty.unavailable")}</Note>;
  const twin = properties.find(({ id }) => id !== column.id && id === column.config.twinPropertyId);
  const left = kind === "related" ? twin : undefined;
  // The kind says how many entries a cell takes, so "One entry only" ends where it takes several.
  const freed = [{ property: column, role }, ...(twin && !left ? [{ property: twin, role: LINK_ROLES[role].twin }] : [])].filter(
    ({ property, role }) => property.config.single && !LINK_ROLES[role].single,
  );
  const waiting = unsent.has(column.id) || (!!twin && unsent.has(twin.id));
  const secondary = { color: colors.labelSecondary[scheme] };
  return (
    <>
      <ChoiceField
        label={t("linkKinds.adoptColumn")}
        value={column.id}
        disabled={disabled}
        open={open}
        options={fitting.map(({ id, name }) => ({ id, label: name }))}
        change={(id) => {
          setChosen(id);
          setConflicts(undefined);
        }}
      />
      {roles.length > 1 && (
        <ChoiceField
          label={t("linkKinds.adoptHolds")}
          value={role}
          disabled={disabled}
          open={open}
          options={roles.map((id) => ({ id, label: t(HOLDS[id]) }))}
          change={(id) => {
            setRole(id as LinkRole);
            setConflicts(undefined);
          }}
        />
      )}
      <Note>{left ? t("linkKinds.adoptLeaves", { name: left.name }) : t("linkKinds.adoptHelp")}</Note>
      {freed.map(({ property }) => (
        <Note key={property.id}>{t("linkKinds.adoptFrees", { name: property.name })}</Note>
      ))}
      {conflicts && (
        <View style={styles.field}>
          <Note alert>{t("error.linksConflict", { name: column.name })}</Note>
          <Note>{t("linkKinds.fix")}</Note>
          {conflicts.rows.map((row) => {
            const title = row.title.trim() || t("common.untitled");
            const marks = [row.template && t("template.mark"), row.trashed && t("trash.title")].filter(Boolean).join(", ");
            const what = `${marks && ` (${marks})`}: ${t(`linkKinds.problem.${row.problem}`, { max: MAX_LINKED_ROWS })}`;
            const opens = !row.trashed && !row.template;
            return (
              <Text
                key={row.id + row.problem}
                accessibilityRole={opens ? "link" : "text"}
                accessibilityLabel={title + what}
                onPress={opens ? () => openRow(row.id) : undefined}
                style={[own.conflict, secondary]}
              >
                <Text style={{ color: opens ? colors.tint[scheme] : colors.labelPrimary[scheme] }}>{title}</Text>
                {what}
              </Text>
            );
          })}
          {conflicts.total > conflicts.rows.length && <Note>{t("property.oneEntryMore", { count: conflicts.total - conflicts.rows.length })}</Note>}
        </View>
      )}
      {waiting && <Note>{t("mobileProperty.waiting")}</Note>}
      <Action
        label={t("linkKinds.adoptUse")}
        disabled={disabled || waiting}
        press={() => {
          setConflicts(undefined);
          void adopt({ propertyId: column.id, role }).then(setConflicts);
        }}
      />
    </>
  );
}

const own = StyleSheet.create({ conflict: { minHeight: hitTarget.min, paddingVertical: space[2] } });
