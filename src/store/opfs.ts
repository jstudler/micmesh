// Main-thread helpers for the origin private file system (OPFS). Reads work
// everywhere; writes go through the writer worker (see writer.ts) because
// Safari before 26 has no main-thread `createWritable()`.

type IterableDir = FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> };

export function isStorageSupported(): boolean {
  return typeof navigator.storage?.getDirectory === "function" && typeof Worker !== "undefined";
}

// Only a missing entry means "not there"; quota, permission and I/O errors
// propagate so they never look like an empty collection.
export function isMissing(error: unknown): boolean {
  return error instanceof DOMException && (error.name === "NotFoundError" || error.name === "TypeMismatchError");
}

export async function directory(path: string[], create = false): Promise<FileSystemDirectoryHandle | undefined> {
  let dir = await navigator.storage.getDirectory();
  for (const name of path) {
    try {
      dir = await dir.getDirectoryHandle(name, { create });
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }
  return dir;
}

export async function entries(dir: FileSystemDirectoryHandle): Promise<FileSystemHandle[]> {
  const list: FileSystemHandle[] = [];
  for await (const entry of (dir as IterableDir).values()) list.push(entry);
  return list;
}

export async function readFile(dir: FileSystemDirectoryHandle, name: string): Promise<File | undefined> {
  try {
    return await (await dir.getFileHandle(name)).getFile();
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

// Removing something that is already gone succeeds; anything else throws.
export async function removePath(path: string[]): Promise<void> {
  if (!path.length) return;
  const parent = await directory(path.slice(0, -1));
  try {
    await parent?.removeEntry(path[path.length - 1], { recursive: true });
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

export class CleanupError extends Error {
  constructor(
    readonly failed: string[],
    readonly removed: number,
  ) {
    super(
      `Could not delete ${failed.length} of ${failed.length + removed} items (${failed.join(", ")}). Close other Micmesh tabs and try again.`,
    );
    this.name = "CleanupError";
  }
}

// Removes everything this app stored in OPFS, including older layouts. Tries
// every entry, then throws a CleanupError listing the ones that remain.
export async function clearAll(): Promise<void> {
  const root = await navigator.storage.getDirectory();
  const failed: string[] = [];
  let removed = 0;
  for (const entry of await entries(root)) {
    try {
      await root.removeEntry(entry.name, { recursive: true });
      removed += 1;
    } catch (error) {
      if (isMissing(error)) removed += 1;
      else failed.push(entry.name);
    }
  }
  if (failed.length) throw new CleanupError(failed, removed);
}

export type StorageInfo = { usage?: number; quota?: number; persisted?: boolean };

export async function storageInfo(): Promise<StorageInfo> {
  const [estimate, persisted] = await Promise.all([
    navigator.storage?.estimate?.().catch(() => undefined),
    navigator.storage?.persisted?.().catch(() => undefined),
  ]);
  return { usage: estimate?.usage, quota: estimate?.quota, persisted };
}

// The browser's quota is a ceiling for this site, not free disk space; both
// numbers are estimates (browsers round and pad them).
export function storageSummary(info: StorageInfo, format: (bytes: number) => string): string {
  const { usage, quota } = info;
  if (usage === undefined && !quota) return "Usage unknown";
  if (usage === undefined) return `Limit about ${format(quota!)}`;
  if (!quota) return `About ${format(usage)} used`;
  return `About ${format(usage)} used · about ${format(Math.max(0, quota - usage))} left of a ${format(quota)} limit`;
}

// Asks the browser not to evict our data. Firefox shows a prompt.
export async function requestPersistence(): Promise<boolean> {
  try {
    return (await navigator.storage?.persist?.()) ?? false;
  } catch {
    return false;
  }
}
