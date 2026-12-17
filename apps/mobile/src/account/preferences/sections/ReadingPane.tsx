import { ReaderPreferences } from "../ReaderPreferences";
import { useSignedInSettings } from "../SettingsModel";

/** Reading: the reader's typography and colours, saved on this iPad. */
export function ReadingPane() {
  const { preferences, store, save } = useSignedInSettings();
  return store ? <ReaderPreferences input={preferences.reader} save={(input) => save(store.setReader(input))} /> : null;
}
