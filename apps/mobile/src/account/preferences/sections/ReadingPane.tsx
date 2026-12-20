import { readerEdits } from "../model";
import { ReaderPreferences } from "../ReaderPreferences";
import { FieldStatus, useSignedInSettings } from "../SettingsModel";

/**
 * Reading: the reader's zoom, quotes and colours. A server that keeps them gets each change as a queued preference
 * edit, as the other synced settings; an older server leaves them on this iPad.
 */
export function ReadingPane() {
  const { preferences, store, session, save } = useSignedInSettings();
  if (!store) return null;
  const synced = preferences.readerSynced;
  return (
    <ReaderPreferences
      input={preferences.reader}
      synced={synced}
      // Only a setting with something to say gets a status row: the list draws a cell for each child.
      status={(field) => (synced && (preferences.notices[field] || preferences.unknown.includes(field)) ? <FieldStatus field={field} /> : null)}
      save={(input) => save(synced ? Promise.all(readerEdits(input).map((edit) => session?.edit(edit))) : store.setReader(input))}
    />
  );
}
