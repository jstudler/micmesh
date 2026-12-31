import WriterWorker from "./writer.worker.ts?worker";
import type { WriteRequest, WriteResponse } from "./writer.worker";

let worker: Worker | undefined;
let nextId = 1;
const pending = new Map<number, { resolve: () => void; reject: (error: Error) => void }>();

function writer(): Worker {
  if (worker) return worker;
  worker = new WriterWorker();
  worker.onmessage = (event: MessageEvent<WriteResponse>) => {
    const request = pending.get(event.data.id);
    pending.delete(event.data.id);
    if (event.data.error) request?.reject(new Error(event.data.error));
    else request?.resolve();
  };
  return worker;
}

// Replaces the file at `path` (directories are created) with `data`.
export function writeFile(path: string[], data: Uint8Array | string): Promise<void> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    const request: WriteRequest = { id, path, data: bytes };
    writer().postMessage(request);
  });
}
