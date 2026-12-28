import { useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { ConnectionError, isUnreachable } from "../../connection/errors";
import { colors, space } from "../../design/tokens";
import type { DatabaseProperty, NumberBy, NumberingPreview } from "../../reuse/database";
import type { DatabaseModel, DatabaseSelection } from "../model";
import { isUnsure } from "../model/numbering";
import { Action, ChoiceField, Field, Note, SettingsGroup, styles, SwitchRow, type OpenPicker } from "../view-config/controls";
import { lineDetail, numberPer, storedChoice, type NumberPerLine } from "./numberPreview";
import type { Columns } from "./useColumns";

/** The preview follows what is typed, once the person pauses. */
const typingPause = 300;

/**
 * "Number per" of an ID column: each project counts for itself and gives its key. It shows what the setting gives before it
 * is saved. The server counts and renumbers all rows at once, so without a connection the setting can only be read.
 */
export function NumberPer({
  model,
  selection,
  property,
  columns: { properties, choices, unsent },
  online,
  open,
  openRow,
  send,
  close,
}: {
  model: DatabaseModel;
  selection: DatabaseSelection;
  property: DatabaseProperty;
  columns: Columns;
  online: boolean;
  open: OpenPicker;
  /** Opens a project, after the sheet has closed. */
  openRow?: (id: string, databaseId: string) => void;
  send: () => void;
  close: () => void;
}) {
  const { t } = useAccountPresentation();
  const [choice, setChoice] = useState(() => storedChoice(property));
  const [answer, setAnswer] = useState<{ asked: NumberBy; preview: NumberingPreview }>();
  const [asking, setAsking] = useState(0);
  const [failed, setFailed] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const { databaseId } = selection;
  const loaded = useProjectColumns(model, properties.find(({ id }) => id === choice.relationId)?.config.databaseId ?? undefined, online);
  const now = numberPer({
    property,
    properties,
    databaseId,
    // What a rollup reads there can be here without the rest: a column is missing only from a full copy.
    targets: ({ id, config }) => {
      const found = choices.relations.find(({ property }) => property.id === id)?.targets;
      return found?.length || loaded === config.databaseId ? found : undefined;
    },
    choice,
    answer,
    t,
  });
  const { relations, relation, texts, keyColumn, numberBy } = now;
  const change = (patch: Partial<typeof choice>) => {
    setError(undefined);
    setChoice((before) => ({ ...before, ...patch }));
  };
  const words = (reason: unknown) =>
    (reason instanceof ConnectionError && (reason.details.refusal ?? (isUnreachable(reason) ? t("mobileProperty.numberPerOffline") : undefined))) || t("mobileProperty.numberPerFailed");

  const asked = numberBy && JSON.stringify(numberBy);
  const first = useRef(true);
  useEffect(() => {
    if (!asked || !online) return;
    const wanted = JSON.parse(asked) as NumberBy;
    const controller = new AbortController();
    const timer = setTimeout(
      () =>
        void model.numbering.preview(databaseId, property.id, wanted, controller.signal).then(
          (preview) => {
            if (controller.signal.aborted) return;
            setFailed(undefined);
            setAnswer({ asked: wanted, preview });
          },
          (reason: unknown) => {
            if (!controller.signal.aborted) setFailed(words(reason));
          },
        ),
      first.current ? 0 : typingPause,
    );
    first.current = false;
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
    // `words` only translates.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked, asking, databaseId, model, online, property.id]);

  const waiting = unsent.has(property.id) || (!!relation && unsent.has(relation.id));
  const save = async () => {
    const release = model.protectViewing(selection);
    setBusy(true);
    setError(undefined);
    try {
      await model.numbering.save(databaseId, property.id, now.change!);
    } catch (reason) {
      setBusy(false);
      setError(isUnsure(reason) ? t("mobileProperty.numberPerUnsure") : words(reason));
      const { unfitKeys } = reason instanceof ConnectionError ? reason.details : {};
      // The projects it names are listed at once, and looked up again.
      if (unfitKeys && answer) setAnswer({ ...answer, preview: withUnfit(answer.preview, unfitKeys.rows) });
      setAsking((count) => count + 1);
      return release();
    }
    // The columns and all keys come with the next change of the copies.
    await Promise.allSettled([selection, ...(relation ? [{ databaseId: relation.config.databaseId! }] : [])].map((each) => model.refreshForViewing(each)));
    release();
    send();
    close();
  };

  const disabled = !online || busy;
  return (
    <>
      {!online && <Note>{t("mobileProperty.numberPerOffline")}</Note>}
      {now.paused && <Note alert>{t("numberPer.paused")}</Note>}
      <ChoiceField
        label={t("numberPer.title")}
        value={relation?.id ?? ""}
        disabled={disabled}
        open={open}
        options={[{ id: "", label: t("numberPer.all") }, ...relations.map(({ id, name }) => ({ id, label: name }))]}
        change={(relationId) => change({ relationId, keyId: "", next: {}, keepFirst: false })}
      />
      <Note>
        {relation ? t("numberPer.help") : property.config.numberBy ? t("numberPer.off") : !relations.length ? t("numberPer.noRelation") : t("property.prefixHelp")}
      </Note>
      {relation && !texts && <Note>{t(online ? "common.loading" : "mobileSidebar.notDownloaded")}</Note>}
      {relation && texts && !texts.length && loaded === relation.config.databaseId && (
        <Note alert>{t("numberPer.noText", { name: choices.databases.find(({ id }) => id === relation.config.databaseId)?.title || t("common.untitled") })}</Note>
      )}
      {relation && !!texts?.length && (
        <>
          <ChoiceField
            label={t("numberPer.key")}
            value={keyColumn?.id ?? ""}
            disabled={disabled}
            open={open}
            options={texts.map(({ id, name }) => ({ id, label: name }))}
            change={(keyId) => change({ keyId, next: {} })}
          />
          <View style={styles.field}>
            <Field
              label={t("numberPer.prefix", { name: relation.name })}
              value={now.prefix}
              editable={!disabled}
              maxLength={10}
              autoCorrect={false}
              autoCapitalize="characters"
              onChangeText={(prefix) => change({ prefix })}
            />
            <Note alert={now.badPrefix}>{t(now.badPrefix ? "error.projectKeyFormat" : "numberPer.prefixHelp")}</Note>
          </View>
        </>
      )}
      {numberBy && online && failed && <Note alert>{failed}</Note>}
      {numberBy && online && !failed && !answer && <Note>{t("common.loading")}</Note>}
      {now.lines.length > 0 && (
        <SettingsGroup title={t("numberPer.next")}>
          {now.lines.map((line, index) => (
            <Line
              key={line.id}
              line={line}
              typed={choice.next[line.id]}
              disabled={disabled}
              last={index === now.lines.length - 1}
              type={(text) => change({ next: { ...choice.next, [line.id]: text } })}
              press={openRow && line.id && !line.trashed ? () => openRow(line.id, relation!.config.databaseId!) : undefined}
            />
          ))}
        </SettingsGroup>
      )}
      {now.more > 0 && <Note>{t("property.oneEntryMore", { count: now.more })}</Note>}
      {now.warnings.map((text) => (
        <Note key={text}>{text}</Note>
      ))}
      {now.several > 0 && (
        <View style={styles.field}>
          <Note alert>{t("error.severalEntries", { name: relation!.name, count: now.several })}</Note>
          <SettingsGroup>
            <SwitchRow label={t("property.oneEntryKeepFirst")} value={choice.keepFirst} disabled={disabled} change={(keepFirst) => change({ keepFirst })} last />
          </SettingsGroup>
        </View>
      )}
      {now.low && <Note alert>{t("error.nextNumberLow", { key: now.low.key, next: now.low.least })}</Note>}
      {waiting && <Note>{t("mobileProperty.waiting")}</Note>}
      {error && <Note alert>{error}</Note>}
      <Action label={t("common.save")} disabled={disabled || waiting || !now.change} press={() => void save()} />
    </>
  );
}

function withUnfit(preview: NumberingPreview, unfit: NonNullable<NumberingPreview["trashed"]>): NumberingPreview {
  const problems = new Map(unfit.map((row) => [row.id, row]));
  const here = new Set(preview.projects.map(({ id }) => id));
  return {
    ...preview,
    projects: [
      ...unfit.filter(({ id, trashed }) => !trashed && !here.has(id)).map(({ id, title, key, problem }) => ({ id, title, key, problem, items: 0, given: 0 })),
      ...preview.projects.map((project) => {
        const found = problems.get(project.id);
        return found ? { ...project, key: found.key, problem: found.problem, given: 0, next: undefined } : project;
      }),
    ],
    trashed: unfit.filter(({ trashed }) => trashed),
  };
}

function Line({
  line,
  typed,
  disabled,
  last,
  type,
  press,
}: {
  line: NumberPerLine;
  typed?: string;
  disabled: boolean;
  last: boolean;
  type: (text: string) => void;
  press?: () => void;
}) {
  const { t, scheme } = useAccountPresentation();
  const { id, key, next, problem, trashed } = line;
  const title = id ? (line.title || t("common.untitled")) + (trashed ? ` (${t("trash.title")})` : "") : line.title;
  const detail = lineDetail(line, typed, t);
  return (
    <View style={[own.line, !last && { borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.separator[scheme] }]}>
      <View style={own.text}>
        <Text
          accessibilityRole={press ? "link" : "text"}
          accessibilityLabel={title + ", " + detail.spoken}
          onPress={press}
          style={{ color: press ? colors.tint[scheme] : colors.labelPrimary[scheme] }}
        >
          {title}
        </Text>
        <Text accessible={false} style={{ color: problem ? colors.danger[scheme] : colors.labelSecondary[scheme] }}>
          {detail.text}
        </Text>
      </View>
      {next !== undefined && (
        <View style={own.number}>
          <Text accessible={false} style={{ color: colors.labelSecondary[scheme] }}>
            {key + "-"}
          </Text>
          <Field
            label={t("numberPer.next") + ": " + key}
            bare
            value={typed ?? String(next)}
            editable={!disabled}
            keyboardType="number-pad"
            maxLength={12}
            onChangeText={type}
          />
        </View>
      )}
    </View>
  );
}

/** Follows the database of the projects while the setting is open, for all its columns. Returns it once it is here. */
function useProjectColumns(model: DatabaseModel, databaseId: string | undefined, online: boolean) {
  const [loaded, setLoaded] = useState<string>();
  useEffect(() => {
    if (!databaseId || !online) return;
    let open = true;
    let release: (() => void) | undefined;
    void (async () => {
      release = await model.retainForViewing({ databaseId });
      if (!open) return release();
      if ((await model.refreshForViewing({ databaseId })) === "current" && open) setLoaded(databaseId);
    })().catch(() => undefined);
    return () => {
      open = false;
      release?.();
    };
  }, [databaseId, model, online]);
  return loaded;
}

const own = StyleSheet.create({
  line: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2], paddingHorizontal: space[3], paddingVertical: space[2] },
  text: { flexGrow: 1, flexShrink: 1, flexBasis: 200, gap: space[1] },
  number: { flexDirection: "row", alignItems: "center", gap: space[1], minWidth: 120 },
});
