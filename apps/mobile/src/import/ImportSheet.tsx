import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from "react";
import {
  AccessibilityInfo,
  Alert,
  FlatList,
  Keyboard,
  Modal,
  Pressable,
  ScrollView,
  SectionList,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton } from "../account/preferences/SettingsUI";
import { connection } from "../connection/runtime";
import { accountKey, type AccountIdentity } from "../connection/types";
import { colors, radius, space, typography } from "../design/tokens";
import { CATALOGUES, dateTimeFormat, intlLocale, type MessageKey } from "../reuse/i18n";
import { databaseSchema, type SchemaPreview } from "./api";
import { hasKeyColumn, mapCsv, maxCsvBytes, maxCsvRows, type Mapping } from "./csv";
import { sameDestination, type Destination, type ImportOption } from "./destinations";
import { fileUndoAvailable, importedContent, maxUploadFiles, maxUploadMb, type ImportJobs, type ImportRecord } from "./jobs";
import { importErrorKey } from "./messages";
import { ConnectionError } from "../connection/errors";
import type { KeyImportPreview } from "../reuse/rowKeys";
import { KeyChoice, RefusedKeyList } from "./KeyChoice";
import { TimerSymbol as SystemSymbol } from "../plugins/timer/core/native";
import { YourStorage } from "../policy/YourStorage";
import { ImportSheetBar } from "./SheetBar";
import type { Picked, PickError } from "./native";
import type { useImports } from "./useImports";

export type ImportEntry = { mode: "files" | "csv"; workspaceId?: string; parentId?: string };
type Runtime = NonNullable<ReturnType<typeof useImports>["runtime"]>;

export function ImportSheet({
  entry,
  close,
  identity,
  imports,
}: {
  entry: ImportEntry;
  close(): void;
  identity: AccountIdentity;
  imports: ReturnType<typeof useImports>;
}) {
  const { t, scheme } = useAccountPresentation();
  const options = entry.mode === "csv" ? imports.csv : imports.files;
  const closeSheet = () => {
    Keyboard.dismiss();
    close();
  };
  const dismiss = useRef(closeSheet);
  const title = entry.mode === "csv" ? t("mobileImport.csvTitle") : t("fileImport.title");
  return (
    <Modal visible presentationStyle="formSheet" animationType="slide" onRequestClose={() => dismiss.current()}>
      <SafeAreaView style={[styles.sheet, { backgroundColor: colors.background[scheme] }]}>
        {imports.runtime ? (
          <ImportFlow
            key={accountKey(identity)}
            entry={entry}
            dismiss={dismiss}
            close={closeSheet}
            identity={identity}
            runtime={imports.runtime}
            options={options}
            spaceOptions={imports.files}
            csvOptions={imports.csv}
            online={imports.online}
            projection={imports.projection}
            itemKeys={imports.itemKeys}
            canWrite={imports.canWrite}
          />
        ) : (
          <>
            <ImportSheetBar
              title={title}
              closeLabel={t("common.cancel")}
              primaryLabel=""
              primaryEnabled={false}
              onClose={closeSheet}
              onPrimary={() => {}}
              style={styles.navigation}
            />
            <Copy>{t("common.loading")}</Copy>
          </>
        )}
      </SafeAreaView>
    </Modal>
  );
}

// Apply the current content size directly. UIKit's text ramp can retain
// its previous metrics in an already-presented Fabric modal.
function ImportButton(props: ComponentProps<typeof SettingsButton>) {
  const { fontScale } = useWindowDimensions();
  return <SettingsButton {...props} textScale={fontScale} />;
}

function Copy({ children, header }: { children: ReactNode; header?: boolean }) {
  const { scheme } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const type = header ? typography.heading2 : typography.sidebarRow;
  return (
    <Text
      accessibilityRole={header ? "header" : undefined}
      allowFontScaling={false}
      style={{ color: colors.labelPrimary[scheme], fontSize: type.size * fontScale, fontWeight: type.weight, flexShrink: 1 }}
    >
      {children}
    </Text>
  );
}

