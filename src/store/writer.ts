import WriterWorker from "./writer.worker.ts?worker";
import type { WriteRequest, WriteResponse } from "./writer.worker";

type Pending = { resolve: () => void; reject: (error: Error) => void };

let worker: Worker | undefined;
let nextId = 1;
const pending = new Map<number, Pending>();
let createWorker: () => Worker = () => new WriterWorker();

// A crashed worker never answers, so every outstanding write fails and the
// next write starts a fresh worker.
function fail(target: Worker, message: string) {
  if (worker !== target) return;
  worker = undefined;
  target.terminate();
  const error = new Error(message);
  for (const request of pending.values()) request.reject(error);
  pending.clear();
}

function writer(): Worker {
  if (worker) return worker;
  const created = createWorker();
  worker = created;
  created.onmessage = (event: MessageEvent<WriteResponse>) => {
    const request = pending.get(event.data.id);
    pending.delete(event.data.id);
    if (event.data.error) request?.reject(new Error(event.data.error));
    else request?.resolve();
  };
  created.onerror = (event) => {
    event.preventDefault();
    fail(created, `Storage writer stopped: ${event.message || "unknown error"}`);
  };
  created.onmessageerror = () => fail(created, "Storage writer sent an unreadable reply.");
  return created;
}

// Replaces the file at `path` (directories are created) with `data`.
export function writeFile(path: string[], data: Uint8Array | string): Promise<void> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    const request: WriteRequest = { id, path, data: bytes };
    try {
      writer().postMessage(request);
    } catch (error) {
      pending.delete(id);
      reject(error instanceof Error ? error : new Error("Could not send data to the storage writer."));
    }
  });
}

// Test hook: swap the worker factory (pass nothing to restore the real one).
export function setWriterFactory(factory?: () => Worker) {
  if (worker) fail(worker, "Storage writer replaced.");
  createWorker = factory ?? (() => new WriterWorker());
}
