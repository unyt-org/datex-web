import { CoreLibTypeId } from "../../dif/core.ts";
import type { CustomReferenceMetadata } from "../../dif/dif-handler.ts";
import type { TypeBindingDefinition } from "../../dif/type-registry.ts";

const MediaStreamTrack = globalThis.MediaStreamTrack;
// FIXME
if (!MediaStreamTrack) {
    console.warn("MediaStreamTrack is not available in this environment. AudioStreamTrack type binding will not work.");
}

export type AudioStreamTrack = MediaStreamTrack & { readonly kind: 'audio' };

export const audioStreamTrackTypeBinding: TypeBindingDefinition<ReadableStream<unknown>> = {
    coreLibTypeId: CoreLibTypeId.Receiver,
    jsClass: MediaStreamTrack as unknown as new (...args: unknown[]) => AudioStreamTrack, // TODO: distinguish between audio and video tracks
    bind(target) {
        const metadata: CustomReferenceMetadata = {};

        handlePCM(target as AudioStreamTrack, (pcm, sampleRate) => {
            // console.log('Received PCM data:', pcm, 'Sample Rate:', sampleRate);
        });
        console.log("track", target)

        return {
            value: target,
            metadata,
        };
    },
    handleAppend(target, value) {
        // TODO
    },
};

const workletCode = `
class PCMCapture extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0][0];
    if (ch) this.port.postMessage(ch.slice(0));
    return true;
  }
}
registerProcessor('pcm-capture', PCMCapture);
`;

async function handlePCM(track: AudioStreamTrack, onPCM: (pcm: Int16Array, sampleRate: number) => void, sampleRate = 16000) {
    if (track.kind !== 'audio') throw new Error('Expected an audio track');

    const ctx = new AudioContext({ sampleRate });
    const url = URL.createObjectURL(new Blob([workletCode], { type: 'application/javascript' }));
    await ctx.audioWorklet.addModule(url);

    const source = ctx.createMediaStreamSource(new MediaStream([track]));
    const node = new AudioWorkletNode(ctx, 'pcm-capture');

    node.port.onmessage = (e) => {
        const f32 = e.data;
        const i16 = new Int16Array(f32.length);
        for (let i = 0; i < f32.length; i++) {
            const s = Math.max(-1, Math.min(1, f32[i]));
            i16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        onPCM(i16, ctx.sampleRate);
    };

    source.connect(node);
    return () => { ctx.close(); };
}