function ImportFlow({
  entry,
  options,
  spaceOptions,
  csvOptions,
  runtime,
  online,
  projection,
  itemKeys,
  canWrite,
  identity,
  dismiss,
  close,
}: {
  entry: ImportEntry;
  options: ImportOption[];
  spaceOptions: ImportOption[];
  csvOptions: ImportOption[];
  runtime: Runtime;
  online: boolean;
  projection: boolean;
  itemKeys: boolean;
  canWrite(destination: Destination): Promise<boolean>;
  identity: AccountIdentity;
  dismiss: { current: () => void };
  close(): void;
}) {
  const { scheme, t, locale } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const csv = entry.mode === "csv";
  const [workspaceId, setSpace] = useState(entry.workspaceId ?? options[0]?.workspaceId ?? "");
  const [parent, setParent] = useState<string | null | undefined>(entry.parentId);
  const [query, setQuery] = useState("");
  const [view, setView] = useState<"space" | "destination" | "source" | "job" | "recent">("destination");
  const [picked, setPicked] = useState<Picked>();
  const [activeId, setActive] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<SchemaPreview>();
  const [previewVersion, setPreviewVersion] = useState(0);
  const [createColumns, setCreateColumns] = useState(true);
  /** What the server says about the keys in the file: null if there is nothing to ask, undefined until that is known. */
  const [keys, setKeys] = useState<KeyImportPreview | null>();
  const [keepKeys, setKeepKeys] = useState<boolean | null>(null);
  const [message, setMessage] = useState("");
  const draft = useRef<string>(undefined);
  const dispatching = useRef(false);
  const mounted = useRef(false);
  const pickerOpen = useRef(false);
  const dismissAlert = useRef(false);
  const jobs = runtime.jobs;
  const records = useSyncExternalStore(jobs.subscribe, jobs.getSnapshot, jobs.getSnapshot);
  const active = records.find(({ id }) => id === activeId);
  const spaces = [...new Map(options.map((option) => [option.workspaceId, option.space])).entries()];
  const destination = options.find((option) => option.workspaceId === workspaceId && option.parentId === parent);
  const databaseId = destination?.databaseId;
  const mappings = useMemo(() => (picked?.rows && preview ? mapCsv(picked.rows, preview.properties, createColumns, itemKeys ? !!keepKeys : undefined) : []), [picked, preview, createColumns, itemKeys, keepKeys]);
  // Keys of an ID column (WEB-7) can be kept, by people with full access: they are asked first, as on the web.
  const asksKeys = !!picked?.rows && !!preview && itemKeys && preview.role === "full" && hasKeyColumn(picked.rows, preview.properties);
  const keysReady = !asksKeys || keys === null || (!!keys && keepKeys !== null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (draft.current && !dispatching.current) {
        void runtime.discard(draft.current).catch(() => undefined);
        draft.current = undefined;
      }
    };
  }, [runtime]);

  useEffect(() => {
    void jobs.load().catch(() => {
      if (mounted.current) setMessage(t("mobileImport.failed"));
    });
  }, [jobs, t]);

  useEffect(() => {
    if (view !== "source" || !databaseId || !picked || !online) return;
    const controller = new AbortController();
    void databaseSchema(connection.forAccount(identity), databaseId, projection, controller.signal).then(
      (schema) => {
        if (!controller.signal.aborted) setPreview(schema);
      },
      () => {
        if (!controller.signal.aborted) setMessage(t("mobileImport.schemaUnavailable"));
      },
    );
    return () => controller.abort();
  }, [databaseId, identity, online, picked, previewVersion, projection, t, view]);

  useEffect(() => {
    setKeys(undefined);
    setKeepKeys(null);
    if (!asksKeys || !databaseId || !picked || !online) return;
    const controller = new AbortController();
    void runtime.checkKeys(databaseId, picked, controller.signal).then(
      (found) => {
        if (controller.signal.aborted) return;
        setKeys(found.kept ? found : null);
        // With keys that can't be had nobody gives up the others without choosing to.
        if (found.kept && !found.problems.length) setKeepKeys(true);
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setMessage((error instanceof ConnectionError && error.details.refusal) || t("mobileImport.keysUnchecked"));
      },
    );
    return () => controller.abort();
  }, [asksKeys, databaseId, online, picked, previewVersion, runtime, t]);

  function pickError(error: PickError, name?: string) {
    switch (error) {
      case "fileImport.error.json":
      case "fileImport.error.surfaceBatch":
        return t(error);
      case "emptyCsv":
        return t("error.emptyCsv");
      case "tooManyRows":
        return t("error.tooManyRows", { max: maxCsvRows });
      case "csvTooLarge":
        return t("mobileImport.csvTooLarge", { max: maxCsvBytes / (1024 * 1024) });
      case "uploadTooLarge":
        return t("fileImport.error.uploadTooLarge", { max: maxUploadMb });
      case "tooManyFiles":
        return t("mobileImport.tooManyFiles", { max: csv ? 1 : maxUploadFiles });
      case "unsupportedFile":
        return t("mobileImport.unsupportedFile", { name: name ?? "" });
      case "pickFailed":
        return t("mobileImport.pickFailed");
    }
  }

  async function pick() {
    if (pickerOpen.current || !online) return;
    pickerOpen.current = true;
    setBusy(true);
    setMessage("");
    try {
      const result = await runtime.pick(csv);
      if (!mounted.current) {
        if (result && "id" in result) await runtime.discard(result.id);
        return;
      }
      if (!result) return;
      if ("error" in result) {
        setMessage(pickError(result.error, result.name));
        return;
      }
      const previous = draft.current;
      draft.current = result.id;
      setPreview(undefined);
      setPicked(result);
      if (previous) await runtime.discard(previous);
    } catch {
      if (mounted.current) setMessage(t("mobileImport.pickFailed"));
    } finally {
      pickerOpen.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  async function start() {
    if (!picked || !destination || (csv && !preview) || dispatching.current || !online || !keysReady) return;
    const id = picked.id;
    dispatching.current = true;
    setMessage("");
    setActive(id);
    setView("job");
    try {
      await jobs.start(id, { workspaceId: destination.workspaceId, parentId: destination.parentId, databaseId }, picked.files, csv ? createColumns : undefined, csv && itemKeys ? !!keepKeys : undefined);
      if (!jobs.getSnapshot().some((row) => row.id === id)) throw new Error("Import was not started.");
    } catch {
      if (mounted.current) {
        if (!jobs.getSnapshot().some((row) => row.id === id)) setView("source");
        setMessage(t("mobileImport.failed"));
      }
    } finally {
      dispatching.current = false;
      if (jobs.getSnapshot().some((row) => row.id === id)) {
        draft.current = undefined;
        if (mounted.current) setPicked(undefined);
      } else if (!mounted.current) {
        await runtime.discard(id).catch(() => undefined);
      }
    }
  }

  async function recent() {
    Keyboard.dismiss();
    setView("recent");
    setMessage("");
    if (!online) return;
    try {
      const workspaceIds = new Set(spaceOptions.map((option) => option.workspaceId));
      await Promise.all([...workspaceIds].map((id) => jobs.discover(id)));
    } catch {
      if (mounted.current) setMessage(t("mobileImport.jobListFailed"));
    }
  }

  const title = view === "recent" ? t("mobileImport.recent") : t(csv ? "mobileImport.csvTitle" : "fileImport.title");
  const issue = message || (!online ? t("mobileImport.online") : "");
  const closeWithDraft = () => {
    if (pickerOpen.current || dismissAlert.current) return;
    if (dispatching.current) {
      if (jobs.getSnapshot().some(({ id }) => id === draft.current)) close();
      return;
    }
    if (!draft.current) {
      close();
      return;
    }
    dismissAlert.current = true;
    Alert.alert(t("mobileImport.discardDraft"), t("mobileImport.confirmDiscardDraft"), [
      {
        text: t("common.cancel"),
        style: "cancel",
        onPress: () => {
          dismissAlert.current = false;
        },
      },
      { text: t("mobileImport.discardFiles"), style: "destructive", onPress: close },
    ]);
  };
  dismiss.current = closeWithDraft;
  const pageName = (option: ImportOption) => option.title.trim() || t("common.untitled");
  const spaceName = (name: string) => name || t("sidebar.shared");
  const showSource = () => {
    Keyboard.dismiss();
    setView("source");
  };
  const hasPrimary = view === "destination" || view === "source";
  const canStart = online && !!destination && (view === "destination" || (!busy && !!picked && (!csv || (!!preview && keysReady))));
  const recentBySpace = new Map<string, ImportRecord[]>();
  for (const row of records) {
    const rows = recentBySpace.get(row.destination.workspaceId) ?? [];
    rows.push(row);
    recentBySpace.set(row.destination.workspaceId, rows);
  }
  const formatDate = useMemo(() => dateTimeFormat({ dateStyle: "medium", timeStyle: "short" }, intlLocale(locale)), [locale]);
  const back = () => {
    setMessage("");
    setView("destination");
  };

  return (
    <>
      <ImportSheetBar
        title={title}
        closeLabel={t(view === "job" || view === "recent" ? "common.close" : "common.cancel")}
        primaryLabel={hasPrimary ? t(view === "destination" ? "mobileImport.continue" : "fileImport.start") : ""}
        primaryEnabled={hasPrimary && canStart}
        onClose={closeWithDraft}
        onPrimary={view === "destination" ? showSource : () => void start()}
        style={styles.navigation}
      />
      {issue !== "" && (
        <View accessibilityRole="alert">
          <Copy>{issue}</Copy>
        </View>
      )}
      {view === "space" ? (
        <FlatList
          data={spaces}
          keyExtractor={([id]) => id}
          contentContainerStyle={styles.list}
          renderItem={({ item: [id, name] }) => (
            <ImportButton
              label={spaceName(name)}
              fullWidth
              checked={workspaceId === id}
              onPress={() => {
                setSpace(id);
                setParent(undefined);
                setQuery("");
                setPreview(undefined);
                setView("destination");
              }}
            />
          )}
        />
      ) : view === "destination" ? (
        <>
          <FlatList
            data={options.filter(
              (item) =>
                item.workspaceId === workspaceId &&
                (item.parentId === null || [...item.path, pageName(item)].join(" › ").toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())),
            )}
            keyExtractor={(item) => item.parentId ?? "root"}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.list}
            ListHeaderComponent={
              <View style={styles.list}>
                <Copy>{t("mobileImport.destination")}</Copy>
                <ImportButton
                  label={t("mobileImport.chooseSpace", { name: spaceName(spaces.find(([id]) => id === workspaceId)?.[1] ?? "") })}
                  onPress={() => setView("space")}
                  disabled={spaces.length < 2}
                />
                <TextInput
                  value={query}
                  onChangeText={setQuery}
                  accessibilityLabel={t("page.moveSearch")}
                  placeholder={t("page.moveSearch")}
                  placeholderTextColor={colors.labelSecondary[scheme]}
                  style={[styles.search, { color: colors.labelPrimary[scheme], borderColor: colors.separator[scheme] }]}
                />
              </View>
            }
            ListEmptyComponent={<Copy>{t("mobileImport.noDestination")}</Copy>}
            renderItem={({ item }) => (
              <DestinationRow
                label={item.parentId === null ? t("mobileImport.spaceRoot") : pageName(item)}
                path={[spaceName(item.space), ...item.path.map((part) => part.trim() || t("common.untitled"))].join(" › ")}
                depth={item.path.length + (item.parentId ? 1 : 0)}
                symbol={item.symbol}
                checked={parent === item.parentId}
                onPress={() => {
                  setParent(item.parentId);
                  setPreview(undefined);
                }}
              />
            )}
          />
          <View style={styles.bar}>
            <ImportButton label={t("mobileImport.recent")} onPress={() => void recent()} />
          </View>
        </>
      ) : view === "source" ? (
        <>
          <FlatList
            data={mappings}
            keyExtractor={(_, index) => String(index)}
            contentContainerStyle={styles.list}
            ListHeaderComponent={
              <View style={styles.list}>
                {destination && <Copy>{t("fileImport.into", { title: pageName(destination) })}</Copy>}
                {!csv && (
                  <>
                    <Copy>{t("fileImport.intro")}</Copy>
                    <Copy>{t("fileImport.surfaceHelp")}</Copy>
                  </>
                )}
                <ImportButton label={t(csv ? "mobileImport.chooseCsv" : "mobileImport.chooseFiles")} disabled={busy || !online} onPress={() => void pick()} />
                {picked && (
                  <Copy>
                    {picked.files
                      .slice(0, 5)
                      .map(({ name }) => name)
                      .join(", ")}
                    {picked.files.length > 5 ? " …" : ""}
                  </Copy>
                )}
                {!csv && (
                  <YourStorage
                    identity={identity}
                    // Someone who only has a page share has no policy to read for its space, which has no name here.
                    workspaceId={destination?.space ? destination.workspaceId : undefined}
                    adding={picked?.files.reduce((total, file) => total + file.size, 0)}
                    textScale={fontScale}
                  />
                )}
                {csv && picked && (
                  <>
                    <Copy header>{t("mobileImport.mapping")}</Copy>
                    <Copy>{t("mobileImport.csvRows", { count: (picked.rows?.length ?? 1) - 1 })}</Copy>
                    {preview?.limited && <Copy>{t("mobileImport.previewLimited")}</Copy>}
                    {preview && !(asksKeys && !keys && keys !== null) ? (
                      <View style={styles.bar}>
                        <Copy>{t("mobileImport.createColumns")}</Copy>
                        <Switch accessibilityLabel={t("mobileImport.createColumns")} value={createColumns} onValueChange={setCreateColumns} />
                      </View>
                    ) : message ? (
                      <ImportButton
                        label={t("surfaceSync.retry")}
                        disabled={!online}
                        onPress={() => {
                          setMessage("");
                          setPreviewVersion((version) => version + 1);
                        }}
                      />
                    ) : (
                      <Copy>{t("common.loading")}</Copy>
                    )}
                    {keys && <KeyChoice preview={keys} keep={keepKeys} choose={setKeepKeys} Copy={Copy} Option={KeyOption} />}
                  </>
                )}
              </View>
            }
            renderItem={({ item }) => <MappingRow mapping={item} />}
          />
          <View style={styles.bar}>
            <ImportButton label={t("common.back")} onPress={back} />
          </View>
        </>
      ) : view === "recent" ? (
        <>
          <SectionList
            sections={[...recentBySpace].map(([key, data]) => ({
              key,
              title: spaceName(spaceOptions.find((option) => option.workspaceId === key)?.space ?? ""),
              data,
            }))}
            keyExtractor={({ id }) => id}
            contentContainerStyle={styles.list}
            stickySectionHeadersEnabled={false}
            ListEmptyComponent={<Copy>{t("mobileImport.noJobs")}</Copy>}
            renderSectionHeader={({ section }) => <Copy header>{section.title}</Copy>}
            renderItem={({ item }) => (
              <DestinationRow
                label={
                  item.files
                    .slice(0, 2)
                    .map(({ name }) => name)
                    .join(", ") || jobState(item, t)
                }
                path={[formatDate.format(item.startedAt), jobState(item, t)].join(" · ")}
                onPress={() => {
                  setActive(item.id);
                  setMessage("");
                  setView("job");
                }}
              />
            )}
          />
          <ImportButton label={t("common.back")} onPress={back} />
        </>
      ) : (
        <ScrollView contentContainerStyle={styles.list}>
          {active ? (
            <JobDetails row={active} jobs={jobs} online={online} options={active.destination.databaseId ? csvOptions : spaceOptions} canWrite={canWrite} />
          ) : (
            <Copy>{t("common.loading")}</Copy>
          )}
          <View style={styles.bar}>
            <ImportButton label={t("mobileImport.recent")} onPress={() => void recent()} />
            <ImportButton label={t("mobileImport.newImport")} onPress={back} disabled={!active || active.state === "sending"} />
          </View>
        </ScrollView>
      )}
    </>
  );
}

