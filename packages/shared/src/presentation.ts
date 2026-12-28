import { z } from "zod";

/**
 * How the pages of a database's rows look: layouts, their sections, and the conditions under which a property is shown.
 * One document per database, saved, refused, copied and sent as a whole. Every rule that needs the database itself (does the
 * column exist, may it control a condition) is the server's. See docs/TRACKER_CONTRACTS.md, "The presentation document".
 */

export const PRESENTATION_FORMAT = 1;
/** Of the document as JSON, in UTF-8. Below MOBILE_COMMAND_BATCH_MAX_BYTES, so that a device can always send it. */
export const PRESENTATION_MAX_BYTES = 192 * 1024;
export const PRESENTATION_MAX_LAYOUTS = 20;
export const PRESENTATION_MAX_TABS = 20;
export const PRESENTATION_MAX_SECTIONS = 50;
export const PRESENTATION_MAX_PINNED = 15;

const id = z.string().min(1).max(64);
const name = z.string().max(100);
const distinct = (ids: readonly string[]) => new Set(ids).size === ids.length;

/**
 * One condition over one column: it holds when the cell contains at least one of these. Ids of options, rows or people; for a
 * checkbox "true" or "false". An empty cell never meets it.
 */
export const showWhenSchema = z.strictObject({ propertyId: id, isAnyOf: z.array(id).min(1).max(500).refine(distinct) });
export type ShowWhen = z.infer<typeof showWhenSchema>;

/** When a property of a section is shown. "filled": only with a value. Its condition, if it has one, comes first. */
export const PROPERTY_SHOW = ["always", "filled", "never"] as const;
export type PropertyShow = (typeof PROPERTY_SHOW)[number];

/** Kinds of sections that hold nothing but their place. The page's text is the "text" section. */
export const PLAIN_SECTION_KINDS = ["text", "links", "comments", "files", "backlinks", "activity"] as const;
export const SECTION_KINDS = ["properties", ...PLAIN_SECTION_KINDS, "view", "plugin"] as const;
export type SectionKind = (typeof SECTION_KINDS)[number];

const section = {
  /** Unique in its layout. Kept by copies: it names a place in this document only. */
  id,
  /** "": the kind's own name, in the reader's language. */
  title: name,
  /** Whether it starts folded. What a person folds afterwards is theirs and not stored here. */
  folded: z.boolean(),
  when: showWhenSchema.optional(),
};

export const propertiesSectionSchema = z.strictObject({
  ...section,
  kind: z.literal("properties"),
  items: z.array(z.strictObject({ propertyId: id, show: z.enum(PROPERTY_SHOW) })).max(500),
});
export const viewSectionSchema = z.strictObject({ ...section, kind: z.literal("view"), databaseId: id, viewId: id });
export const pluginSectionSchema = z.strictObject({
  ...section,
  kind: z.literal("plugin"),
  pluginId: z.string().regex(/^[a-z0-9_]{2,40}$/),
  /** Which of the plugin's sections. */
  name: z.string().regex(/^[a-z0-9_]{2,40}$/),
  /** Shown in its place while the plugin is off. */
  fallback: z.string().max(300),
});
const knownSectionSchema = z.discriminatedUnion("kind", [
  propertiesSectionSchema,
  z.strictObject({ ...section, kind: z.enum(PLAIN_SECTION_KINDS) }),
  viewSectionSchema,
  pluginSectionSchema,
]);
export type KnownSection = z.infer<typeof knownSectionSchema>;

const isKnownKind = (kind: string) => (SECTION_KINDS as readonly string[]).includes(kind);
/** A kind this version doesn't know: kept as it is, and skipped by every reader. */
const unknownSectionSchema = z.looseObject({
  id,
  kind: z
    .string()
    .min(1)
    .max(40)
    .refine((kind) => !isKnownKind(kind)),
});

export const presentationSectionSchema = z.union([knownSectionSchema, unknownSectionSchema]);
export type PresentationSection = z.infer<typeof presentationSectionSchema>;
export const isKnownSection = (section: PresentationSection): section is KnownSection => isKnownKind(section.kind);

export const layoutHeaderSchema = z.strictObject({
  icon: z.enum(["above", "beside", "none"]),
  cover: z.boolean(),
  /** Properties shown under the title, in order. */
  pinned: z.array(id).max(PRESENTATION_MAX_PINNED).refine(distinct),
});

export const layoutTabSchema = z.strictObject({
  id,
  name,
  main: z.array(presentationSectionSchema).max(PRESENTATION_MAX_SECTIONS),
  side: z.array(presentationSectionSchema).max(PRESENTATION_MAX_SECTIONS),
});

