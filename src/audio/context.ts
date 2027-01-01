export type InputDevice = { deviceId: string; label: string };

export const MIN_SAMPLE_RATE = 44_100;

export function reportsLowRate(device: MediaDeviceInfo): boolean {
  const rateRange = (device as InputDeviceInfo).getCapabilities?.()?.sampleRate;
  return (
    typeof rateRange === "object" &&
    rateRange !== null &&
    typeof rateRange.max === "number" &&
    rateRange.max < MIN_SAMPLE_RATE
  );
}

export function errorName(error: unknown): string {
  return typeof error === "object" && error !== null ? String((error as { name?: unknown }).name) : "";
}

export async function openStream(deviceId: string | undefined, fallback: boolean): Promise<MediaStream> {
  const audio: MediaTrackConstraints = {
    // As many as the interface has, so any input can be picked (browsers may cap at 2).
    channelCount: { ideal: 32 },
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  };
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: deviceId ? { ...audio, deviceId: { exact: deviceId } } : audio,
    });
  } catch (error) {
    const missing = ["OverconstrainedError", "NotFoundError"].includes(errorName(error));
    if (!fallback || !deviceId || !missing) throw error;
    return navigator.mediaDevices.getUserMedia({ audio });
  }
}

// resume() never settles while autoplay policy blocks it, so give up after `ms`.
export async function resumeWithin(context: AudioContext, ms = 800): Promise<boolean> {
  if (context.state === "running") return true;
  await Promise.race([
    context.resume().catch(() => undefined),
    new Promise((resolve) => window.setTimeout(resolve, ms)),
  ]);
  return (context.state as string) === "running";
}