function DestinationRow({
  label,
  path,
  depth = 0,
  symbol,
  checked,
  onPress,
}: {
  label: string;
  path: string;
  depth?: number;
  symbol?: string;
  checked?: boolean;
  onPress(): void;
}) {
  const { scheme } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  return (
    <Pressable
      accessibilityLabel={[label, path].join(", ")}
      accessibilityRole={checked === undefined ? "button" : "radio"}
      accessibilityState={{ checked }}
      onPress={onPress}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => [
        styles.destinationRow,
        {
          paddingStart: space[2] * (1 + Math.min(depth, 4)),
          backgroundColor: (pressed ? colors.fillPressed : checked ? colors.fillSelected : hovered ? colors.fillHover : colors.background)[scheme],
          borderColor: (focused || checked ? colors.focusRing : colors.separator)[scheme],
        },
      ]}
    >
      {symbol && <SystemSymbol symbol={symbol} color={colors.labelSecondary[scheme]} style={styles.symbol} />}
      <View style={styles.rowCopy}>
        <Copy>{label}</Copy>
        <Text allowFontScaling={false} style={{ color: colors.labelSecondary[scheme], fontSize: typography.propertyValue.size * fontScale }}>
          {path}
        </Text>
      </View>
    </Pressable>
  );
}

