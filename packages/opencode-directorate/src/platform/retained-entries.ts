export const RETAINED_ENTRIES = 4096;

export const retainNewest = <K, V>(entries: Map<K, V>, key: K, value: V) => {
  entries.delete(key);
  entries.set(key, value);

  for (const oldest of entries.keys()) {
    if (entries.size <= RETAINED_ENTRIES) {
      break;
    }

    entries.delete(oldest);
  }
};
