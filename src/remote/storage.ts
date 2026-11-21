// Partitions OpenWhispr preferences per PC workspace namespace while leaving
// Nimi's own auth keys untouched in the shared top-level document.
function isNimiKey(key: string): boolean {
  return key.startsWith("nimi.") || key.startsWith("nimi:") || key.startsWith("__nimi");
}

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
      return storage.getItem(isNimiKey(key) ? key : prefix + key);
    },
    setItem(key: string, value: string) {
      storage.setItem(isNimiKey(key) ? key : prefix + key, value);
    },
    removeItem(key: string) {
      storage.removeItem(isNimiKey(key) ? key : prefix + key);
    },
    clear() {
      for (const key of keys()) storage.removeItem(key);
    },
  };
}