function KeyOption({ label, detail, checked, disabled, onPress }: { label: string; detail: string; checked: boolean; disabled: boolean; onPress(): void }) {
  const { scheme } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={label + ", " + detail}
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.destinationRow,
        {
          opacity: disabled ? 0.5 : 1,
          paddingStart: space[2],
          backgroundColor: (pressed ? colors.fillPressed : checked ? colors.fillSelected : colors.background)[scheme],
          borderColor: (checked ? colors.focusRing : colors.separator)[scheme],
        },
      ]}
    >
      <SystemSymbol symbol={checked ? "checkmark.circle.fill" : "circle"} color={(checked ? colors.tint : colors.labelSecondary)[scheme]} style={styles.symbol} />
      <View style={styles.rowCopy}>
        <Copy>{label}</Copy>
        <Text allowFontScaling={false} style={{ color: colors.labelSecondary[scheme], fontSize: typography.propertyValue.size * fontScale }}>
          {detail}
        </Text>
      </View>
    </Pressable>
  );
}

function MappingRow({ mapping }: { mapping: Mapping }) {
  const { t, scheme } = useAccountPresentation();
  const key = "type." + mapping.target?.type;
  const type = Object.hasOwn(CATALOGUES.en, key) ? t(key as MessageKey) : t("property.type");
  const target = mapping.target;
  const label = target
    ? t(mapping.action === "create" ? "mobileImport.mappingNew" : "mobileImport.mappingMatch", { name: target.name, type })
    : t("mobileImport.mappingIgnore");
  return (
    <View style={[styles.detail, { borderColor: colors.separator[scheme] }]}>
      <Copy>{mapping.header || t("common.untitled")}</Copy>
      <Copy>{label}</Copy>
    </View>
  );
}

