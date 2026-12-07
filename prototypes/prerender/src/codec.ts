/* Audio formats for pre-rendered segments: Opus through WebCodecs, or plain 16-bit PCM.
 *
 * Chrome's Opus round trip (encode at 24 kHz, decode) comes back at 48 kHz and a few ms
 * late (3.2 ms measured on Chrome 1xx). The delay is measured once per bitrate at start-up
 * with a click, and trimmed on decode, so word timings stay exact. */
import { SAMPLE_RATE } from '@reader/voice';

export type Format = 'opus16' | 'opus24' | 'opus32' | 'pcm';

export const FORMATS: { id: Format; label: string }[] = [
  { id: 'opus24', label: 'Opus 24 kbps (recommended)' },
  { id: 'opus16', label: 'Opus 16 kbps (smallest)' },
  { id: 'opus32', label: 'Opus 32 kbps' },
  { id: 'pcm', label: 'WAV / PCM (no compression, for comparison)' },
];

const bitrateOf = (f: Format) => (f === 'opus16' ? 16000 : f === 'opus32' ? 32000 : 24000);

export function opusSupported(): boolean {
  return typeof AudioEncoder !== 'undefined' && typeof AudioDecoder !== 'undefined';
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

/** 16-bit PCM WAV made by encodeWav → float samples. */
export function wavToFloat(buf: ArrayBuffer): Float32Array {
  const v = new DataView(buf);
  const n = (buf.byteLength - 44) >> 1;
  const f = new Float32Array(n);
  for (let i = 0; i < n; i++) f[i] = v.getInt16(44 + 2 * i, true) / 32768;
  return f;
}

export async function encode(pcm: Float32Array, format: Format): Promise<Encoded> {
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
      if (desc && !description) description = new Uint8Array(desc instanceof ArrayBuffer ? desc : (desc as ArrayBufferView).buffer.slice(0));
    },
    error: (e) => { failed = e; },
  });
  enc.configure({ codec: 'opus', sampleRate: SAMPLE_RATE, numberOfChannels: 1, bitrate: bitrateOf(format) });
  enc.encode(new AudioData({ format: 'f32', sampleRate: SAMPLE_RATE, numberOfChannels: 1, numberOfFrames: Math.max(1, pcm.length), timestamp: 0, data: pcm.length ? new Float32Array(pcm) : new Float32Array(1) }));
  await enc.flush();
  enc.close();
  if (failed) throw failed;
  return { packets, samples: pcm.length, description };
}

/** Decoded audio: float samples at `rate`. */
export interface Decoded { pcm: Float32Array; rate: number }

const delays = new Map<Format, Promise<number>>();

/** The Opus round trip's delay in seconds, measured once per format with a click. */
export function codecDelay(format: Format): Promise<number> {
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
      const out = await decodeRaw(e.packets, e.description, format);
      let k = 0;
      while (k < out.pcm.length && Math.abs(out.pcm[k]) <= 0.3) k++;
      if (k >= out.pcm.length) return 0;
      return Math.max(0, k / out.rate - ref / SAMPLE_RATE);
    })().catch(() => 0);
    delays.set(format, d);
  }
  return d;
}

async function decodeRaw(packets: Uint8Array[], description: Uint8Array | undefined, format: Format): Promise<Decoded> {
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
  dec.configure({ codec: 'opus', sampleRate: SAMPLE_RATE, numberOfChannels: 1, description });
  let ts = 0;
  for (const p of packets) {
    dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: ts, duration: 20000, data: p }));
    ts += 20000;
  }
  await dec.flush();
  dec.close();
  if (failed) throw failed;
  const total = parts.reduce((a, p) => a + p.length, 0);
  const pcm = new Float32Array(total);
  let o = 0;
  for (const p of parts) { pcm.set(p, o); o += p.length; }
  void format;
  return { pcm, rate };
}

/** Decode a stored segment to exactly its original length (delay trimmed). */
export async function decode(packets: Uint8Array[], samples: number, format: Format, description?: Uint8Array): Promise<Decoded> {
  if (format === 'pcm') {
    const raw = packets[0];
    const i16 = new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength >> 1);
    const pcm = new Float32Array(i16.length);
    for (let i = 0; i < i16.length; i++) pcm[i] = i16[i] / 32768;
    return { pcm, rate: SAMPLE_RATE };
  }
  const [out, delay] = await Promise.all([decodeRaw(packets, description, format), codecDelay(format)]);
  const skip = Math.round(delay * out.rate);
  const want = Math.round((samples / SAMPLE_RATE) * out.rate);
  const pcm = new Float32Array(want);
  pcm.set(out.pcm.subarray(skip, skip + want));
  return { pcm, rate: out.rate };
}
