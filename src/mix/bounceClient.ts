import { directory, readFile, removePath } from "../store/opfs";
import MixWorker from "./mix.worker.ts?worker";
import type { MixSettings } from "./params";
import type { MixPlan } from "./plan";
import { trackRefs } from "./player";
import { MIXDOWN_DIR, type MixWorkerReply } from "./protocol";

// Renders the whole mix into an OPFS file in a worker; resolves with the
// disk-backed file, so even hour-long mixes never sit in memory.
export async function bounceToFile(
  takeId: string,
  plan: MixPlan,
  settings: MixSettings,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
): Promise<File> {
  await removePath([MIXDOWN_DIR]).catch(() => undefined);
  const file = `${takeId.replace(/[^A-Za-z0-9_-]/g, "_")}.wav`;
  const worker = new MixWorker();
  try {
    await new Promise<void>((resolve, reject) => {
      const cancel = () => worker.postMessage({ type: "cancel" });
      signal.addEventListener("abort", cancel, { once: true });
      worker.onmessage = (event: MessageEvent<MixWorkerReply>) => {
        const reply = event.data;
        if (reply.type === "progress") onProgress(reply.fraction);
        else {
          signal.removeEventListener("abort", cancel);
          if (reply.type === "done") resolve();
          else reject(reply.aborted ? new DOMException("Bounce cancelled.", "AbortError") : new Error(reply.message));
        }
      };
      worker.onerror = (event) => reject(new Error(event.message || "Mix worker failed."));
      worker.postMessage({
        type: "bounce",
        file,
        tracks: trackRefs(plan),
        settings,
        start: plan.start,
        frames: plan.frames,
        rate: plan.rate,
      });
      if (signal.aborted) cancel();
    });
  } finally {
    worker.terminate();
  }
  const dir = await directory([MIXDOWN_DIR]);
  const result = dir ? await readFile(dir, file) : undefined;
  if (!result) throw new Error("The bounced mix is missing.");
  return result;
}

export const clearMixdowns = () => removePath([MIXDOWN_DIR]).catch(() => undefined);
