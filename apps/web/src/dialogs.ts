// The dialogs opened now and then, loaded together once the browser is idle or a button is pointed at
// (components/LateDialogs.tsx). Together, because apart they would be a dozen small files.
export { ButtonEditor } from "./buttons/ButtonEditor";
export { FileImportDialog } from "./components/FileImport";
export { HistoryDialog } from "./components/HistoryDialog";
export { NewItemDialog } from "./components/NewItemDialog";
export { TourDialog } from "./components/OnboardingTour";
export { PrintDialog } from "./components/PrintDialog";
export { SearchDialog } from "./components/SearchDialog";
export { ShareDialog } from "./components/ShareDialog";
export { TemplateGallery } from "./components/TemplateGallery";
export { WhatsNewDialog } from "./components/WhatsNew";
export { ArrangePage } from "./database/ArrangePage";
export { AutomationsDialog } from "./database/Automations";
export { AddLink, LinkItem } from "./database/LinkItem";
export { AddPageLink } from "./database/PageLinkForms";
export { AddWebLink, WebLinkName } from "./database/WebLinkForms";
export { MoveCard } from "./database/MoveCard";
export { SelectionBar } from "./database/SelectionBar";
// Small parts of a database's settings: loaded ahead with the dialogs, so that they open without a connection too.
export { default as NumberPer } from "./database/NumberPer";
export { ColumnMenu } from "./database/PropertyMenu";
export { TaskList } from "./database/TaskList";
export { default as RelatedGroupsSetting, RelatedGroupsFilter } from "./database/RelatedGroupsSetting";
