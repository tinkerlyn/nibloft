import { shortcutOrder, type ShortcutId } from "../../sidebar/shortcuts";
import { tIn, type Locale } from "../../reuse/i18n";
import {
  ANNOTATION_COLORS,
  dateOrderFor,
  ACCOUNT_EMAIL_KINDS,
  DEFAULT_LOCALE,
  EMAIL_DEFAULTS,
  updateMeInput,
  LABELED_COLORS,
  mobileCommandSchema,
  READER_PREFERENCE_FIELDS,
  READER_PREFERENCE_KEYS,
  readerPreferencesInput,
  readerSettingsInput,
  type AnnotationColor,
  type DateOrder,
  type AccountEmailKind,
  type MobileCommand,
  type MobileCommandTarget,
  type ReaderPreferenceField,
  type ReaderPreferenceKey,
  type ReaderSettings,
  type ReaderSettingsInput,
} from "../../reuse/account";
import { AUTOMATIC_WATCHING } from "../../reuse/notices";

type AutomaticWatching = (typeof AUTOMATIC_WATCHING)[number];
type SharedCommand = Extract<MobileCommand, { type: "preferences.set" }>;
export type PreferenceCommand = Omit<SharedCommand, "payload"> & {
  payload: Omit<SharedCommand["payload"], "sidebarHidden"> & { sidebarHidden?: string[] };
};

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function parsePreferenceCommand(value: PreferenceCommand): PreferenceCommand {
  // A newer server can add sidebar items. Validate the rest using the shared command schema
  // and carry forward every string in the list received from the server.
  const sidebar = value.payload.sidebarHidden;
  if (sidebar !== undefined && !stringList(sidebar)) throw new Error("Invalid sidebar preference");
  const command = mobileCommandSchema.parse(sidebar === undefined ? value : { ...value, payload: { ...value.payload, sidebarHidden: [] } });
  if (command.type !== "preferences.set") throw new Error("Expected a preference command");
  return sidebar === undefined ? command : { ...command, payload: { ...command.payload, sidebarHidden: sidebar } };
}
export const themes = ["system", "light", "dark"] as const;
export type Theme = (typeof themes)[number];

type ReaderValue<K extends ReaderPreferenceKey> = NonNullable<ReaderSettingsInput[K]>;
/** Reader settings as the server stores them: null when the account never chose one, so the default applies. */
export type ReaderPreferenceValues = { [K in ReaderPreferenceKey as `reader.${K}`]: ReaderValue<K> | null } & Record<
  `reader.colorLabels.${AnnotationColor}`,
  string | null
>;

export type ServerPreferences = {
  locale: Locale;
  dateOrder: DateOrder | null;
  sidebarHidden: string[];
} & Record<`email.${AccountEmailKind}` | `watch.${AutomaticWatching}`, boolean> &
  ReaderPreferenceValues;

export type Field = keyof ServerPreferences;
// A reader setting is only ever set, as in the browser; null stays the server's "never chosen".
export type PreferenceEdit = {
  [K in Field]: { field: K; value: K extends ReaderPreferenceField ? NonNullable<ServerPreferences[K]> : ServerPreferences[K] };
}[Field];
export const fields = [
  "locale",
  "dateOrder",
  "sidebarHidden",
  ...ACCOUNT_EMAIL_KINDS.map((kind) => `email.${kind}` as const),
  ...AUTOMATIC_WATCHING.map((reason) => `watch.${reason}` as const),
  ...READER_PREFERENCE_FIELDS,
] as const satisfies readonly Field[];
export const defaults: ServerPreferences = {
  locale: DEFAULT_LOCALE,
  dateOrder: null,
  sidebarHidden: [],
  ...(Object.fromEntries(ACCOUNT_EMAIL_KINDS.map((kind) => [`email.${kind}`, EMAIL_DEFAULTS[kind]])) as Record<`email.${AccountEmailKind}`, boolean>),
  ...(Object.fromEntries(AUTOMATIC_WATCHING.map((reason) => [`watch.${reason}`, true])) as Record<`watch.${AutomaticWatching}`, boolean>),
  ...(Object.fromEntries(READER_PREFERENCE_FIELDS.map((field) => [field, null])) as ReaderPreferenceValues),
};

