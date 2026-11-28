import { dbAt } from "./energy.ts";
import {
  applyTakeLinks,
  filterBleedWords,
  linksFromGroups,
  markFillers,
  markObviousRetakes,
  splitInternalRepeats,
  splitPhrases,
} from "./detect.ts";
import { buildSegments, keepIntervals, mergeAdjacentRecords, quantize } from "./segments.ts";
import { floorsFor, silencesFromMask, speechMask } from "./silence.ts";
import type { DropRecord, Segment, TrackEnergy, Utterance, Word } from "./types.ts";
import { uttEnd, uttStart, uttText } from "./types.ts";

export type LlmIdeas = {
  groups: number[][];
  highlights: { from: number; to: number; title: string }[];
  truncated: boolean;
};

export type Analysis = {
  total: number;
  words: number;
  bleed: number;
  fillers: number;
  utterances: Utterance[];
  segments: Segment[];
  warnings: string[];
  speechRatio: number;
  floors: number[];
};

function clamp(n: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, n));
}

export function analyze(opts: {
  energies: TrackEnergy[];
  words: Word[];
  total: number;
  floorShift: number;
  fillerPhrases: string[];
  llm: LlmIdeas | null;
  flagUnvoicedS?: number;
}): Analysis {
  const warnings: string[] = [];
  const floors = floorsFor(opts.energies, opts.floorShift);
  const mask = speechMask(opts.energies, floors);
  const speechRatio = mask.length ? mask.filter(Boolean).length / mask.length : 0;
  const frameMs = opts.energies[0]?.frameMs ?? 20;
  const sils = silencesFromMask(mask, frameMs, 1);

  const energies = opts.energies.map((e) => ({
    dbAt: (t0: number, t1: number) => dbAt(e, t0, t1),
  }));
  const { kept, bleed } = filterBleedWords(opts.words, energies, 2);
  const fillerSet = markFillers(kept, opts.fillerPhrases);

  let utts = splitPhrases(kept, 0.35, sils);
  utts = splitInternalRepeats(utts);
  utts = markObviousRetakes(utts, 4);

  const highlights: DropRecord[] = [];
  if (opts.llm) {
    if (opts.llm.truncated) {
      warnings.push(
        "Grok no alcanzó a leer el episodio entero. El final queda solo con la detección automática.",
      );
    }
    const links = linksFromGroups(opts.llm.groups, utts, 90);
    applyTakeLinks(utts, links, false);
    for (const h of opts.llm.highlights) {
      const i0 = clamp(Math.round(h.from), 0, utts.length - 1);
      const i1 = clamp(Math.round(h.to), 0, utts.length - 1);
      if (!utts.length) continue;
      const a = Math.min(i0, i1);
      const b = Math.max(i0, i1);
      const start = uttStart(utts[a]!);
      const end = uttEnd(utts[b]!);
      if (end - start > 90) continue;
      highlights.push({ start, end, kind: "highlight", text: h.title || "Highlight" });
    }
    highlights.sort((a, b) => a.end - a.start - (b.end - b.start));
    highlights.splice(5);
    highlights.sort((a, b) => a.start - b.start);
  }

  const nextSame = new Map<number, number>();
  const seen = new Map<number, number>();
  for (let p = utts.length - 1; p >= 0; p--) {
    nextSame.set(p, seen.get(utts[p]!.track) ?? opts.total);
    seen.set(utts[p]!.track, uttStart(utts[p]!));
  }
  const endOf = (p: number) => {
    const u = utts[p]!;
    const nxt = nextSame.get(p) ?? opts.total;
    return Math.min(uttEnd(u) + 0.4, Math.max(uttEnd(u), nxt - 0.02), opts.total);
  };
  const takeText = (u: Utterance) =>
    u.takeTotal > 1 ? `[toma ${u.takeIndex}/${u.takeTotal}] ${uttText(u)}` : uttText(u);

  const records = mergeAdjacentRecords([
    ...utts
      .map((u, p) =>
        u.dropped
          ? { start: uttStart(u), end: endOf(p), kind: "toma_repetida", text: takeText(u) }
          : null,
      )
      .filter((r): r is DropRecord => !!r),
    ...kept
      .filter((w) => fillerSet.has(w))
      .map((w) => ({ start: w.start, end: w.end, kind: "muletilla", text: w.text })),
  ]);

  const overlays: DropRecord[] = [...highlights];
  utts.forEach((u, p) => {
    if (u.takeTotal > 1 && u.takeIndex !== u.takeTotal && !u.dropped) {
      overlays.push({
        start: uttStart(u),
        end: endOf(p),
        kind: "toma_sugerida",
        text: takeText(u),
      });
    }
    if (u.takeTotal > 1 && u.takeIndex === u.takeTotal && !u.dropped) {
      overlays.push({ start: uttStart(u), end: endOf(p), kind: "toma_final", text: takeText(u) });
    }
  });

  const flagS = opts.flagUnvoicedS ?? 3;
  if (flagS > 0 && utts.length) {
    const covered = utts.map((u) => [uttStart(u), uttEnd(u)] as const).sort((a, b) => a[0] - b[0]);
    const gaps: [number, number][] = [];
    let cursor = 0;
    for (const [a, b] of covered) {
      if (a > cursor) gaps.push([cursor, a]);
      cursor = Math.max(cursor, b);
    }
    if (opts.total > cursor) gaps.push([cursor, opts.total]);
    for (const [g0, g1] of gaps) {
      let voiced: [number, number][] = [[g0, g1]];
      for (const s of sils) {
        const next: [number, number][] = [];
        for (const [lo, hi] of voiced) {
          const a: [number, number] = [lo, Math.min(hi, s.start)];
          const b: [number, number] = [Math.max(lo, s.end), hi];
          if (a[1] - a[0] > 1e-6) next.push(a);
          if (b[1] - b[0] > 1e-6) next.push(b);
        }
        voiced = next;
      }
      for (const [v0, v1] of voiced) {
        if (v1 - v0 >= flagS) {
          overlays.push({
            start: v0,
            end: v1,
            kind: "sin_transcripcion",
            text: "revisar: audio sin transcripción",
          });
        }
      }
    }
  }

  const padIn = 0.08;
  const padOut = 0.12;
  const keepPause = 0.25;
  const cuts = [
    ...sils
      .map((s) => ({
        start: Math.max(0, s.start + keepPause / 2),
        end: Math.min(opts.total, s.end - keepPause / 2),
      }))
      .filter((s) => s.end - s.start > 1e-3),
    ...utts
      .filter((u) => u.dropped)
      .map((u) => ({
        start: Math.max(0, uttStart(u) - padIn),
        end: Math.min(opts.total, uttEnd(u) + padOut),
      })),
    ...kept
      .filter((w) => fillerSet.has(w))
      .map((w) => ({
        start: Math.max(0, w.start - padIn),
        end: Math.min(opts.total, w.end + padOut),
      })),
  ];

  const fps = 30;
  const keep = quantize(keepIntervals(cuts, opts.total), fps);
  const segments = buildSegments(keep, records, opts.total, overlays, 0.3);
  return {
    total: opts.total,
    words: opts.words.length,
    bleed: bleed.length,
    fillers: fillerSet.size,
    utterances: utts,
    segments,
    warnings,
    speechRatio,
    floors,
  };
}

