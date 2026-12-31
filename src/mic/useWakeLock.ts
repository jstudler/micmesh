import { useEffect } from "react";

type WakeLockSentinel = { release(): Promise<void>; addEventListener(type: "release", listener: () => void): void };
type WakeLockApi = { request(type: "screen"): Promise<WakeLockSentinel> };

// Keeps the screen on while `active`. Browsers drop the lock whenever the page
// is hidden, so it is requested again each time the page becomes visible.
export function useWakeLock(active: boolean) {
  useEffect(() => {
    const api = (navigator as Navigator & { wakeLock?: WakeLockApi }).wakeLock;
    if (!active || !api) return;
    let lock: WakeLockSentinel | undefined;
    let disposed = false;

    const acquire = async () => {
      if (disposed || lock || document.visibilityState !== "visible") return;
      try {
        const sentinel = await api.request("screen");
        if (disposed) {
          void sentinel.release();
          return;
        }
        lock = sentinel;
        sentinel.addEventListener("release", () => {
          if (lock === sentinel) lock = undefined;
        });
      } catch {
        // Denied (e.g. low-power mode); recording still works with the screen managed manually.
      }
    };

    const onVisibility = () => void acquire();
    document.addEventListener("visibilitychange", onVisibility);
    void acquire();
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibility);
      void lock?.release().catch(() => undefined);
      lock = undefined;
    };
  }, [active]);
}
