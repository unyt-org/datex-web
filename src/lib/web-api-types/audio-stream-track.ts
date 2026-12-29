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
            stop = await capturePCM(track, (pcm) => controller.enqueue(pcm), () => controller.close());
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

async function capturePCM(track: AudioStreamTrack, onPCM: (pcm: Int16Array) => void, onEnd: () => void) {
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

    const stop = () => {
        clearInterval(endCheck);
        node.port.onmessage = null;
        ctx.close();
    };
    const endCheck = setInterval(() => {
        if (track.readyState !== "ended") return;
        stop();
        onEnd();
    }, 100);
    return stop;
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
    this.prebuffer = sampleRate * 0.12;
    this.maxBuffer = sampleRate * 0.3;
    this.fadeStep = 1 / (sampleRate * 0.002);
    this.queue = [];
    this.offset = 0;
    this.buffered = 0;
    this.avgLevel = this.prebuffer;
    this.playing = false;
    this.gain = 0;
    this.last = 0;
    this.port.onmessage = (e) => {
      this.queue.push(e.data);
      this.buffered += e.data.length;
      if (this.buffered > this.maxBuffer) this.trim();
    };
  }
  trim() {
    while (this.queue.length > 1 && this.buffered - (this.queue[0].length - this.offset) >= this.prebuffer) {
      this.buffered -= this.queue.shift().length - this.offset;
      this.offset = 0;
    }
  }
  sampleAt(i) {
    let idx = Math.floor(this.offset) + i;
    for (const chunk of this.queue) {
      if (idx < chunk.length) return chunk[idx];
      idx -= chunk.length;
    }
    return this.last;
  }
  process(_inputs, outputs) {
    const out = outputs[0][0];
    if (!this.playing && this.buffered > this.prebuffer * 1.5) this.trim();
    this.avgLevel = this.playing
      ? this.avgLevel + (this.buffered - this.avgLevel) * Math.min(1, out.length / (sampleRate * 0.4))
      : this.prebuffer;
    const level = Math.max(-1, Math.min(1, (this.avgLevel - this.prebuffer) / this.prebuffer));
    const step = 1 + level * 0.02;
    for (let i = 0; i < out.length; i++) {
      if (!this.playing && this.buffered >= this.prebuffer) this.playing = true;
      if (this.playing && this.buffered >= 2) {
        const frac = this.offset - Math.floor(this.offset);
        const a = this.sampleAt(0);
        this.last = a + (this.sampleAt(1) - a) * frac;
        this.offset += step;
        this.buffered -= step;
        while (this.queue.length && this.offset >= this.queue[0].length) {
          this.offset -= this.queue.shift().length;
        }
        this.gain = Math.min(1, this.gain + this.fadeStep);
      } else {
        this.playing = false;
        this.gain = Math.max(0, this.gain - this.fadeStep);
      }
      out[i] = this.last * this.gain;
    }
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
