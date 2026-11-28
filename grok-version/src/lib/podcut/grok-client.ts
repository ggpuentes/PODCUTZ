import { apiCandidates } from "@/lib/api-url";
import { encodeWav } from "./energy.ts";
import { chunkTranscript, mergeLlm, parseEditorJson, type LlmRaw } from "./llm.ts";
import { capSfx, parseSfxJson, SFX_PER_MINUTE, type SoundFx } from "./sfx.ts";
import type { TrackEnergy } from "./types.ts";

const RATE = 16_000;
const CHUNK_S = 12;
const OVERLAP = 2;

let resolvedBase: string | null = null;

async function apiBase(): Promise<string> {
  if (resolvedBase !== null) return resolvedBase;
  const loc = typeof window === "undefined" ? undefined : window.location;
  const candidates = apiCandidates(
    "/api/edit",
    loc ? { hostname: loc.hostname, pathname: loc.pathname } : undefined,
  );
  for (const url of candidates) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transcript: "." }),
      });
      const text = await res.text();
      if (text.trim().startsWith("{")) {
        resolvedBase = url.slice(0, -"/api/edit".length);
        return resolvedBase;
      }
    } catch {
      /* the next candidate may be the real mount */
    }
  }
  throw new Error(
    "El servidor respondió con una página, no con el resultado. Vuelve a publicar la app.",
  );
}

async function readApiJson<T>(res: Response): Promise<T> {
  const text = await res.text();
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith("<")) {
    throw new Error(
      res.status === 413
        ? "Ese tramo de audio pesa demasiado para enviarlo. Parte el episodio."
        : "El servidor respondió con una página, no con el resultado. Recarga e inténtalo otra vez.",
    );
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    throw new Error("No pude leer la respuesta. Inténtalo otra vez.");
  }
}

function regionHasSpeech(energy: TrackEnergy, floor: number, t0: number, t1: number): boolean {
  if (floor > 40) return false;
  const i0 = Math.max(0, Math.floor((t0 * 1000) / energy.frameMs));
  const i1 = Math.min(energy.db.length, Math.ceil((t1 * 1000) / energy.frameMs));
  let frames = 0;
  for (let i = i0; i < i1; i++) {
    const rel = energy.db[i]!;
    if (rel >= floor && rel + energy.refDbfs >= -55) frames++;
  }
  return (frames * energy.frameMs) / 1000 > 0.45;
}

export async function transcribePcm(opts: {
  pcm16k: Float32Array;
  energy: TrackEnergy;
  floor: number;
  language: string;
  keyterms: string[];
  onSlice: (index: number, total: number) => void;
}): Promise<{ text: string; start: number; end: number }[]> {
  const totalSec = opts.pcm16k.length / RATE;
  const starts: number[] = [];
  const step = CHUNK_S - OVERLAP;
  for (let t = 0; t < Math.max(totalSec - 0.05, 0.01); t += step) starts.push(t);
  if (!starts.length) starts.push(0);

  const words: { text: string; start: number; end: number }[] = [];
  for (let i = 0; i < starts.length; i++) {
    opts.onSlice(i, starts.length);
    const t0 = starts[i]!;
    const t1 = Math.min(totalSec, t0 + CHUNK_S);
    if (!regionHasSpeech(opts.energy, opts.floor, t0, t1)) continue;
    const i0 = Math.floor(t0 * RATE);
    const i1 = Math.min(opts.pcm16k.length, Math.ceil(t1 * RATE));
    const blob = encodeWav(opts.pcm16k.subarray(i0, i1), RATE);
    const fd = new FormData();
    fd.set("language", opts.language);
    fd.set("keyterms", opts.keyterms.join("\n"));
    fd.set("file", blob, "chunk.wav");
    const res = await fetch(`${await apiBase()}/api/stt`, { method: "POST", body: fd });
    const json = await readApiJson<{
      ok: boolean;
      error?: string;
      words?: { text: string; start: number; end: number }[];
    }>(res);
    if (!json.ok) throw new Error(json.error || "Grok no pudo transcribir.");
    const isLast = i === starts.length - 1;
    const span = t1 - t0;
    for (const w of json.words ?? []) {
      if (i > 0 && w.start < OVERLAP / 2) continue;
      if (!isLast && w.start > span - OVERLAP / 2) continue;
      words.push({ text: w.text, start: w.start + t0, end: Math.max(w.end + t0, w.start + t0) });
    }
  }
  opts.onSlice(starts.length, starts.length);
  return words;
}

export async function askEditor(transcript: string, context: string, uttCount: number): Promise<{
  raw: LlmRaw;
  truncated: boolean;
  warning?: string;
}> {
  const { parts, truncated } = chunkTranscript(transcript);
  const parsed: LlmRaw[] = [];
  for (const part of parts) {
    const res = await fetch(`${await apiBase()}/api/edit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transcript: part, context }),
    });
    const json = await readApiJson<{ ok: boolean; error?: string; raw?: string }>(res);
    if (!json.ok) return { raw: { groups: [], highlights: [] }, truncated, warning: json.error };
    parsed.push(parseEditorJson(json.raw || "", uttCount));
  }
  return { raw: mergeLlm(parsed), truncated };
}

export async function askSfx(
  transcript: string,
  context: string,
  starts: number[],
  duration: number,
): Promise<{ items: SoundFx[]; warning?: string }> {
  const { parts } = chunkTranscript(transcript);
  const found: SoundFx[] = [];
  const minutes = Math.max(1, Math.ceil(duration / 60));
  const budget = `Duracion: ${minutes} min. Maximo ${SFX_PER_MINUTE} efectos por minuto de reloj.`;
  for (const part of parts) {
    const res = await fetch(`${await apiBase()}/api/edit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transcript: `${budget}\n\n${part}`, context, task: "sfx" }),
    });
    const json = await readApiJson<{ ok: boolean; error?: string; raw?: string }>(res);
    if (!json.ok) return { items: capSfx(found), warning: json.error };
    found.push(...parseSfxJson(json.raw || "", starts, duration));
  }
  return { items: capSfx(found) };
}