type Translate = ReturnType<typeof useAccountPresentation>["t"];
const reasons = {
  offline: "mobileImport.interrupted",
  rateLimited: "mobileImport.rateLimited",
  retrying: "mobileImport.retrying",
  generationChanged: "mobileImport.generationChanged",
  receiptExpired: "mobileImport.receiptExpired",
  jobUnavailable: "mobileImport.jobUnavailable",
  failed: "mobileImport.failed",
  permission: "mobileImport.permission",
  tooLarge: "mobileImport.serverLimit",
  damagedCopy: "mobileImport.damagedCopy",
  diskFull: "mobileImport.diskFull",
  cancelledUnknown: "mobileImport.cancelledUnknown",
} as const;

function jobState(row: ImportRecord, t: Translate) {
  if (row.job?.undone) return t("mobileImport.undone");
  if (row.retryPaused) return t("mobileImport.retryPaused");
  switch (row.state) {
    case "sending":
      return t(row.possiblySent && row.destination.databaseId ? "fileImport.running" : "mobileImport.sending");
    case "processing":
      return t("fileImport.running");
    case "done":
      return t(row.job && !importedContent(row.job) ? "fileImport.nothing" : "fileImport.done");
    case "review":
      return t("mobileImport.review");
    case "unknown":
      return t("mobileImport.statusUnknown");
    case "failed":
      return t("mobileImport.failed");
    case "cancelled":
      return t("mobileImport.cancelled");
  }
}

