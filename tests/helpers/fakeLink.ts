import type { ChannelMessage } from "../../src/net/channel";
import type { PeerLink } from "../../src/net/peer";
import type { Receiver } from "../../src/transfer/receiver";
import type { Uploader } from "../../src/transfer/uploader";

// Connects an Uploader (guest) to a Receiver (host) in one page, like the
// two data channels of a PeerLink. Tests can cut the link or tamper with frames.
export class FakeLink {
  up = true;
  framesSent = 0;
  // Return a modified frame, or undefined to drop it.
  tamper?: (frame: Uint8Array, index: number) => Uint8Array | undefined;
  uploader?: Uploader;

  constructor(
    private receiver: Receiver,
    private peerId: string,
  ) {}

  get canSendBinary() {
    return this.up;
  }

  send(message: ChannelMessage): boolean {
    if (!this.up) return false;
    queueMicrotask(() => this.receiver.handle(message, (reply) => this.reply(reply)));
    return true;
  }

  async sendBinary(data: ArrayBuffer | Uint8Array): Promise<boolean> {
    if (!this.up) return false;
    let frame: Uint8Array | undefined = data instanceof Uint8Array ? data : new Uint8Array(data);
    frame = this.tamper ? this.tamper(frame, this.framesSent) : frame;
    this.framesSent += 1;
    if (!frame) return true;
    const copy = frame.slice().buffer;
    queueMicrotask(() => this.receiver.binary(this.peerId, copy, (reply) => this.reply(reply)));
    return true;
  }

  asPeerLink(): PeerLink {
    return this as unknown as PeerLink;
  }

  private reply(message: ChannelMessage) {
    if (this.up) this.uploader?.handle(message);
  }
}
