// Runs on the audio rendering thread: posts the per-channel peak of every
// ~20 ms block. Unlike requestAnimationFrame, this keeps running in background
// tabs, so remote meters on the host stay live.

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: unknown): void;

const MAX_CHANNELS = 2;

class MeterProcessor extends AudioWorkletProcessor {
  private peaks = new Float32Array(MAX_CHANNELS);
  private channels = 0;
  private frames = 0;
  private readonly blockFrames = Math.round(sampleRate / 50);

  process(inputs: Float32Array[][]): boolean {
    const input = inputs[0] ?? [];
    const channels = Math.min(MAX_CHANNELS, input.length);
    if (channels) this.channels = channels;
    for (let channel = 0; channel < channels; channel++) {
      const data = input[channel];
      let peak = this.peaks[channel];
      for (let i = 0; i < data.length; i++) {
        const value = Math.abs(data[i]);
        if (value > peak) peak = value;
      }
      this.peaks[channel] = peak;
    }
    this.frames += input[0]?.length ?? 128;
    if (this.frames >= this.blockFrames) {
      // An empty input means no source is connected (e.g. mic recovering).
      this.port.postMessage({ peaks: Array.from(this.peaks.subarray(0, channels)), channels: this.channels });
      this.peaks.fill(0);
      this.frames = 0;
    }
    return true;
  }
}

registerProcessor("micmesh-meter", MeterProcessor);
