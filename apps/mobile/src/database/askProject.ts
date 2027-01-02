import { ActionSheetIOS, Alert } from "react-native";
import type { useAccountPresentation } from "../account/preferences/AccountProvider";
import type { AskProject } from "./newRow";

type Translate = ReturnType<typeof useAccountPresentation>["t"];

/** Asks in an action sheet, as the "New" button of the web does in its menu. */
export const projectAsker =
  (t: Translate, scheme: "light" | "dark"): AskProject =>
  (name, projects) =>
    new Promise((resolve) => {
      if (!projects.length) {
        Alert.alert(t("cell.relatedUnavailable"));
        return resolve(undefined);
      }
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title: t("table.newRowIn", { name }),
          options: [...projects.map(({ title }) => title.trim() || t("common.untitled")), t("common.cancel")],
          cancelButtonIndex: projects.length,
          userInterfaceStyle: scheme,
        },
        (index) => resolve(projects[index]?.id),
      );
    });
