import { useCallback, useEffect, useRef, useState } from "react";
import type { Microphone } from "../mic/useMicrophone";
import { useWakeLock } from "../mic/useWakeLock";
import { deleteTake, listTakes, startRecording, type ActiveRecording } from "./recorder";
import type { TakeMeta } from "./types";

export type ActiveTake = { takeId: string; name: string; frames: number; sampleRate: number };

export function useRecorder(mic: Microphone, deviceLabel: string) {
  const [active, setActive] = useState<ActiveTake | undefined>(undefined);
  const [takes, setTakes] = useState<TakeMeta[]>([]);
  const [error, setError] = useState("");
  const recordingRef = useRef<ActiveRecording | undefined>(undefined);
  const micRef = useRef(mic);
  micRef.current = mic;
  const labelRef = useRef(deviceLabel);
  labelRef.current = deviceLabel;

  const refresh = useCallback(async () => {
    try {
      setTakes(await listTakes());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not read recordings.");
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const start = useCallback(async (takeId: string, name: string) => {
    if (recordingRef.current) throw new Error("Already recording.");
    const { context, input, status, devices, selectedId, sampleRate } = micRef.current;
    if (!context || !input || status !== "ready") throw new Error("Microphone is off on this device.");
    setError("");
    const recording = await startRecording({
      context,
      input,
      trackSampleRate: sampleRate,
      takeId,
      name,
      deviceLabel: labelRef.current,
      micLabel: devices.find((device) => device.deviceId === selectedId)?.label,
      onProgress: (frames, sampleRate) =>
        setActive((current) => (current?.takeId === takeId ? { ...current, frames, sampleRate } : current)),
    });
    recordingRef.current = recording;
    setActive({ takeId, name, frames: 0, sampleRate: context.sampleRate });
  }, []);

  const stop = useCallback(async (): Promise<TakeMeta | undefined> => {
    const recording = recordingRef.current;
    if (!recording) return undefined;
    try {
      const meta = await recording.stop();
      return meta;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Recording failed.");
      return undefined;
    } finally {
      recordingRef.current = undefined;
      setActive(undefined);
      await refresh();
    }
  }, [refresh]);

  const remove = useCallback(
    async (fileId: string) => {
      await deleteTake(fileId);
      await refresh();
    },
    [refresh],
  );

  useWakeLock(Boolean(active));

  // Mark mic interruptions in the take so alignment can treat the pieces separately.
  const micLost = mic.status === "recovering";
  useEffect(() => {
    recordingRef.current?.mark(micLost ? "mic-lost" : "mic-back");
  }, [micLost]);
  useEffect(() => {
    recordingRef.current?.mark(mic.muted ? "mic-muted" : "mic-unmuted");
  }, [mic.muted]);

  useEffect(() => {
    if (!active) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [active]);

  // The mic's audio graph is torn down on release; finish the take cleanly.
  useEffect(() => {
    if (!mic.context && recordingRef.current) void stop();
  }, [mic.context, stop]);

  return { active, takes, error, start, stop, remove, refresh };
}

export type Recorder = ReturnType<typeof useRecorder>;
