export const databaseName = "replica.sqlite";
export const sidecars = ["-wal", "-shm", "-journal"].map((suffix) => databaseName + suffix);
export const originalHash = /^[a-f0-9]{64}$/;
export const stagingId = /^[a-f0-9]{32}$/;

export const child = (path: string, name: string) => `${path}/${name}`;

export function accountLayout(directory: string) {
  return {
    directory,
    database: child(directory, databaseName),
    identity: child(directory, "identity.json"),
    initialized: child(directory, "initialized"),
    originals: child(directory, "originals"),
    authored: child(directory, "authored"),
    staging: child(directory, "staging"),
    caches: child(directory, "caches"),
  };
}