export function transcriptText(name: string, utts: Utterance[], total: number): string {
  const lines = [
    `# podcut — ${name}`,
    `# ${utts.length} frases, ${(total / 60).toFixed(1)} min`,
    "# <  toma previa que se cortaría",
    "# *  última toma del grupo, se conserva",
    "",
  ];
  utts.forEach((u, i) => {
    const mark = u.dropped ? "<" : u.takeTotal > 1 && u.takeIndex === u.takeTotal ? "*" : " ";
    const m = Math.floor(uttStart(u) / 60);
    const s = uttStart(u) % 60;
    const clock = `${String(m).padStart(2, "0")}:${s.toFixed(1).padStart(4, "0")}`;
    lines.push(`[${String(i).padStart(4, " ")}] ${mark} ${clock}  ${u.speaker}  ${uttText(u)}`);
  });
  return lines.join("\n") + "\n";
}

export function llmTranscript(utts: Utterance[]): string {
  const lines: string[] = [];
  utts.forEach((u, i) => {
    if (u.dropped) return;
    const m = Math.floor(uttStart(u) / 60);
    const s = Math.floor(uttStart(u) % 60);
    lines.push(
      `frase ${i} | ${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")} | ${u.speaker} | ${uttText(u)}`,
    );
  });
  return lines.join("\n");
}
