export type WithLock = <T>(key: string, operation: () => Promise<T>) => Promise<T>;

const gates = new WeakMap<object, WithLock>();

/** Test and non-native clients sharing a vault in one runtime share this fallback. */
export function gateForVault(vault: object): WithLock {
  const existing = gates.get(vault);
  if (existing) return existing;
  const locks = new Map<string, Promise<unknown>>();
  const withLock: WithLock = (key, operation) => {
    const result = (locks.get(key) ?? Promise.resolve()).then(operation, operation);
    locks.set(key, result);
    return result.finally(() => {
      if (locks.get(key) === result) locks.delete(key);
    });
  };
  gates.set(vault, withLock);
  return withLock;
}
