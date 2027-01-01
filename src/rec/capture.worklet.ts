// Runs on the audio rendering thread. Copies microphone input into batches and
// posts them over a MessagePort straight to the recorder worker, so the main
// thread (UI, network) can never block capture.

declare const currentFrame: number;
declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: unknown): void;

const BATCH_FRAMES = 4096;
const MAX_CHANNELS = 2;

class CaptureProcessor extends AudioWorkletProcessor {
  private out: MessagePort | undefined;
  private channels = 0;
  private formatSent = false;
  private buffers: Float32Array[] = [];
  private filled = 0;
  private batchFrame = 0;
  private expectedFrame = -1;
  private gaps = 0;
  private stopped = false;
  private silence: Float32Array[] = [];

  // `channels` fixes the track's layout up front; otherwise the first block decides.
  constructor(options?: { processorOptions?: { channels?: unknown } }) {
    super();
    const wanted = options?.processorOptions?.channels;
    if (wanted === 1 || wanted === 2) this.channels = wanted;
    this.port.onmessage = (event: MessageEvent<{ type: string; port?: MessagePort }>) => {
      if (event.data.type === "port") {
        this.out = event.data.port;
      } else if (event.data.type === "stop") {
        this.flush();
        this.out?.postMessage({ type: "end", gaps: this.gaps });
        this.stopped = true;
      }
    };
  }

  process(inputs: Float32Array[][]): boolean {
    if (this.stopped) return false;
    let input = inputs[0];
    if (!this.out) return true;
    if (!input || input.length === 0) {
      // No source connected (mic recovering): record silence so the take's timeline stays continuous.
      if (!this.formatSent) return true;
      if (!this.silence.length) this.silence = [new Float32Array(128)];
      input = this.silence;
    }

    if (!this.formatSent) {
      this.formatSent = true;
      this.channels ||= Math.min(MAX_CHANNELS, input.length);
      this.allocate();
      this.out.postMessage({ type: "format", channels: this.channels, sampleRate, startFrame: currentFrame });
    }

    // A jump in the render clock means quanta were skipped (e.g. the context
    // was interrupted). Counted so long-take spikes can report dropouts.
    if (this.expectedFrame >= 0 && currentFrame !== this.expectedFrame) this.gaps += 1;
    const frames = input[0].length;
    this.expectedFrame = currentFrame + frames;

    if (this.filled + frames > BATCH_FRAMES) this.flush();
    if (this.filled === 0) this.batchFrame = currentFrame;
    // An idle bus delivers one silent channel; reuse it for every channel.
    for (let channel = 0; channel < this.channels; channel++) {
      this.buffers[channel].set(input[Math.min(channel, input.length - 1)], this.filled);
    }
    this.filled += frames;
    return true;
  }

  private allocate() {
    this.buffers = Array.from({ length: this.channels }, () => new Float32Array(BATCH_FRAMES));
    this.filled = 0;
  }

  private flush() {
    if (!this.out || this.filled === 0) return;
    const planes = this.buffers.map((buffer) => buffer.subarray(0, this.filled));
    this.out.postMessage(
      { type: "data", planes, frame: this.batchFrame, gaps: this.gaps },
      this.buffers.map((buffer) => buffer.buffer),
    );
    this.allocate();
  }
}

registerProcessor("micmesh-capture", CaptureProcessor);