function JobDetails({
  row,
  jobs,
  online,
  options,
  canWrite,
}: {
  row: ImportRecord;
  jobs: ImportJobs;
  online: boolean;
  options: readonly Destination[];
  canWrite(destination: Destination): Promise<boolean>;
}) {
  const { t, scheme } = useAccountPresentation();
  const { job, csv } = row;
  const phaseKey = "fileImport.phase." + job?.phase;
  const sending = row.state === "sending" && !row.retryPaused;
  const processing = row.state === "processing";
  const percent = sending ? jobs.percent(row.id) : job?.total ? Math.min(100, Math.round((job.done * 100) / job.total)) : undefined;
  const state = sending && percent === 100 ? t("fileImport.running") : jobState(row, t);
  const announce = processing && Object.hasOwn(CATALOGUES.en, phaseKey) ? t(phaseKey as MessageKey) : state;
  const canRetry = options.some((option) => sameDestination(option, row.destination));
  const errorKey = row.state === "failed" ? importErrorKey(job?.errorCode ?? row.errorCode, job?.error, job?.errorReason ?? row.errorReason) : undefined;
  const detail = row.limitMessage || (errorKey ? t(errorKey) : row.reason ? t(reasons[row.reason]) : "");
  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(announce);
  }, [announce]);
  const counts = ["pages", "databases", "rows", "files", "links"] as const;
  const failed = () => Alert.alert(t("mobileImport.failed"));
  return (
    <>
      <Copy header>{announce}</Copy>
      {!!row.files.length && (
        <Copy>
          {row.files
            .slice(0, 5)
            .map(({ name }) => name)
            .join(", ")}
        </Copy>
      )}
      {(processing || sending) && (
        <>
          <View
            accessibilityRole="progressbar"
            accessibilityLabel={state}
            accessibilityValue={percent === undefined ? { text: state } : { min: 0, max: 100, now: percent }}
            style={[styles.track, { backgroundColor: colors.fillSecondary[scheme] }]}
          >
            {percent !== undefined && <View style={[styles.track, { backgroundColor: colors.tint[scheme], width: `${percent}%` }]} />}
          </View>
          {sending && percent !== undefined && percent < 100 && <Copy>{t("fileImport.uploading", { percent })}</Copy>}
        </>
      )}
      {row.refusedKeys && <RefusedKeyList keys={row.refusedKeys} Copy={Copy} />}
      {detail && !row.refusedKeys && (!row.retryPaused || row.reason === "diskFull") && <Copy>{detail}</Copy>}
      {row.undoCounts && (
        <>
          <Copy>{t("mobileImport.undoTrashed", { count: row.undoCounts.trashed })}</Copy>
          <Copy>
            {row.undoCounts.leftInPlace === undefined ? t("mobileImport.undoKept") : t("mobileImport.undoLeft", { count: row.undoCounts.leftInPlace })}
          </Copy>
        </>
      )}
      {row.pendingUndo && <Copy>{t("mobileImport.undoing")}</Copy>}
      {csv && (
        <>
          <Copy>{t("import.done", { count: csv.imported })}</Copy>
          {!!csv.keptKeys && <Copy>{t("mobileImport.keptKeys", { count: csv.keptKeys })}</Copy>}
          {!!csv.createdColumns.length && <Copy>{t("import.created", { names: csv.createdColumns.join(", ") })}</Copy>}
          {!!csv.ignoredColumns.length && <Copy>{t("import.ignored", { names: csv.ignoredColumns.join(", ") })}</Copy>}
        </>
      )}
      {job && (
        <>
          <Copy>
            {counts
              .filter((key) => key === "pages" || job.report[key] > 0)
              .map((key) => t(`fileImport.count.${key}`, { count: job.report[key] }))
              .join(" · ")}
          </Copy>
          {!processing && <JobNotes report={job.report} />}
        </>
      )}
      {row.state === "review" && (
        <ImportButton
          label={t("mobileImport.resubmit")}
          disabled={!online || !canRetry}
          onPress={() =>
            Alert.alert(t("mobileImport.review"), t("mobileImport.confirmResubmit"), [
              { text: t("common.cancel"), style: "cancel" },
              { text: t("mobileImport.resubmit"), onPress: () => void jobs.confirm(row.id, () => canWrite(row.destination)).catch(failed) },
            ])
          }
        />
      )}
      {row.retryPaused && <ImportButton label={t("surfaceSync.retry")} disabled={!online} onPress={() => void jobs.retry(row.id).catch(failed)} />}
      {jobs.canCancel(row) && (
        <ImportButton
          label={t("mobileImport.cancelImport")}
          destructive
          onPress={() =>
            Alert.alert(t("mobileImport.cancelImport"), t("mobileImport.confirmCancel"), [
              { text: t("common.back"), style: "cancel" },
              { text: t("mobileImport.cancelImport"), style: "destructive", onPress: () => void jobs.cancel(row.id).catch(failed) },
            ])
          }
        />
      )}
      {fileUndoAvailable(job) && row.undoUnavailable && <Copy>{t("mobileImport.undoUnavailable")}</Copy>}
      {fileUndoAvailable(job) && !row.undoUnavailable && (
        <ImportButton
          label={t("fileImport.undo")}
          disabled={!online || !!row.pendingUndo || processing}
          onPress={() =>
            Alert.alert(t("fileImport.undo"), t("fileImport.confirmUndo"), [
              { text: t("common.cancel"), style: "cancel" },
              { text: t("fileImport.undo"), style: "destructive", onPress: () => void jobs.undo(row.id).catch(failed) },
            ])
          }
        />
      )}
    </>
  );
}

