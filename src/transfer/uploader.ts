import { listTracks, readManifest, saveManifest } from "../rec/recorder";
import { MANIFEST_FILE, TRACKS_DIR, segmentName, type TrackManifest } from "../rec/types";
import type { ChannelMessage, HaveReply } from "../net/channel";
import type { PeerLink } from "../net/peer";
import { directory, readFile } from "../store/opfs";
import { fileFrames } from "./frames";

export type UploadStatus = {
  // Segments the host holds, out of those closed so far.
  sent: number;
  total: number;
  confirmed: boolean;
  error?: string;
};

type GotReply = Extract<ChannelMessage, { t: "got" }>;

const REPLY_TIMEOUT_MS = 60_000;
const RETRY_MS = 5_000;

// Sends this device's tracks for one session to the host, segment by
// segment while recording and the rest after. Idempotent: each pass asks the
// host what it already has, so reconnects and reloads simply resume.
export class Uploader {
  private running = false;
  private again = false;
  private disposed = false;
  // Bumped when the link drops, so frame loops of the old link stop.
  private generation = 0;
  private timer?: number;
  private waiting = new Map<string, (reply: HaveReply | GotReply | undefined) => void>();
  private status: Record<string, UploadStatus> = {};
  private readonly options: {
    sessionCode: string;
    link: () => PeerLink | undefined;
    onStatus: (status: Record<string, UploadStatus>) => void;
  };

  constructor(options: Uploader["options"]) {
    this.options = options;
    this.timer = window.setInterval(() => this.kick(), RETRY_MS);
  }

  // Runs a pass now, or right after the current one.
  kick() {
    if (this.disposed) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    void this.pass()
      .catch(() => undefined)
      .finally(() => {
        this.running = false;
        if (this.again) {
          this.again = false;
          this.kick();
        }
      });
  }

  // Returns true when the message was an upload reply.
  handle(message: ChannelMessage): boolean {
    if (message.t === "have") {
      this.resolve(`have:${message.trackId}`, message);
      return true;
    }
    if (message.t === "got") {
      this.resolve(`got:${message.trackId}/${message.name}`, message);
      return true;
    }
    return false;
  }

  // The link dropped: abandon waits; the next pass starts over.
  reset() {
    this.generation += 1;
    for (const resolve of this.waiting.values()) resolve(undefined);
    this.waiting.clear();
  }

  dispose() {
    this.disposed = true;
    window.clearInterval(this.timer);
    this.reset();
  }

  private resolve(key: string, reply: HaveReply | GotReply) {
    const resolve = this.waiting.get(key);
    this.waiting.delete(key);
    resolve?.(reply);
  }

  // The reply timeout starts once send() has finished, so slow links get as
  // long as they need to transmit a file.
  private request<T extends HaveReply | GotReply>(key: string, send: () => boolean | Promise<boolean>): Promise<T | undefined> {
    this.waiting.get(key)?.(undefined);
    return new Promise<T | undefined>((resolve) => {
      let timer: number | undefined;
      const finish = (reply: HaveReply | GotReply | undefined) => {
        window.clearTimeout(timer);
        if (this.waiting.get(key) === finish) this.waiting.delete(key);
        resolve(reply as T | undefined);
      };
      this.waiting.set(key, finish);
      Promise.resolve(send()).then(
        (sent) => {
          if (this.waiting.get(key) !== finish) return;
          if (!sent) finish(undefined);
          else timer = window.setTimeout(() => finish(undefined), REPLY_TIMEOUT_MS);
        },
        () => finish(undefined),
      );
    });
  }

  private setStatus(trackId: string, status: UploadStatus) {
    this.status = { ...this.status, [trackId]: status };
    this.options.onStatus(this.status);
  }

  private async pass() {
    const tracks = (await listTracks(TRACKS_DIR)).filter((track) => track.sessionCode === this.options.sessionCode);
    for (const track of tracks) {
      if (track.confirmedAt) {
        if (!this.status[track.trackId]?.confirmed) {
          this.setStatus(track.trackId, { sent: track.segments.length, total: track.segments.length, confirmed: true });
        }
        continue;
      }
      const link = this.options.link();
      if (!link?.canSendBinary || this.disposed) return;
      await this.uploadTrack(link, track.trackId);
    }
  }

  private async uploadTrack(link: PeerLink, trackId: string) {
    const manifest = await readManifest(TRACKS_DIR, trackId);
    if (!manifest || manifest.confirmedAt) return;
    const total = manifest.segments.length;
    const have = await this.request<HaveReply>(`have:${trackId}`, () => link.send({ t: "have?", trackId }));
    if (!have) return;
    const held = (segment: { seq: number; bytes: number }) => have.files[segmentName(segment.seq)] === segment.bytes;
    let sent = manifest.segments.filter(held).length;
    this.setStatus(trackId, { sent, total, confirmed: false });

    const dir = await directory([TRACKS_DIR, trackId]);
    if (!dir) return;
    for (const segment of manifest.segments) {
      if (held(segment)) continue;
      const name = segmentName(segment.seq);
      const file = await readFile(dir, name);
      if (!file || file.size < segment.bytes) {
        this.setStatus(trackId, { sent, total, confirmed: false, error: `Segment ${segment.seq} is missing on this device.` });
        continue;
      }
      const data = new Uint8Array(await file.slice(0, segment.bytes).arrayBuffer());
      const got = await this.sendFile(link, trackId, name, data, segment.crc);
      if (!got) return;
      if (!got.ok) {
        this.setStatus(trackId, { sent, total, confirmed: false, error: got.error ?? "The host rejected a segment." });
        return;
      }
      sent += 1;
      this.setStatus(trackId, { sent, total, confirmed: false });
    }

    // The host lists a track once it has the manifest; resend it whenever it changed.
    let complete = have.complete && have.state === manifest.state && have.segments === total;
    if (have.segments !== total || have.state !== manifest.state) {
      const data = new TextEncoder().encode(JSON.stringify(stripLocal(manifest)));
      const got = await this.sendFile(link, trackId, MANIFEST_FILE, data);
      if (!got) return;
      if (!got.ok) {
        this.setStatus(trackId, { sent, total, confirmed: false, error: got.error ?? "The host rejected the track." });
        return;
      }
      complete = Boolean(got.complete);
    }

    if (complete && manifest.state !== "recording") {
      await saveManifest(TRACKS_DIR, { ...manifest, confirmedAt: Date.now() });
      this.setStatus(trackId, { sent: total, total, confirmed: true });
    }
  }

  private async sendFile(link: PeerLink, trackId: string, name: string, data: Uint8Array, crc?: number) {
    const generation = this.generation;
    return this.request<GotReply>(`got:${trackId}/${name}`, async () => {
      for (const frame of fileFrames(trackId, name, data, crc)) {
        if (this.disposed || generation !== this.generation) return false;
        if (!(await link.sendBinary(frame))) return false;
      }
      return true;
    });
  }
}

function stripLocal(manifest: TrackManifest): TrackManifest {
  const { confirmedAt: _confirmed, ...rest } = manifest;
  return rest;
}