function isReaderField(field: Field): field is ReaderPreferenceField {
  return field.startsWith("reader.");
}
const colorLabelPrefix = "reader.colorLabels.";
const watchPrefix = "watch.";
const isWatchField = (field: Field): field is `watch.${AutomaticWatching}` => field.startsWith(watchPrefix);

/** The reader settings the server holds for the account, in the shape the reader settings screen edits. */
export function readerFromValues(values: ServerPreferences): ReaderSettingsInput {
  const settings: ReaderSettingsInput = {};
  const colorLabels: Partial<Record<AnnotationColor, string>> = {};
  for (const field of READER_PREFERENCE_FIELDS) {
    const value = values[field];
    if (value === null) continue;
    if (field.startsWith(colorLabelPrefix)) colorLabels[field.slice(colorLabelPrefix.length) as AnnotationColor] = value as string;
    else Object.assign(settings, { [field.slice("reader.".length)]: value });
  }
  return Object.keys(colorLabels).length ? { ...settings, colorLabels } : settings;
}

/**
 * The reader settings kept on this iPad, read setting by setting: a value this version cannot use is left out, and the
 * others are kept.
 */
export function localReader(raw: string): ReaderSettingsInput {
  let stored: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    stored = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
  const settings: ReaderSettingsInput = {};
  for (const key of READER_PREFERENCE_KEYS) {
    const value = readerPreferencesInput.shape[key].safeParse(stored[key]).data;
    if (value !== undefined) Object.assign(settings, { [key]: value });
  }
  const labels = stored.colorLabels && typeof stored.colorLabels === "object" ? (stored.colorLabels as Record<string, unknown>) : {};
  const colorLabels: Partial<Record<AnnotationColor, string>> = {};
  for (const [color, label] of Object.entries(labels)) {
    const value = readerPreferencesInput.shape.colorLabels.unwrap().safeParse({ [color]: label }).data?.[color as AnnotationColor];
    if (value !== undefined) colorLabels[color as AnnotationColor] = value;
  }
  return Object.keys(colorLabels).length ? { ...settings, colorLabels } : settings;
}

/** One queued edit for each reader setting a change sets, a color label each. */
export function readerEdits(input: ReaderSettingsInput): PreferenceEdit[] {
  const edits: PreferenceEdit[] = [];
  for (const key of READER_PREFERENCE_KEYS) {
    const value = input[key];
    if (value !== undefined) edits.push({ field: `reader.${key}`, value } as PreferenceEdit);
  }
  for (const [color, value] of Object.entries(input.colorLabels ?? {})) {
    if (typeof value === "string") edits.push({ field: `${colorLabelPrefix}${color}`, value } as PreferenceEdit);
  }
  return edits;
}

export type ObservedPreferences = { lineage: string; incarnation: string; target: MobileCommandTarget };
export type Notice = "conflict" | "refused" | "clock" | "parked";
export type FieldNotices = Partial<Record<Field, Notice>>;
export type PreferenceSnapshot = {
  values: ServerPreferences;
  catalogGuest?: boolean;
  shortcutOrder: ShortcutId[];
  theme: Theme;
  reader: ReaderSettingsInput;
  /** The server keeps the reader settings for the account; otherwise they are kept on this iPad. */
  readerSynced: boolean;
  ready: boolean;
  pending: number;
  reset?: boolean;
  notices: FieldNotices;
  unknown: (Field | "theme")[];
  /** The settings that the server keeps; an older one has fewer. */
  served: Field[];
};
export const initialPreferences: PreferenceSnapshot = {
  values: defaults,
  shortcutOrder: shortcutOrder([]),
  theme: "system",
  reader: {},
  readerSynced: false,
  ready: false,
  pending: 0,
  notices: {},
  unknown: [],
  served: [],
};