function JobNotes({ report }: { report: NonNullable<ImportRecord["job"]>["report"] }) {
  const { t, scheme } = useAccountPresentation();
  const [expanded, setExpanded] = useState<string>();
  const notes = Object.entries(report.notes);
  if (!notes.length) return null;
  return (
    <>
      <Copy header>{t("fileImport.notesTitle")}</Copy>
      {notes.map(([kind, count]) => {
        const key = "fileImport.note." + kind;
        const name = Object.hasOwn(CATALOGUES.en, key) ? t(key as MessageKey) : t("mobileImport.otherNote");
        const details = report.details[kind] ?? [];
        const open = expanded === kind;
        const label = t("mobileImport.noteCount", { name, count });
        return (
          <View key={kind} style={styles.list}>
            {details.length ? <ImportButton label={label} onPress={() => setExpanded(open ? undefined : kind)} /> : <Copy>{label}</Copy>}
            {open &&
              details.map(({ where, item, info }, index) => (
                <View key={index} style={[styles.detail, { borderColor: colors.separator[scheme] }]}>
                  <Copy>{[where, item].filter(Boolean).join(" › ")}</Copy>
                  {info && <Copy>{info}</Copy>}
                </View>
              ))}
            {open && count > details.length && <Copy>{t("notion.details.more", { count: count - details.length })}</Copy>}
          </View>
        );
      })}
    </>
  );
}

const styles = StyleSheet.create({
  navigation: { height: 54, marginHorizontal: -space[4] },
  destinationRow: {
    minHeight: 44,
    paddingEnd: space[2],
    paddingVertical: space[1],
    borderRadius: radius.control,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: space[2],
  },
  rowCopy: { flex: 1, gap: space[1] },
  symbol: { width: 22, height: 22 },
  sheet: { flex: 1, padding: space[4], gap: space[3] },
  bar: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", justifyContent: "space-between", gap: space[2] },
  list: { gap: space[2], paddingBottom: space[2] },
  search: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.control, minHeight: 44, padding: space[2], fontSize: typography.sidebarRow.size },
  track: { height: space[2], borderRadius: radius.capsule },
  detail: { borderTopWidth: StyleSheet.hairlineWidth, gap: space[1], paddingVertical: space[2] },
});
