// This facade belongs to one iframe document. It never changes namespace, and
// clearing App preferences cannot clear the parent's formal login transaction.
export function workspaceStorage(storage: Storage, namespace: string): Storage {
  if (!/^[a-f0-9]{64}$/.test(namespace)) throw new Error("Invalid workspace storage partition.");
  const prefix = `openwhispr-workspace:${namespace}:`;
  const keys = () =>
    Array.from({ length: storage.length }, (_, index) => storage.key(index)).filter(
      (key): key is string => Boolean(key?.startsWith(prefix))
    );
  return {
    get length() {
      return keys().length;
    },
    key(index: number) {
      return keys()[index]?.slice(prefix.length) ?? null;
    },
    getItem(key: string) {
      return storage.getItem(prefix + key);
    },
    setItem(key: string, value: string) {
      storage.setItem(prefix + key, value);
    },
    removeItem(key: string) {
      storage.removeItem(prefix + key);
    },
    clear() {
      for (const key of keys()) storage.removeItem(key);
    },
  };
}
