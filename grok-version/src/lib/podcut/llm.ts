import type { Utterance } from "./types.ts";

export const EDITOR_SYSTEM = `Eres editor de audio. Recibes la transcripcion de una grabacion. Cada linea es una frase con este formato:

    frase 12 | 05:04 | Sam | aqui va el texto de la frase

El "12" es el NUMERO DE FRASE. El "05:04" es el minuto:segundo, solo para tu contexto. En tu respuesta usa SIEMPRE el numero de frase, nunca el tiempo.

Tu trabajo es senalar material, no reescribirlo. Devuelve SOLO un objeto JSON, sin texto alrededor:

{
  "tomas_repetidas": [{"tomas": [12, 14, 17], "why": "..."}],
  "highlights": [{"from": 60, "to": 66, "title": "...", "why": "..."}]
}

Reglas:
- Todos los numeros que devuelvas TIENEN que ser numeros de frase que aparecen en la transcripcion. No inventes numeros.
- Un grupo de "tomas" tiene al menos DOS frases DISTINTAS, en orden creciente y sin repetir.
- Toma repetida: el MISMO hablante intenta decir lo mismo varias veces seguidas y los intentos estan CERCA (a lo mas un par de frases de distancia). En "tomas" van TODOS los intentos en orden cronologico. El ULTIMO es el bueno.
- Incluye reformulaciones, no solo repeticiones literales.
- Si la misma idea vuelve mucho despues, eso es contenido, NO una toma.
- Conviene marcar de mas en tomas cercanas: no se borra nada, solo se pinta.
- Highlight: UN momento suelto de 30 a 90 segundos. Como maximo 5, y que entre todos no pasen de un quinto de la grabacion. Si no hay ninguno claro, devuelve [].
- Los modismos y muletillas son habla normal, no tomas.
- Una repeticion retorica deliberada NO es una toma.
- Maximo 60 entradas en "tomas_repetidas" y 5 en "highlights".
- Escribe "why" y "title" en el mismo idioma de la transcripcion.`;

export type LlmRaw = {
  groups: number[][];
  highlights: { from: number; to: number; title: string }[];
};

function asIndex(value: unknown, n: number): number | null {
  if (typeof value === "boolean") return null;
  const i = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isInteger(i) || i < 0 || i >= n) return null;
  return i;
}

export function parseEditorJson(raw: string, uttCount: number): LlmRaw {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) return { groups: [], highlights: [] };
  let data: unknown;
  try {
    data = JSON.parse(match[0]);
  } catch {
    return { groups: [], highlights: [] };
  }
  if (!data || typeof data !== "object") return { groups: [], highlights: [] };
  const obj = data as Record<string, unknown>;
  const groups: number[][] = [];
  const takes = obj.tomas_repetidas;
  if (Array.isArray(takes)) {
    for (const item of takes) {
      if (!item || typeof item !== "object") continue;
      const rawIdx = (item as { tomas?: unknown; takes?: unknown }).tomas ??
        (item as { takes?: unknown }).takes;
      if (!Array.isArray(rawIdx)) continue;
      const idxs = [
        ...new Set(rawIdx.map((v) => asIndex(v, uttCount)).filter((v): v is number => v != null)),
      ].sort((a, b) => a - b);
      if (idxs.length >= 2) groups.push(idxs);
    }
  }
  const highlights: LlmRaw["highlights"] = [];
  const hs = obj.highlights;
  if (Array.isArray(hs)) {
    for (const item of hs) {
      if (!item || typeof item !== "object") continue;
      const rec = item as { from?: unknown; to?: unknown; title?: unknown; why?: unknown };
      const from = asIndex(rec.from, uttCount);
      if (from == null) continue;
      const to = asIndex(rec.to, uttCount) ?? from;
      const title = String(rec.title || rec.why || "Highlight");
      highlights.push({ from: Math.min(from, to), to: Math.max(from, to), title });
    }
  }
  return { groups: groups.slice(0, 60), highlights: highlights.slice(0, 5) };
}

export function chunkTranscript(text: string, maxChars = 28_000): { parts: string[]; truncated: boolean } {
  const lines = text.split("\n").filter(Boolean);
  const parts: string[] = [];
  let buf: string[] = [];
  let used = 0;
  const flush = () => {
    if (buf.length) parts.push(buf.join("\n"));
    buf = [];
    used = 0;
  };
  for (const line of lines) {
    if (used + line.length + 1 > maxChars && buf.length) flush();
    buf.push(line);
    used += line.length + 1;
  }
  flush();
  const capped = parts.slice(0, 2);
  return { parts: capped, truncated: capped.length < parts.length };
}

export function mergeLlm(parts: LlmRaw[]): LlmRaw {
  const seen = new Set<string>();
  const groups: number[][] = [];
  for (const p of parts) {
    for (const g of p.groups) {
      const key = g.join(",");
      if (seen.has(key)) continue;
      seen.add(key);
      groups.push(g);
    }
  }
  const highlights = parts.flatMap((p) => p.highlights).slice(0, 8);
  return { groups, highlights };
}

export function uttCountSafe(utts: Utterance[]): number {
  return utts.length;
}
