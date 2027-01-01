import { useCallback, useEffect, useRef, useState } from "react";
import type { Inputs } from "../audio/useInputs";
import { useWakeLock } from "../audio/useWakeLock";
import { deleteTrack, finalizeStaleTracks, listTracks, startRecording, type ActiveRecording } from "./recorder";
import { TRACKS_DIR, type TrackManifest } from "./types";

export type ActiveTake = { takeId: string; name: string; frames: number; sampleRate: number; tracks: number };

export type RecorderIdentity = { sessionCode?: string; deviceId: string; deviceName: string };

// Records every live channel of this device into its own track.
export function useRecorder(inputs: Inputs, identity: RecorderIdentity, onSegment?: (trackId: string) => void) {
  const [active, setActive] = useState<ActiveTake | undefined>(undefined);
  const [tracks, setTracks] = useState<TrackManifest[]>([]);
  const [error, setError] = useState("");
  const recordingsRef = useRef<ActiveRecording[]>([]);
  const inputsRef = useRef(inputs);
  inputsRef.current = inputs;
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const onSegmentRef = useRef(onSegment);
  onSegmentRef.current = onSegment;

  const refresh = useCallback(async () => {
    try {
      setTracks(await listTracks(TRACKS_DIR));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not read recordings.");
    }
  }, []);

  useEffect(() => {
    // Takes cut off by a reload or crash are closed first, so they can upload.
    void finalizeStaleTracks()
      .catch(() => [])
      .then(refresh);
  }, [refresh]);

  const start = useCallback(
    async (takeId: string, name: string) => {
      if (recordingsRef.current.length) throw new Error("Already recording.");
      const { context, channels, devices } = inputsRef.current;
      const live = channels.filter((channel) => channel.status === "ready" && channel.input);
      if (!context || !live.length) throw new Error("Microphone is off on this device.");
      const { sessionCode, deviceId, deviceName } = identityRef.current;
      setError("");
      const started: ActiveRecording[] = [];
      try {
        for (const [index, channel] of live.entries()) {
          started.push(
            await startRecording({
              context,
              input: channel.input!,
              channels: channel.width,
              base: {
                trackId: `${takeId}.${deviceId.slice(0, 8)}.${channel.id}.${crypto.randomUUID().slice(0, 6)}`,
                sessionCode,
                takeId,
                takeName: name,
                deviceId,
                deviceName,
                channelId: channel.id,
                channelName: channel.name,
                inputLabel: devices.find((device) => device.deviceId === channel.deviceId)?.label,
                trackSampleRate: channel.sampleRate,
                inputs: channel.width === 2 ? [channel.firstInput, channel.firstInput + 1] : [channel.firstInput],
              },
              onProgress: (frames, sampleRate) => {
                if (index !== 0) return;
                setActive((current) => (current?.takeId === takeId ? { ...current, frames, sampleRate } : current));
              },
              onSegment: (trackId) => onSegmentRef.current?.(trackId),
            }),
          );
        }
      } catch (cause) {
        await Promise.allSettled(started.map((recording) => recording.stop()));
        await refresh();
        throw cause;
      }
      recordingsRef.current = started;
      setActive({ takeId, name, frames: 0, sampleRate: context.sampleRate, tracks: started.length });
      await refresh();
      return started.length;
    },
    [refresh],
  );

  const stop = useCallback(async (): Promise<TrackManifest[]> => {
    const recordings = recordingsRef.current;
    if (!recordings.length) return [];
    recordingsRef.current = [];
    const results = await Promise.allSettled(recordings.map((recording) => recording.stop()));
    const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failed) setError(failed.reason instanceof Error ? failed.reason.message : "Recording failed.");
    setActive(undefined);
    await refresh();
    return results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  }, [refresh]);

  const remove = useCallback(
    async (trackIds: string[]) => {
      setError("");
      let failed = 0;
      for (const trackId of trackIds) await deleteTrack(TRACKS_DIR, trackId).catch(() => (failed += 1));
      await refresh();
      if (failed) setError(`Could not delete ${failed} of ${trackIds.length} tracks. They are still listed; try again.`);
      return failed === 0;
    },
    [refresh],
  );

  useWakeLock(Boolean(active));

  // Mark mic interruptions in each channel's track so alignment can treat the pieces separately.
  const previous = useRef(new Map<string, { lost: boolean; muted: boolean }>());
  useEffect(() => {
    for (const channel of inputs.channels) {
      const now = { lost: channel.status === "recovering", muted: channel.muted };
      const before = previous.current.get(channel.id);
      previous.current.set(channel.id, now);
      const recording = recordingsRef.current.find((item) => item.channelId === channel.id);
      if (!recording || !before) continue;
      if (now.lost !== before.lost) recording.mark(now.lost ? "mic-lost" : "mic-back");
      if (now.muted !== before.muted) recording.mark(now.muted ? "mic-muted" : "mic-unmuted");
    }
  }, [inputs.channels]);

  useEffect(() => {
    if (!active) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [active]);

  // The audio graph is torn down when every channel is released; finish the take cleanly.
  useEffect(() => {
    if (!inputs.context && recordingsRef.current.length) void stop();
  }, [inputs.context, stop]);

  return { active, tracks, error, start, stop, remove, refresh };
}

export type Recorder = ReturnType<typeof useRecorder>;
