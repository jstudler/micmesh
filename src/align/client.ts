import AlignWorker from "./align.worker.ts?worker";
import type { AlignRequest, AlignResults, Overview, TrackRef, WorkerReply } from "./protocol";

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; onProgress?: (fraction: number, label: string) => void };

let worker: Worker | undefined;
let nextId = 1;
const pending = new Map<number, Pending>();

function ensureWorker(): Worker {
  if (worker) return worker;
  worker = new AlignWorker();
  worker.onmessage = (event: MessageEvent<WorkerReply>) => {
    const reply = event.data;
    const entry = pending.get(reply.id);
    if (!entry) return;
    if (reply.type === "progress") {
      entry.onProgress?.(reply.fraction, reply.label);
      return;
    }
    pending.delete(reply.id);
    if (reply.type === "result") entry.resolve(reply.value);
    else entry.reject(new Error(reply.message));
  };
  worker.onerror = (event) => {
    const error = new Error(event.message || "Alignment worker failed.");
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
    worker?.terminate();
    worker = undefined;
  };
  return worker;
}

// Requests run concurrently in one shared worker.
export function alignRequest<T extends AlignRequest>(
  request: T,
  onProgress?: (fraction: number, label: string) => void,
): Promise<AlignResults[T["type"]]> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject, onProgress });
    ensureWorker().postMessage({ ...request, id });
  });
}

const overviews = new Map<string, Promise<Overview>>();

// Cached per stored track; the lanes place it on the timeline by its mapping.
export function trackOverview(track: TrackRef): Promise<Overview> {
  const key = `${track.root}/${track.manifest.trackId}/${track.manifest.frames}`;
  let value = overviews.get(key);
  if (!value) {
    value = alignRequest({ type: "overview", track: { root: track.root, manifest: track.manifest } });
    overviews.set(key, value);
    value.catch(() => overviews.delete(key));
  }
  return value;
}
