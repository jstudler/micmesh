import { listTracks } from "../rec/recorder";
import { INBOX_DIR, MANIFEST_FILE, segmentName, type TrackManifest } from "../rec/types";
import type { ChannelMessage, HaveReply } from "../net/channel";
import { directory, entries, readFile } from "../store/opfs";
import { writeFile } from "../store/writer";
import { FileAssembler, isValidTrackId } from "./frames";

// What the host holds of one guest track.
export type InboxTrack = {
  manifest?: TrackManifest;
  // File name → size on disk.
  files: Map<string, number>;
  peerId?: string;
};

export function isTrackComplete(track: InboxTrack): boolean {
  const manifest = track.manifest;
  if (!manifest || manifest.state === "recording") return false;
  return manifest.segments.every((segment) => track.files.get(segmentName(segment.seq)) === segment.bytes);
}

export function receivedSegments(track: InboxTrack): number {
  return track.manifest?.segments.filter((segment) => track.files.get(segmentName(segment.seq)) === segment.bytes)
    .length ?? [...track.files.keys()].filter((name) => name !== MANIFEST_FILE).length;
}

// Host side of uploads: checks and stores files from guests in inbox/ and
// answers "what do you have" so guests can resume after any interruption.
export class Receiver {
  private tracks = new Map<string, InboxTrack>();
  private assemblers = new Map<string, FileAssembler>();
  private loaded: Promise<void>;
  private listeners = new Set<() => void>();
  // Writes for one track are applied in order.
  private queues = new Map<string, Promise<unknown>>();
  // Only tracks of the host's current session are accepted.
  sessionCode?: string;

  constructor() {
    this.loaded = this.load().catch(() => undefined);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  ready(): Promise<void> {
    return this.loaded;
  }

  get(trackId: string): InboxTrack | undefined {
    return this.tracks.get(trackId);
  }

  all(): Map<string, InboxTrack> {
    return this.tracks;
  }

  forget(trackId: string) {
    this.tracks.delete(trackId);
    this.emit();
  }

  clear() {
    this.tracks.clear();
    this.emit();
  }

  dropPeer(peerId: string) {
    this.assemblers.get(peerId)?.clear();
    this.assemblers.delete(peerId);
  }

  // Control messages from one guest; returns true when handled.
  handle(message: ChannelMessage, reply: (message: ChannelMessage) => void): boolean {
    if (message.t !== "have?") return false;
    void this.loaded.then(() => reply(this.haveReply(message.trackId)));
    return true;
  }

  binary(peerId: string, frame: ArrayBuffer, reply: (message: ChannelMessage) => void) {
    let assembler = this.assemblers.get(peerId);
    if (!assembler) {
      assembler = new FileAssembler();
      this.assemblers.set(peerId, assembler);
    }
    let file;
    try {
      file = assembler.push(frame);
    } catch {
      return;
    }
    if (!file) return;
    const { trackId, name } = file;
    if (!file.ok) {
      reply({ t: "got", trackId, name, ok: false, error: file.error });
      return;
    }
    const previous = this.queues.get(trackId) ?? this.loaded;
    const next = previous
      .then(() => this.store(peerId, trackId, name, file.data))
      .then(
        () => {
          const track = this.tracks.get(trackId);
          reply({ t: "got", trackId, name, ok: true, complete: track ? isTrackComplete(track) : false });
          this.emit();
        },
        (error: unknown) => {
          reply({ t: "got", trackId, name, ok: false, error: error instanceof Error ? error.message : "Could not store file." });
        },
      );
    this.queues.set(trackId, next);
    void next.finally(() => {
      if (this.queues.get(trackId) === next) this.queues.delete(trackId);
    });
  }

  private haveReply(trackId: string): HaveReply {
    const track = isValidTrackId(trackId) ? this.tracks.get(trackId) : undefined;
    return {
      t: "have",
      trackId,
      files: Object.fromEntries([...(track?.files ?? [])].filter(([name]) => name !== MANIFEST_FILE)),
      segments: track?.manifest?.segments.length,
      state: track?.manifest?.state,
      complete: track ? isTrackComplete(track) : false,
    };
  }

  private async store(peerId: string, trackId: string, name: string, data: Uint8Array) {
    const existing = this.tracks.get(trackId);
    if (existing?.peerId && existing.peerId !== peerId) throw new Error("Track belongs to another device.");
    if (existing?.manifest && existing.manifest.deviceId !== peerId) throw new Error("Track belongs to another device.");
    let manifest: TrackManifest | undefined;
    if (name === MANIFEST_FILE) {
      manifest = JSON.parse(new TextDecoder().decode(data)) as TrackManifest;
      if (manifest?.v !== 1 || manifest.trackId !== trackId) throw new Error("Bad manifest.");
      if (manifest.deviceId !== peerId) throw new Error("Track belongs to another device.");
      if (this.sessionCode && manifest.sessionCode !== this.sessionCode) throw new Error("Track is from another session.");
    }
    await writeFile([INBOX_DIR, trackId, name], data);
    const track = existing ?? { files: new Map<string, number>() };
    track.peerId = peerId;
    if (manifest) track.manifest = manifest;
    track.files.set(name, data.length);
    this.tracks.set(trackId, track);
  }

  // Rebuilds the index from disk, so a reloaded host keeps what it received.
  private async load() {
    const root = await directory([INBOX_DIR]);
    if (!root) return;
    const manifests = new Map((await listTracks(INBOX_DIR)).map((manifest) => [manifest.trackId, manifest]));
    for (const entry of await entries(root)) {
      if (entry.kind !== "directory" || !isValidTrackId(entry.name)) continue;
      const dir = entry as FileSystemDirectoryHandle;
      const files = new Map<string, number>();
      for (const item of await entries(dir)) {
        if (item.kind !== "file") continue;
        const file = await readFile(dir, item.name);
        if (file) files.set(item.name, file.size);
      }
      const manifest = manifests.get(entry.name);
      // Received files may already be in the index from before loading finished.
      const current = this.tracks.get(entry.name);
      this.tracks.set(entry.name, {
        manifest: current?.manifest ?? manifest,
        files: new Map([...files, ...(current?.files ?? [])]),
        peerId: current?.peerId ?? manifest?.deviceId,
      });
    }
    this.emit();
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }
}
