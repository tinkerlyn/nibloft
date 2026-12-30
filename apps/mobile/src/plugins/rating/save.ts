import { AccessibilityInfo, Alert } from "react-native";
import type { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { createEditSession } from "../../database/cells/core/editSession";
import { failureKey } from "../../database/refusals";
import type { CellValue } from "../../reuse/database";
import { RatingConflict } from "./conflict";
import { ratingEdit, type RatingEdit } from "./value";

export type RatingCommit = (value: string | null, expected: CellValue) => Promise<void>;
type Translate = ReturnType<typeof useAccountPresentation>["t"];

export async function saveRating(current: CellValue, next: string | null, commit: RatingCommit, t: Translate) {
  let failure: unknown;
  const result = await createEditSession(current).submit(current, next, async () => {
    try {
      await commit(next, current);
    } catch (error) {
      failure = error;
      throw error;
    }
  });
  if (result === "saved") AccessibilityInfo.announceForAccessibility(t("common.saved"));
  if (result !== "failed") return true;

  if (failure instanceof RatingConflict) {
    const actual = failure.current;
    if (actual === next) return true;
    Alert.alert(t("mobileSidebar.syncConflicted"), undefined, [
      { text: t("mobileDiscussion.keepServer"), style: "cancel" },
      { text: t("mobileDatabase.replaceValue"), onPress: () => void saveRating(actual, next, commit, t) },
    ]);
  } else Alert.alert(t(failureKey(failure)));
  return false;
}

/** Serialize adjacent gestures against prior local commits, without rebasing over a peer's change. */
export function ratingEdits() {
  let latest: { observed: CellValue; value: string | null; saved: Promise<boolean> } | undefined;
  return (observed: CellValue, edit: RatingEdit, commit: RatingCommit, t: Translate) => {
    const previous = latest;
    const follows = previous && Object.is(previous.observed, observed);
    const expected = follows ? previous.value : observed;
    const next = ratingEdit(expected, edit);
    if (next === undefined) return Promise.resolve(false);
    const save = () => saveRating(expected, next, commit, t);
    const saved = previous ? previous.saved.then((ok) => (!follows || ok) && save()) : save();
    const entry = { observed, value: next, saved };
    latest = entry;
    void saved.then((ok) => {
      if (!ok && latest === entry) latest = undefined;
    });
    return saved;
  };
}