export const presentationLayoutSchema = z.strictObject({
  id,
  name,
  /** The rows it is for. The first layout whose condition holds is used, else the one without a condition. */
  when: showWhenSchema.optional(),
  /** Absent: the standard header. */
  header: layoutHeaderSchema.optional(),
  tabs: z.array(layoutTabSchema).min(1).max(PRESENTATION_MAX_TABS),
});
export type PresentationLayout = z.infer<typeof presentationLayoutSchema>;

export const presentationDocumentSchema = z
  .strictObject({
    format: z.literal(PRESENTATION_FORMAT),
    layouts: z.array(presentationLayoutSchema).max(PRESENTATION_MAX_LAYOUTS),
    /** Conditions by property id. They hold in every layout, in tables and in forms for new rows. */
    properties: z.record(id, showWhenSchema),
  })
  .superRefine((document, ctx) => {
    const refuse = (message: string, path: (string | number)[]) => ctx.addIssue({ code: "custom", message, path });
    if (new TextEncoder().encode(JSON.stringify(document)).length > PRESENTATION_MAX_BYTES) refuse("The document is too large.", []);
    if (!distinct(document.layouts.map((layout) => layout.id))) refuse("Two layouts have the same id.", ["layouts"]);
    if (document.layouts.filter((layout) => !layout.when).length > 1) refuse("Only one layout can be without a condition.", ["layouts"]);

    // No chains: what decides whether something is shown is itself always there.
    const checkWhen = (when: ShowWhen | undefined, path: (string | number)[]) => {
      if (when && Object.hasOwn(document.properties, when.propertyId)) refuse("A property with a condition can't control another one.", path);
    };
    for (const [propertyId, when] of Object.entries(document.properties)) checkWhen(when, ["properties", propertyId]);
    document.layouts.forEach((layout, index) => {
      const path = ["layouts", index];
      const sections = layout.tabs.flatMap((tab) => [...tab.main, ...tab.side]);
      const known = sections.filter(isKnownSection);
      checkWhen(layout.when, [...path, "when"]);
      for (const { when } of known) checkWhen(when, path);
      if (!distinct(layout.tabs.map((tab) => tab.id))) refuse("Two tabs have the same id.", path);
      if (!distinct(sections.map((entry) => entry.id))) refuse("Two sections have the same id.", path);
      // The editor of a page's text exists once.
      if (known.filter((entry) => entry.kind === "text").length > 1) refuse("The text can only be in one section.", path);
      const items = known.flatMap((entry) => (entry.kind === "properties" ? entry.items : []));
      if (!distinct(items.map((item) => item.propertyId))) refuse("A property can only be in one section.", path);
    });
  });
export type PresentationDocument = z.infer<typeof presentationDocumentSchema>;

/** Saving by the route; a device command has the version in its `base`. `baseVersion`: the version that was read, 0 when there was none. `document` null: back to the standard page. */
export const presentationInput = z.strictObject({ baseVersion: z.int().nonnegative(), document: presentationDocumentSchema.nullable() });

/** What a reader gets. `version` is null for someone who can't read the whole database: they get a part, and can't save it. */
export interface PresentationState {
  version: number | null;
  document: PresentationDocument | null;
}

/** Types of columns a condition may ask about. */
export const CONTROLLING_TYPES = ["select", "status", "multi_select", "relation", "person", "checkbox"] as const;
export const canControl = (type: string) => (CONTROLLING_TYPES as readonly string[]).includes(type);

type Cells = Readonly<Record<string, unknown>>;

/**
 * Whether a condition holds for a row. `type`: that of its controlling column, undefined when the column is gone. A column that
 * is gone, or whose type can't control anything, gives `gone`: true in the app, so that nothing disappears without a way back,
 * false on public pages.
 */
export function conditionHolds(when: ShowWhen, type: string | undefined, values: Cells, gone: boolean): boolean {
  if (type === undefined || !canControl(type)) return gone;
  const value = values[when.propertyId];
  // A checkbox never touched has no cell: it is not ticked.
  if (type === "checkbox") return when.isAnyOf.includes(String(value === true));
  return (Array.isArray(value) ? value : [value]).some((entry) => typeof entry === "string" && when.isAnyOf.includes(entry));
}

/** The columns of a row that their condition hides. A title is always shown. */
export function hiddenProperties(
  document: Pick<PresentationDocument, "properties"> | null | undefined,
  properties: readonly { id: string; type: string }[],
  values: Cells,
  gone = true,
): Set<string> {
  const hidden = new Set<string>();
  if (!document) return hidden;
  const types = new Map(properties.map((property) => [property.id, property.type]));
  for (const { id, type } of properties) {
    const when = Object.hasOwn(document.properties, id) ? document.properties[id] : undefined;
    if (when && type !== "title" && !conditionHolds(when, types.get(when.propertyId), values, gone)) hidden.add(id);
  }
  return hidden;
}
