// Writes whole files to OPFS with synchronous access handles.
type SyncHandle = {
  write(buffer: Uint8Array, options?: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
};
type SyncFileHandle = FileSystemFileHandle & { createSyncAccessHandle(): Promise<SyncHandle> };

export type WriteRequest = { id: number; path: string[]; data: Uint8Array };
export type WriteResponse = { id: number; error?: string };

const scope = self as unknown as {
  postMessage(message: WriteResponse): void;
  onmessage: ((event: MessageEvent<WriteRequest>) => void) | null;
};

// Writes are serialised so two requests for the same file never race for its lock.
let queue = Promise.resolve();

scope.onmessage = (event) => {
  const { id, path, data } = event.data;
  queue = queue.then(async () => {
    try {
      let dir = await navigator.storage.getDirectory();
      for (const name of path.slice(0, -1)) dir = await dir.getDirectoryHandle(name, { create: true });
      const file = (await dir.getFileHandle(path[path.length - 1], { create: true })) as SyncFileHandle;
      const handle = await file.createSyncAccessHandle();
      try {
        handle.truncate(0);
        handle.write(data, { at: 0 });
        handle.flush();
      } finally {
        handle.close();
      }
      scope.postMessage({ id });
    } catch (error) {
      scope.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
    }
  });
};