export function editPayload(edit: PreferenceEdit): PreferenceCommand["payload"] {
  switch (edit.field) {
    case "locale":
      return { id: "preferences", locale: edit.value };
    case "dateOrder":
      return { id: "preferences", dateOrder: edit.value };
    case "sidebarHidden":
      return { id: "preferences", sidebarHidden: edit.value };
    default:
      if (isReaderField(edit.field)) {
        const key = edit.field.slice("reader.".length);
        return {
          id: "preferences",
          reader: edit.field.startsWith(colorLabelPrefix)
            ? { colorLabels: { [edit.field.slice(colorLabelPrefix.length)]: edit.value } }
            : { [key]: edit.value },
        };
      }
      if (isWatchField(edit.field)) return { id: "preferences", watch: { [edit.field.slice(watchPrefix.length)]: edit.value } };
      return { id: "preferences", email: { [edit.field.slice("email.".length)]: edit.value } };
  }
}

export function fieldValue(payload: PreferenceCommand["payload"], field: Field) {
  switch (field) {
    case "locale":
    case "dateOrder":
    case "sidebarHidden":
      return payload[field];
    default:
      if (isReaderField(field)) {
        return field.startsWith(colorLabelPrefix)
          ? payload.reader?.colorLabels?.[field.slice(colorLabelPrefix.length) as AnnotationColor]
          : payload.reader?.[field.slice("reader.".length) as ReaderPreferenceKey];
      }
      if (isWatchField(field)) return payload.watch?.[field.slice(watchPrefix.length) as AutomaticWatching];
      return payload.email?.[field.slice("email.".length) as AccountEmailKind];
  }
}

export function readServerField(field: Field, value: unknown) {
  switch (field) {
    case "locale":
    case "dateOrder":
      return updateMeInput.shape[field].unwrap().safeParse(value).data;
    case "sidebarHidden":
      return stringList(value) ? value.filter((item) => item !== "inbox") : undefined;
    default:
      if (isReaderField(field)) {
        if (value === null) return null;
        if (field.startsWith(colorLabelPrefix)) {
          const color = field.slice(colorLabelPrefix.length);
          return readerPreferencesInput.shape.colorLabels.unwrap().safeParse({ [color]: value }).data?.[color as AnnotationColor];
        }
        return readerPreferencesInput.shape[field.slice("reader.".length) as ReaderPreferenceKey].unwrap().safeParse(value).data;
      }
      return typeof value === "boolean" ? value : undefined;
  }
}

export function supportedTheme(value: string): value is Theme {
  return (themes as readonly string[]).includes(value);
}

export function readerPreferences(stored: ReaderSettingsInput, locale: Locale): ReaderSettings {
  const settings = readerSettingsInput.parse(stored);
  const colorLabels = Object.fromEntries(ANNOTATION_COLORS.map((color) => [color, settings.colorLabels?.[color] ?? ""])) as Record<
    (typeof ANNOTATION_COLORS)[number],
    string
  >;
  for (const color of LABELED_COLORS) colorLabels[color] = settings.colorLabels?.[color] ?? tIn(locale, `reader.label.${color}`);
  return {
    ...settings,
    colorLabels,
    defaultColor: settings.defaultColor ?? "yellow",
    defaultZoom: settings.defaultZoom ?? "fit-width",
    dimPagesInDarkMode: settings.dimPagesInDarkMode ?? true,
    showOthersAnnotations: settings.showOthersAnnotations ?? true,
    quoteTarget: settings.quoteTarget ?? "side-pane",
  };
}

export function accountFormatting({ locale, dateOrder }: Pick<ServerPreferences, "locale" | "dateOrder">) {
  return {
    locale,
    t: (key: Parameters<typeof tIn>[1], params?: Parameters<typeof tIn>[2]) => tIn(locale, key, params),
    dateOrder: dateOrderFor(locale, dateOrder),
  };
}
