import { listTracks } from "../rec/recorder";
import { INBOX_DIR, MANIFEST_FILE, segmentName, type TrackManifest } from "../rec/types";
import type { ChannelMessage, HaveReply } from "../net/channel";
import { directory, entries, readFile } from "../store/opfs";
import { writeFile } from "../store/writer";
import { FileAssembler, isValidTrackId } from "./frames";
import { MAX_SEGMENTS, manifestProblem } from "./manifest";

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
  return (
    track.manifest?.segments.filter((segment) => track.files.get(segmentName(segment.seq)) === segment.bytes).length ??
    [...track.files.keys()].filter((name) => name !== MANIFEST_FILE).length
  );
}

// Segment files a track holds, or its manifest declares, whichever is more.
function segmentCount(manifest: TrackManifest | undefined, files: Map<string, number>): number {
  const stored = files.size - (files.has(MANIFEST_FILE) ? 1 : 0);
  return Math.max(manifest?.segments.length ?? 0, stored);
}

// Sequence number of a segment file name, or undefined for the manifest.
function segmentSeq(name: string): number | undefined {
  return name === MANIFEST_FILE ? undefined : Number(name.slice(0, 6));
}

// What one guest may put on the host during a session, and the free space
// guests can never use (so the host's own recording keeps room).
export type ReceiverLimits = {
  tracksPerDevice: number;
  // Declared or stored segments over all of a device's tracks, so many tiny
  // segments can't flood the index even within the byte limit.
  segmentsPerDevice: number;
  bytesPerDevice: number;
  queuedBytesPerDevice: number;
  reserveBytes: number;
  reserveFraction: number;
};

export const DEFAULT_LIMITS: ReceiverLimits = {
  tracksPerDevice: 256,
  segmentsPerDevice: 34_560,
  bytesPerDevice: 16 * 1024 ** 3,
  queuedBytesPerDevice: 64 * 1024 ** 2,
  reserveBytes: 512 * 1024 ** 2,
  reserveFraction: 0.05,
};

export type SpaceEstimate = { usage?: number; quota?: number };
const SPACE_CACHE_MS = 5_000;

export const HOST_FULL = "Host storage is full.";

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
  // Set when the inbox on disk could not be read; nothing is lost, but the
  // collection view is incomplete.
  loadError?: string;
  private queued = new Map<string, number>();
  private space?: { at: number; estimate: SpaceEstimate; written: number };
  private limits: ReceiverLimits;
  private estimate: () => Promise<SpaceEstimate>;

  constructor(options: { limits?: Partial<ReceiverLimits>; estimate?: () => Promise<SpaceEstimate> } = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.estimate = options.estimate ?? (async () => (await navigator.storage?.estimate?.()) ?? {});
    this.loaded = this.load().catch((error: unknown) => {
      this.loadError = `Could not read received recordings: ${error instanceof Error ? error.message : String(error)}`;
      this.emit();
    });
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
    const size = file.data.length;
    const queued = this.queued.get(peerId) ?? 0;
    if (queued + size > this.limits.queuedBytesPerDevice) {
      reply({ t: "got", trackId, name, ok: false, error: "Host is busy; send again." });
      return;
    }
    this.queued.set(peerId, queued + size);
    const previous = this.queues.get(trackId) ?? this.loaded;
    const next = previous
      .then(() => this.store(peerId, trackId, name, file.data))
      .finally(() => {
        const left = (this.queued.get(peerId) ?? size) - size;
        if (left > 0) this.queued.set(peerId, left);
        else this.queued.delete(peerId);
      })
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
      const problem = manifestProblem(manifest, trackId);
      if (problem) throw new Error(problem);
      if (existing?.manifest?.segments.length && existing.manifest.channels !== manifest.channels) {
        throw new Error("Track layout changed.");
      }
      if (manifest.deviceId !== peerId) throw new Error("Track belongs to another device.");
      if (this.sessionCode && manifest.sessionCode !== this.sessionCode) throw new Error("Track is from another session.");
    } else {
      const seq = segmentSeq(name)!;
      // A finished manifest lists every segment; anything else is not part of the track.
      const final = existing?.manifest && existing.manifest.state !== "recording" ? existing.manifest : undefined;
      if (seq >= MAX_SEGMENTS || (final && seq >= final.segments.length)) throw new Error("Segment is not part of the track.");
    }
    this.checkSegments(peerId, existing, name, manifest);
    await this.checkRoom(peerId, existing, name, data.length);
    await writeFile([INBOX_DIR, trackId, name], data);
    if (this.space) this.space.written += data.length;
    const track = existing ?? { files: new Map<string, number>() };
    track.peerId = peerId;
    if (manifest) track.manifest = manifest;
    track.files.set(name, data.length);
    this.tracks.set(trackId, track);
  }

  // Throws when this file would take a guest past its segment limit. Checked
  // even when a file adds no bytes, since a rewritten manifest can declare more.
  private checkSegments(peerId: string, existing: InboxTrack | undefined, name: string, manifest: TrackManifest | undefined) {
    const files = existing?.files ?? new Map<string, number>();
    const before = segmentCount(existing?.manifest, files);
    const after = segmentCount(manifest ?? existing?.manifest, files.has(name) ? files : new Map([...files, [name, 0]]));
    if (after <= before) return;
    let total = 0;
    for (const track of this.tracks.values()) {
      if (track.peerId === peerId) total += segmentCount(track.manifest, track.files);
    }
    if (total - before + after > this.limits.segmentsPerDevice) throw new Error("Too many segments from this device.");
  }

  // Throws when this file would take a guest past its limits or eat into the
  // host's free-space reserve.
  private async checkRoom(peerId: string, existing: InboxTrack | undefined, name: string, size: number) {
    const growth = size - (existing?.files.get(name) ?? 0);
    if (growth <= 0) return;
    let tracks = 0;
    let bytes = 0;
    for (const track of this.tracks.values()) {
      if (track.peerId !== peerId) continue;
      tracks += 1;
      for (const fileSize of track.files.values()) bytes += fileSize;
    }
    if (!existing && tracks >= this.limits.tracksPerDevice) throw new Error("Too many tracks from this device.");
    if (bytes + growth > this.limits.bytesPerDevice) throw new Error("This device reached its storage limit on the host.");
    const now = Date.now();
    if (!this.space || now - this.space.at > SPACE_CACHE_MS) {
      this.space = { at: now, estimate: await this.estimate().catch(() => ({})), written: 0 };
    }
    const { usage, quota } = this.space.estimate;
    if (usage === undefined || !quota) return;
    const reserve = Math.max(this.limits.reserveBytes, quota * this.limits.reserveFraction);
    if (usage + this.space.written + growth > quota - reserve) throw new Error(HOST_FULL);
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
