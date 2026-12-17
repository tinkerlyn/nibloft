import { shortcutOrder, type ShortcutId } from "../../sidebar/shortcuts";
import { tIn, type Locale } from "../../reuse/i18n";
import {
  ANNOTATION_COLORS,
  dateOrderFor,
  DEFAULT_LOCALE,
  EMAIL_KINDS,
  emailPrefsInput,
  updateMeInput,
  LABELED_COLORS,
  mobileCommandSchema,
  readerSettingsInput,
  type DateOrder,
  type EmailKind,
  type MobileCommand,
  type MobileCommandTarget,
  type ReaderSettings,
  type ReaderSettingsInput,
} from "../../reuse/account";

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

export type ServerPreferences = {
  locale: Locale;
  dateOrder: DateOrder | null;
  sidebarHidden: string[];
} & Record<`email.${EmailKind}`, boolean>;

export type Field = keyof ServerPreferences;
export type PreferenceEdit = { [K in Field]: { field: K; value: ServerPreferences[K] } }[Field];
export const fields = ["locale", "dateOrder", "sidebarHidden", ...EMAIL_KINDS.map((kind) => `email.${kind}` as const)] as const;
export const defaults: ServerPreferences = {
  locale: DEFAULT_LOCALE,
  dateOrder: null,
  sidebarHidden: [],
  "email.reminders": true,
  "email.mentions": true,
  "email.replies": true,
};

export type ObservedPreferences = { lineage: string; incarnation: string; target: MobileCommandTarget };
export type Notice = "conflict" | "refused" | "clock" | "parked";
export type FieldNotices = Partial<Record<Field, Notice>>;
export type PreferenceSnapshot = {
  values: ServerPreferences;
  catalogGuest?: boolean;
  shortcutOrder: ShortcutId[];
  theme: Theme;
  reader: ReaderSettingsInput;
  ready: boolean;
  pending: number;
  reset?: boolean;
  notices: FieldNotices;
  unknown: (Field | "theme")[];
};
export const initialPreferences: PreferenceSnapshot = {
  values: defaults,
  shortcutOrder: shortcutOrder([]),
  theme: "system",
  reader: {},
  ready: false,
  pending: 0,
  notices: {},
  unknown: [],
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
      return payload.email?.[field.slice("email.".length) as EmailKind];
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
      return emailPrefsInput.shape[field.slice("email.".length) as EmailKind].unwrap().safeParse(value).data;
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
