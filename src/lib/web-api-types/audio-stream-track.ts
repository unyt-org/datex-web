import type { CustomReferenceMetadata } from "../../dif/dif-handler.ts";
import type { TypeBindingDefinition } from "../../dif/type-registry.ts";
import { JsLibTypeAddress } from "../../dif/js-lib.ts";

const MediaStreamTrackClass = globalThis.MediaStreamTrack;

export type AudioStreamTrack = MediaStreamTrack & { readonly kind: "audio" };

const SAMPLE_RATE = 16000;

const pcmSinks = new WeakMap<object, (pcm: Int16Array) => void>();

export function isAudioStreamTrack(value: unknown): value is AudioStreamTrack {
    return !!MediaStreamTrackClass && value instanceof MediaStreamTrackClass && value.kind === "audio";
}

export const audioStreamTrackTypeBinding: TypeBindingDefinition<AudioStreamTrack> = {
    pointerAddress: JsLibTypeAddress.audio_stream_track,
    jsClass: MediaStreamTrackClass as unknown as new (...args: unknown[]) => AudioStreamTrack,
    bind(target) {
        const metadata: CustomReferenceMetadata = {};
        return { value: target, metadata };
    },
    handleAppend(target, value) {
        const original = this.difHandler.getOriginalValueFromProxy(target) ?? target;
        const sink = pcmSinks.get(original as object);
        if (!sink) return;
        sink(value instanceof Int16Array ? value : Int16Array.from(value as ArrayLike<number>));
    },
};

/**
 * Sending side: converts an audio track to a ReadableStream
 */
export function audioStreamTrackToPCMStream(track: AudioStreamTrack): ReadableStream<Int16Array> {
    let stop: (() => void) | undefined;
    return new ReadableStream<Int16Array>({
        async start(controller) {
            stop = await capturePCM(track, (pcm) => controller.enqueue(pcm));
        },
        cancel() {
            stop?.();
        },
    });
}

/**
 * Receiving side: creates a new audio track that plays PCM chunks
 */
export function createPCMPlaybackTrack(): AudioStreamTrack {
    const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
    const destination = ctx.createMediaStreamDestination();
    const track = destination.stream.getAudioTracks()[0] as AudioStreamTrack;

    const pending: Float32Array[] = [];
    let node: AudioWorkletNode | null = null;
    const post = (f32: Float32Array) => node!.port.postMessage(f32, [f32.buffer]);

    ctx.audioWorklet.addModule(workletUrl()).then(() => {
        node = new AudioWorkletNode(ctx, "pcm-playback");
        node.onprocessorerror = (e) => console.error("pcm-playback failed", e);
        node.connect(destination);
        pending.splice(0).forEach(post);
    });

    pcmSinks.set(track, (pcm) => {
        const f32 = new Float32Array(pcm.length);
        for (let i = 0; i < pcm.length; i++) f32[i] = pcm[i] / 0x8000;
        if (node) post(f32);
        else pending.push(f32);
    });
    track.addEventListener("ended", () => ctx.close());

    return track;
}

async function capturePCM(track: AudioStreamTrack, onPCM: (pcm: Int16Array) => void) {
    const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
    await ctx.audioWorklet.addModule(workletUrl());

    const source = ctx.createMediaStreamSource(new MediaStream([track]));
    const node = new AudioWorkletNode(ctx, "pcm-capture");
    node.onprocessorerror = (e) => console.error("pcm-capture failed", e);

    node.port.onmessage = (e) => {
        const f32 = e.data as Float32Array;
        const i16 = new Int16Array(f32.length);
        for (let i = 0; i < f32.length; i++) {
            const s = Math.max(-1, Math.min(1, f32[i]));
            i16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        onPCM(i16);
    };

    source.connect(node);
    return () => ctx.close();
}

const workletCode = `
class PCMCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(1600);
    this.len = 0;
  }
  process(inputs) {
    const ch = inputs[0][0];
    if (ch) {
      let i = 0;
      while (i < ch.length) {
        const n = Math.min(ch.length - i, this.buf.length - this.len);
        this.buf.set(ch.subarray(i, i + n), this.len);
        this.len += n;
        i += n;
        if (this.len === this.buf.length) {
          this.port.postMessage(this.buf, [this.buf.buffer]);
          this.buf = new Float32Array(1600);
          this.len = 0;
        }
      }
    }
    return true;
  }
}

class PCMPlayback extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.offset = 0;
    this.port.onmessage = (e) => {
      this.queue.push(e.data);
      let buffered = this.queue.reduce((n, c) => n + c.length, 0) - this.offset;
      while (buffered > sampleRate * 0.08 && this.queue.length > 1) {
        buffered -= this.queue.shift().length - this.offset;
        this.offset = 0;
      }
    };
  }
  process(_inputs, outputs) {
    const out = outputs[0][0];
    let i = 0;
    while (i < out.length && this.queue.length) {
      const chunk = this.queue[0];
      const n = Math.min(out.length - i, chunk.length - this.offset);
      out.set(chunk.subarray(this.offset, this.offset + n), i);
      i += n;
      this.offset += n;
      if (this.offset >= chunk.length) { this.queue.shift(); this.offset = 0; }
    }
    out.fill(0, i);
    return true;
  }
}
registerProcessor('pcm-capture', PCMCapture);
registerProcessor('pcm-playback', PCMPlayback);
`;

let cachedWorkletUrl: string | null = null;
function workletUrl() {
    return cachedWorkletUrl ??= URL.createObjectURL(new Blob([workletCode], { type: "application/javascript" }));
}
