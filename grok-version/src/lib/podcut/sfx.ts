export type SoundFx = {
  at: number;
  phrase: number;
  kind: string;
  keywords: string;
  prompt: string;
};

export const SFX_PER_MINUTE = 2;

export const SFX_SYSTEM = `Eres diseñador de sonido. Cada linea es "frase N | mm:ss | hablante | texto".
Devuelve SOLO JSON:
{"sfx":[{"frase":12,"tipo":"sting de revelacion","keywords":"mystery reveal sting, low hit","prompt":"A two second low mystery hit, no vocals"}]}
Maximo 2 efectos por minuto de reloj. Solo en cambios de escena, revelaciones, remates, sustos, puertas o ambiente que entra. Si nada se lo gana, {"sfx":[]}.
"frase" tiene que existir. "tipo" en el idioma de la transcripcion. "keywords" y "prompt" en ingles, sin voz ni letra.`;

function asIndex(value: unknown, n: number): number | null {
  if (typeof value === "boolean") return null;
  const i = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isInteger(i) || i < 0 || i >= n) return null;
  return i;
}

function readJson(raw: string): unknown {
  const match = raw.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      return JSON.parse(match[0]);
    } catch {
      /* truncated object: salvage below */
    }
  }
  const start = raw.indexOf("{");
  if (start < 0) return null;
  let slice = raw.slice(start).replace(/,\s*$/, "");
  const lastBrace = slice.lastIndexOf("}");
  if (lastBrace > 0) slice = slice.slice(0, lastBrace + 1);
  if (!slice.includes("]")) slice += "]}";
  else if (!slice.endsWith("}")) slice += "}";
  try {
    return JSON.parse(slice);
  } catch {
    return null;
  }
}

function clean(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function parseSfxJson(raw: string, starts: number[], duration: number): SoundFx[] {
  const data = readJson(raw);
  if (!data || typeof data !== "object") return [];
  const list = (data as { sfx?: unknown; efectos?: unknown }).sfx ??
    (data as { efectos?: unknown }).efectos;
  if (!Array.isArray(list)) return [];
  const seen = new Set<number>();
  const out: SoundFx[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { frase?: unknown; phrase?: unknown; tipo?: unknown; type?: unknown; keywords?: unknown; prompt?: unknown };
    const phrase = asIndex(rec.frase ?? rec.phrase, starts.length);
    if (phrase == null || seen.has(phrase)) continue;
    const at = starts[phrase]!;
    if (!Number.isFinite(at) || at < 0 || at > duration + 0.05) continue;
    const kind = clean(rec.tipo ?? rec.type, 80);
    const keywords = clean(rec.keywords, 180);
    const prompt = clean(rec.prompt, 400);
    if (!kind || (!keywords && !prompt)) continue;
    seen.add(phrase);
    out.push({ at, phrase, kind, keywords, prompt });
  }
  return out;
}

/** Clock minute, not a sliding window: minute 3 can hold two and minute 4 two more. */
export function capSfx(items: SoundFx[], perMinute = SFX_PER_MINUTE): SoundFx[] {
  const sorted = [...items].sort((a, b) => a.at - b.at || a.phrase - b.phrase);
  const seen = new Set<number>();
  const counts = new Map<number, number>();
  const kept: SoundFx[] = [];
  for (const item of sorted) {
    if (seen.has(item.phrase) || !Number.isFinite(item.at) || item.at < 0) continue;
    const bucket = Math.floor(item.at / 60);
    const n = counts.get(bucket) ?? 0;
    if (n >= perMinute) continue;
    counts.set(bucket, n + 1);
    seen.add(item.phrase);
    kept.push(item);
  }
  return kept;
}

export function sfxTable(items: SoundFx[]): string {
  const header = "segundo\treloj\ttipo\tkeywords\tprompt";
  const rows = items.map((s) => {
    const m = Math.floor(s.at / 60);
    const sec = Math.floor(s.at % 60);
    const clock = `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
    const cell = (v: string) => v.replace(/[\t\n\r]+/g, " ");
    return [s.at.toFixed(2), clock, cell(s.kind), cell(s.keywords), cell(s.prompt)].join("\t");
  });
  return [header, ...rows].join("\n") + "\n";
}
