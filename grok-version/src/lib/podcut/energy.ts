import { percentile } from "./text.ts";
import type { TrackEnergy } from "./types.ts";

const EPS = 1e-10;

export function mixChannel(buffer: AudioBuffer, channel: number | "mix"): Float32Array {
  const n = buffer.length;
  if (channel === "mix") {
    const out = new Float32Array(n);
    const chs = buffer.numberOfChannels;
    for (let c = 0; c < chs; c++) {
      const data = buffer.getChannelData(c);
      for (let i = 0; i < n; i++) out[i]! += data[i]! / chs;
    }
    return out;
  }
  return buffer.getChannelData(channel).slice();
}

export function resampleMono(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return input;
  const outLen = Math.max(1, Math.round((input.length * toRate) / fromRate));
  const out = new Float32Array(outLen);
  const ratio = fromRate / toRate;
  for (let i = 0; i < outLen; i++) {
    const x = i * ratio;
    const i0 = Math.floor(x);
    const i1 = Math.min(i0 + 1, input.length - 1);
    const f = x - i0;
    out[i] = input[i0]! * (1 - f) + input[i1]! * f;
  }
  return out;
}

function frameRms(x: Float32Array, sampleRate: number, frameMs: number): Float32Array {
  const hop = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const n = Math.floor(x.length / hop);
  if (n === 0) return new Float32Array([0]);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let acc = 0;
    const base = i * hop;
    for (let k = 0; k < hop; k++) {
      const s = x[base + k]!;
      acc += s * s;
    }
    out[i] = Math.sqrt(acc / hop);
  }
  return out;
}

function smoothMax(env: Float32Array, frameMs: number, smoothMs: number): Float32Array {
  const w = Math.max(1, Math.round(smoothMs / frameMs));
  if (w <= 1) return env;
  const out = new Float32Array(env.length);
  const pad = Math.floor(w / 2);
  for (let i = 0; i < env.length; i++) {
    let m = 0;
    for (let k = 0; k < w; k++) {
      const j = Math.min(env.length - 1, Math.max(0, i - pad + k));
      if (env[j]! > m) m = env[j]!;
    }
    out[i] = m;
  }
  return out;
}

export function analyzePcm(
  samples: Float32Array,
  sampleRate: number,
  frameMs = 20,
  smoothMs = 80,
): TrackEnergy {
  const env = smoothMax(frameRms(samples, sampleRate, frameMs), frameMs, smoothMs);
  const nz: number[] = [];
  for (let i = 0; i < env.length; i++) if (env[i]! > EPS) nz.push(env[i]!);
  const ref = nz.length ? percentile(nz, 0.9) : EPS;
  const db = new Float32Array(env.length);
  const denom = Math.max(ref, EPS);
  for (let i = 0; i < env.length; i++) {
    db[i] = 20 * Math.log10(Math.max(env[i]!, EPS) / denom);
  }
  return {
    db,
    frameMs,
    refDbfs: 20 * Math.log10(Math.max(ref, EPS)),
  };
}

/** Piso relativo (dB bajo la voz). Más alto = más silencio marcado. */
export function adaptiveFloorDb(energy: TrackEnergy): number {
  const noise = percentile(energy.db, 0.2);
  const floor = noise + 9;
  return Math.min(-14, Math.max(-46, floor));
}

export function alignEnergies(tracks: TrackEnergy[]): TrackEnergy[] {
  const n = Math.min(...tracks.map((t) => t.db.length));
  return tracks.map((t) => ({
    db: t.db.subarray(0, n),
    frameMs: t.frameMs,
    refDbfs: t.refDbfs,
  }));
}

export function dbAt(energy: TrackEnergy, t0: number, t1: number): number {
  const i0 = Math.max(0, Math.floor((t0 * 1000) / energy.frameMs));
  const i1 = Math.min(energy.db.length, Math.max(i0 + 1, Math.ceil((t1 * 1000) / energy.frameMs)));
  if (i0 >= energy.db.length) return -120;
  let acc = 0;
  for (let i = i0; i < i1; i++) acc += energy.db[i]!;
  return acc / (i1 - i0);
}

export function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const n = samples.length;
  const buffer = new ArrayBuffer(44 + n * 2);
  const view = new DataView(buffer);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + n * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, n * 2, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    o += 2;
  }
  return new Blob([buffer], { type: "audio/wav" });
}
