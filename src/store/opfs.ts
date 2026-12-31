// Main-thread helpers for the origin private file system (OPFS). Reads work
// everywhere; writes go through the writer worker (see writer.ts) because
// Safari before 26 has no main-thread `createWritable()`.

type IterableDir = FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> };

export function isStorageSupported(): boolean {
  return typeof navigator.storage?.getDirectory === "function" && typeof Worker !== "undefined";
}

export async function directory(path: string[], create = false): Promise<FileSystemDirectoryHandle | undefined> {
  let dir = await navigator.storage.getDirectory();
  for (const name of path) {
    try {
      dir = await dir.getDirectoryHandle(name, { create });
    } catch {
      return undefined;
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
  } catch {
    return undefined;
  }
}

export async function removePath(path: string[]): Promise<void> {
  if (!path.length) return;
  const parent = await directory(path.slice(0, -1));
  await parent?.removeEntry(path[path.length - 1], { recursive: true }).catch(() => undefined);
}

// Removes everything this app stored in OPFS, including older layouts.
export async function clearAll(): Promise<void> {
  const root = await navigator.storage.getDirectory();
  for (const entry of await entries(root)) {
    await root.removeEntry(entry.name, { recursive: true }).catch(() => undefined);
  }
}

export type StorageInfo = { usage?: number; quota?: number; persisted?: boolean };

export async function storageInfo(): Promise<StorageInfo> {
  const [estimate, persisted] = await Promise.all([
    navigator.storage?.estimate?.().catch(() => undefined),
    navigator.storage?.persisted?.().catch(() => undefined),
  ]);
  return { usage: estimate?.usage, quota: estimate?.quota, persisted };
}

// Asks the browser not to evict our data. Firefox shows a prompt.
export async function requestPersistence(): Promise<boolean> {
  try {
    return (await navigator.storage?.persist?.()) ?? false;
  } catch {
    return false;
  }
}
