import { readerEdits } from "../model";
import { ReaderPreferences } from "../ReaderPreferences";
import { useFieldStatus, useSignedInSettings } from "../SettingsModel";

/**
 * Reading: the reader's zoom, quotes and colours. A server that keeps them gets each change as a queued preference
 * edit, as the other synced settings; an older server leaves them on this iPad.
 */
export function ReadingPane() {
  const { preferences, store, session, save } = useSignedInSettings();
  const fieldStatus = useFieldStatus();
  if (!store) return null;
  const synced = preferences.readerSynced;
  return (
    <ReaderPreferences
      input={preferences.reader}
      synced={synced}
      status={(field) => (synced ? fieldStatus(field) : null)}
      save={(input) => save(synced ? Promise.all(readerEdits(input).map((edit) => session?.edit(edit))) : store.setReader(input))}
    />
  );
}
