export {
  PRESENTATION_MAX_BYTES,
  PRESENTATION_MAX_SECTIONS,
  presentationDocumentSchema,
  PROPERTY_SHOW,
} from "@nibloft/shared/presentation";
export type { PresentationDocument, PresentationPreview, PresentationState, PropertyShow, ShowWhen } from "@nibloft/shared/presentation";
export type { KnownSection, ViewSection, LayoutHeader, PresentationLayout, PresentationSection } from "@nibloft/shared/presentation";
export {
  arrangePage,
  completeLayout,
  headerOf,
  isPropertiesSection,
  layoutSections,
  resolveLayout,
  sectionApplies,
  shownTabs,
  STANDARD_KINDS,
  textTab,
  type LayoutTab,
  type PropertiesSection,
} from "@nibloft/shared/page-arrangement";
export * from "@nibloft/shared/arrange-page";
export { canControl, conditionOf } from "@nibloft/shared/show-when";
export { conditionsOf } from "@nibloft/shared/narrow-database";
export { isLinkColumn } from "@nibloft/shared/link-kinds";
