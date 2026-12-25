import type { ComponentType } from "react";
import type { AccountSectionId } from "../accountSections";
import { AboutPane } from "./AboutPane";
import { AgentsPane } from "./AgentsPane";
import { AppearancePane } from "./AppearancePane";
import { CapturePane } from "./CapturePane";
import { DeletePane } from "./DeletePane";
import { EmailsPane } from "./EmailsPane";
import { ImportPane } from "./ImportPane";
import { LanguagePane } from "./LanguagePane";
import { NotificationsPane } from "./NotificationsPane";
import { OfflinePane } from "./OfflinePane";
import { ProfilePane } from "./ProfilePane";
import { ReadingPane } from "./ReadingPane";
import { SecurityPane } from "./SecurityPane";

/**
 * The pane of each section: one line per section. A pane that lists many rows with its own scroll view (`scrolls`) is
 * not wrapped in the detail's scroll view. To add a section, add its id and label to `sections.ts` and mount its pane here.
 */
export const panes: Record<AccountSectionId, { Pane: ComponentType<{ visible: boolean }>; scrolls?: boolean }> = {
  profile: { Pane: ProfilePane },
  security: { Pane: SecurityPane },
  language: { Pane: LanguagePane },
  appearance: { Pane: AppearancePane },
  reading: { Pane: ReadingPane },
  emails: { Pane: EmailsPane },
  capture: { Pane: CapturePane },
  notifications: { Pane: NotificationsPane },
  offline: { Pane: OfflinePane, scrolls: true },
  import: { Pane: ImportPane },
  agents: { Pane: AgentsPane },
  about: { Pane: AboutPane },
  delete: { Pane: DeletePane },
};
