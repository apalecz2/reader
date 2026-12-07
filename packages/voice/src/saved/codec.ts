/* Audio formats for saved speech: Opus through WebCodecs, or plain 16-bit PCM (tests, and
 * a fallback nobody picks: about 11 kB per word against 0.7 kB for Opus 24 kbps).
 *
 * Chrome's Opus round trip (encode at 24 kHz, decode) comes back at 48 kHz and a few ms
 * late (3.2 ms measured). The delay is measured once per bitrate with a click, and trimmed
 * on decode, so word timings stay exact. See docs/prerender-feasibility.md. */
import { SAMPLE_RATE } from '../kokoro/timing';

export type SavedFormat = 'opus16' | 'opus24' | 'opus32' | 'pcm';

/** The formats offered to people (Opus only), smallest first. */
export const SAVED_FORMATS: { id: Exclude<SavedFormat, 'pcm'>; label: string; bytesPerWord: number }[] = [
  { id: 'opus16', label: 'Smaller (Opus 16 kbps)', bytesPerWord: 478 },
  { id: 'opus24', label: 'Standard (Opus 24 kbps)', bytesPerWord: 705 },
  { id: 'opus32', label: 'Higher (Opus 32 kbps)', bytesPerWord: 938 },
];

const bitrateOf = (f: SavedFormat) => (f === 'opus16' ? 16000 : f === 'opus32' ? 32000 : 24000);

export function opusSupported(): boolean {
  return typeof AudioEncoder !== 'undefined' && typeof AudioDecoder !== 'undefined' && typeof AudioData !== 'undefined';
}

/** Encoded audio of one segment. */
export interface Encoded {
  /** Opus packets (one per 20 ms) or one block of int16 PCM. */
  packets: Uint8Array[];
  /** Samples of the source (24 kHz). */
  samples: number;
  /** Opus decoder description (OpusHead), stored once per render. */
  description?: Uint8Array;
}

/** Decoded audio: float samples at `rate`. */
export interface Decoded { pcm: Float32Array; rate: number }

/** A 16-bit PCM mono WAV (as encodeWav makes) → sample rate and float samples. */
export function readWav(buf: ArrayBuffer): Decoded {
  const v = new DataView(buf);
  const rate = v.getUint32(24, true);
  const n = (buf.byteLength - 44) >> 1;
  const pcm = new Float32Array(n);
  for (let i = 0; i < n; i++) pcm[i] = v.getInt16(44 + 2 * i, true) / 32768;
  return { pcm, rate };
}

function copyBytes(src: AllowSharedBufferSource): Uint8Array {
  if (src instanceof ArrayBuffer) return new Uint8Array(src.slice(0));
  const view = src as ArrayBufferView;
  return new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer);
}

export async function encode(pcm: Float32Array, format: SavedFormat): Promise<Encoded> {
  if (format === 'pcm') {
    const out = new Int16Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) out[i] = Math.round(Math.max(-1, Math.min(1, pcm[i])) * 32767);
    return { packets: [new Uint8Array(out.buffer)], samples: pcm.length };
  }
  const packets: Uint8Array[] = [];
  let description: Uint8Array | undefined;
  let failed: unknown = null;
  const enc = new AudioEncoder({
    output: (chunk, meta) => {
      const d = new Uint8Array(chunk.byteLength);
      chunk.copyTo(d);
      packets.push(d);
      const desc = meta?.decoderConfig?.description;
      if (desc && !description) description = copyBytes(desc);
    },
    error: (e) => { failed = e; },
  });
  try {
    enc.configure({ codec: 'opus', sampleRate: SAMPLE_RATE, numberOfChannels: 1, bitrate: bitrateOf(format) });
    const data = pcm.length ? new Float32Array(pcm) : new Float32Array(1);
    enc.encode(new AudioData({ format: 'f32', sampleRate: SAMPLE_RATE, numberOfChannels: 1, numberOfFrames: data.length, timestamp: 0, data }));
    await enc.flush();
  } finally {
    if (enc.state !== 'closed') enc.close();
  }
  if (failed) throw failed;
  return { packets, samples: pcm.length, description };
}

async function decodeRaw(packets: Uint8Array[], description: Uint8Array | undefined): Promise<Decoded> {
  const parts: Float32Array[] = [];
  let rate = 48000;
  let failed: unknown = null;
  const dec = new AudioDecoder({
    output: (a) => {
      const f = new Float32Array(a.numberOfFrames);
      a.copyTo(f, { planeIndex: 0, format: 'f32-planar' });
      rate = a.sampleRate;
      parts.push(f);
      a.close();
    },
    error: (e) => { failed = e; },
  });
  try {
    dec.configure({ codec: 'opus', sampleRate: SAMPLE_RATE, numberOfChannels: 1, description });
    let ts = 0;
    for (const p of packets) {
      dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: ts, duration: 20000, data: p }));
      ts += 20000;
    }
    await dec.flush();
  } finally {
    if (dec.state !== 'closed') dec.close();
  }
  if (failed) throw failed;
  const pcm = new Float32Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) { pcm.set(p, o); o += p.length; }
  return { pcm, rate };
}

const delays = new Map<SavedFormat, Promise<number>>();

/** The Opus round trip's delay in seconds, measured once per format with a click. */
export function codecDelay(format: SavedFormat): Promise<number> {
  if (format === 'pcm') return Promise.resolve(0);
  let d = delays.get(format);
  if (!d) {
    d = (async () => {
      const pcm = new Float32Array(SAMPLE_RATE);
      const at = SAMPLE_RATE / 2;
      for (let i = 0; i < 48; i++) pcm[at + i] = Math.sin(i / 3) * 0.9 * (1 - i / 48);
      let ref = 0;
      while (Math.abs(pcm[ref]) <= 0.3) ref++;
      const e = await encode(pcm, format);
      const out = await decodeRaw(e.packets, e.description);
      let k = 0;
      while (k < out.pcm.length && Math.abs(out.pcm[k]) <= 0.3) k++;
      if (k >= out.pcm.length) return 0;
      return Math.max(0, k / out.rate - ref / SAMPLE_RATE);
    })().catch(() => 0);
    delays.set(format, d);
  }
  return d;
}

/** Decode a stored segment to exactly its original length (codec delay trimmed). */
export async function decode(packets: Uint8Array[], samples: number, format: SavedFormat, description?: Uint8Array): Promise<Decoded> {
  if (format === 'pcm') {
    let raw = packets[0] ?? new Uint8Array(0);
    if (raw.byteOffset % 2) raw = raw.slice(); // Int16Array needs an even offset
    const i16 = new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength >> 1);
    const pcm = new Float32Array(i16.length);
    for (let i = 0; i < i16.length; i++) pcm[i] = i16[i] / 32768;
    return { pcm, rate: SAMPLE_RATE };
  }
  const [out, delay] = await Promise.all([decodeRaw(packets, description), codecDelay(format)]);
  const skip = Math.round(delay * out.rate);
  const want = Math.round((samples / SAMPLE_RATE) * out.rate);
  const pcm = new Float32Array(want);
  pcm.set(out.pcm.subarray(skip, skip + want));
  return { pcm, rate: out.rate };
}
