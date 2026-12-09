import { openDatabaseSync } from "expo-sqlite";
import { createSampleStore, type SampleStore } from "./store";

let store: SampleStore | undefined;

export function openSampleStore() {
  if (store) return store;
  const db = openDatabaseSync("owner-sample-v1.sqlite");
  try {
    store = createSampleStore({
      exec: (sql) => db.execSync(sql),
      read: (sql) => db.getFirstSync(sql),
      write: (sql, value) => db.runSync(sql, value),
    });
    return store;
  } catch (error) {
    db.closeSync();
    throw error;
  }
}
