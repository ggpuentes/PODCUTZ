import { normalize, similarity, tokensOf } from "./text.ts";
import type { Interval, Utterance, Word } from "./types.ts";
import { uttEnd, uttStart } from "./types.ts";

export const DEFAULT_FILLERS = ["eh", "em", "ehm", "mmm", "este", "o sea", "o sea que", "nada"];
export const AGGRESSIVE_FILLERS = ["cachai", "po", "pues", "como que", "entonces"];

export function filterBleedWords(
  words: Word[],
  energies: { dbAt: (t0: number, t1: number) => number }[],
  minDominanceDb: number,
): { kept: Word[]; bleed: Word[] } {
  const kept: Word[] = [];
  const bleed: Word[] = [];
  for (const w of words) {
    const own = energies[w.track]?.dbAt(w.start, w.end) ?? -120;
    let bestOther = -120;
    for (let j = 0; j < energies.length; j++) {
      if (j === w.track) continue;
      bestOther = Math.max(bestOther, energies[j]!.dbAt(w.start, w.end));
    }
    if (energies.length > 1 && own - bestOther < minDominanceDb) bleed.push(w);
    else kept.push(w);
  }
  return { kept, bleed };
}

function blankUtt(speaker: string, track: number, words: Word[]): Utterance {
  return {
    speaker,
    track,
    words,
    dropped: false,
    reason: "",
    takeIndex: 0,
    takeTotal: 0,
    takeNext: -1,
  };
}

export function splitPhrases(words: Word[], gap = 0.35, silences: Interval[] = []): Utterance[] {
  const sils = [...silences].sort((a, b) => a.start - b.start);
  const silenceInGap = (aEnd: number, bStart: number) => {
    for (const s of sils) {
      if (s.start >= bStart) break;
      if (s.end > aEnd && s.start < bStart) return true;
    }
    return false;
  };
  const utts: Utterance[] = [];
  let cur: Word[] = [];
  const flush = () => {
    if (!cur.length) return;
    utts.push(blankUtt(cur[0]!.speaker, cur[0]!.track, cur));
    cur = [];
  };
  const sorted = [...words].sort((a, b) => a.start - b.start || a.track - b.track);
  for (const w of sorted) {
    if (
      cur.length &&
      (w.track !== cur[cur.length - 1]!.track ||
        w.start - cur[cur.length - 1]!.end > gap ||
        silenceInGap(cur[cur.length - 1]!.end, w.start))
    ) {
      flush();
    }
    cur.push(w);
    if (/[.?!]$/.test(w.text) && cur.length >= 3) flush();
  }
  flush();
  return utts;
}

export function markFillers(words: Word[], phrasesRaw: string[]): Set<Word> {
  const phrases = phrasesRaw
    .map((p) => normalize(p).split(/\s+/).filter(Boolean))
    .filter((p) => p.length);
  const vocab = new Set(phrases.map((p) => p.join(" ")));
  const maxLen = phrases.reduce((m, p) => Math.max(m, p.length), 1);
  const norms = words.map((w) => normalize(w.text));
  const drop = new Set<Word>();
  let i = 0;
  while (i < words.length) {
    let hit: number[] | null = null;
    for (let span = Math.min(maxLen, words.length - i); span > 0; span--) {
      const idxs = Array.from({ length: span }, (_, k) => i + k);
      if (idxs.some((k) => words[k]!.track !== words[i]!.track)) continue;
      if (idxs.slice(0, -1).some((k) => words[k + 1]!.start - words[k]!.end > 0.35)) continue;
      if (vocab.has(idxs.map((k) => norms[k]).join(" "))) {
        hit = idxs;
        break;
      }
    }
    if (!hit) {
      i++;
      continue;
    }
    const first = hit[0]!;
    const last = hit[hit.length - 1]!;
    const prevGap =
      first > 0 && words[first - 1]!.track === words[first]!.track
        ? words[first]!.start - words[first - 1]!.end
        : 99;
    const nextGap =
      last + 1 < words.length && words[last + 1]!.track === words[last]!.track
        ? words[last + 1]!.start - words[last]!.end
        : 99;
    const isolated = prevGap > 0.25 || nextGap > 0.25;
    const spanLen = hit.length;
    const repeated =
      first - spanLen >= 0 &&
      norms.slice(first - spanLen, first).join(" ") === hit.map((k) => norms[k]).join(" ");
    if (isolated || repeated) for (const k of hit) drop.add(words[k]!);
    i = last + 1;
  }
  return drop;
}

function isTruncatedPrefix(a: string[], b: string[]): boolean {
  if (a.length < 3 || b.length <= a.length) return false;
  return similarity(a, b.slice(0, a.length)) >= 0.85;
}

function isPartialRetake(a: string[], b: string[]): boolean {
  if (b.length < 3 || a.length <= b.length) return false;
  return similarity(a.slice(-b.length), b) >= 0.8;
}

function immediateRepeat(toks: string[], minK = 4): [number, number] | null {
  const n = toks.length;
  for (let k = Math.min(14, Math.floor(n / 2)); k >= minK; k--) {
    for (let i = 0; i <= n - 2 * k; i++) {
      let same = true;
      for (let t = 0; t < k; t++) {
        if (toks[i + t] !== toks[i + k + t]) {
          same = false;
          break;
        }
      }
      if (same) return [i, k];
    }
  }
  return null;
}

export function splitInternalRepeats(utts: Utterance[]): Utterance[] {
  const out: Utterance[] = [];
  for (const u of utts) {
    let pieces = [u];
    let changed = true;
    while (changed && pieces.length < 8) {
      changed = false;
      const expanded: Utterance[] = [];
      for (const p of pieces) {
        const wordOf: number[] = [];
        const toks: string[] = [];
        p.words.forEach((w, n) => {
          const t = normalize(w.text);
          if (t) {
            wordOf.push(n);
            toks.push(t);
          }
        });
        const hit = immediateRepeat(toks);
        if (!hit) {
          expanded.push(p);
          continue;
        }
        const [i, k] = hit;
        const cut = wordOf[i + k];
        if (cut == null || cut <= 0 || cut >= p.words.length) {
          expanded.push(p);
          continue;
        }
        expanded.push(blankUtt(p.speaker, p.track, p.words.slice(0, cut)));
        expanded.push(blankUtt(p.speaker, p.track, p.words.slice(cut)));
        changed = true;
      }
      pieces = expanded;
    }
    out.push(...pieces);
  }
  return out;
}

function takeClusters(links: Map<number, number>): number[][] {
  const root = (start: number) => {
    let i = start;
    const seen = new Set<number>();
    while (links.has(i) && !seen.has(i)) {
      seen.add(i);
      i = links.get(i)!;
    }
    return i;
  };
  const groups = new Map<number, Set<number>>();
  for (const i of links.keys()) {
    const r = root(i);
    const g = groups.get(r) ?? new Set<number>([r]);
    g.add(i);
    groups.set(r, g);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, set]) => [...set].sort((a, b) => a - b));
}

export function numberTakes(utts: Utterance[], links: Map<number, number>): number[][] {
  const clusters = takeClusters(links);
  for (const cluster of clusters) {
    cluster.forEach((idx, n) => {
      utts[idx]!.takeIndex = n + 1;
      utts[idx]!.takeTotal = cluster.length;
    });
  }
  return clusters;
}

export function markObviousRetakes(utts: Utterance[], maxGap = 4): Utterance[] {
  const links = new Map<number, number>();
  for (let i = 0; i < utts.length; i++) {
    const a = utts[i]!;
    if (a.dropped) continue;
    const toksA = tokensOf(a.words);
    if (toksA.length < 2) continue;
    for (let j = i + 1; j < utts.length; j++) {
      const b = utts[j]!;
      if (uttStart(b) - uttEnd(a) > maxGap) break;
      if (b.track !== a.track || b.dropped) continue;
      const toksB = tokensOf(b.words);
      const near =
        toksB.length >= 2 && similarity(toksA, toksB) >= 0.88;
      if (isTruncatedPrefix(toksA, toksB) || isPartialRetake(toksA, toksB) || near) {
        a.dropped = true;
        a.reason = `toma previa de #${j}`;
        a.takeNext = j;
        links.set(i, j);
        break;
      }
    }
  }
  numberTakes(utts, links);
  return utts;
}

function looksLikeSameTake(a: Utterance, b: Utterance, maxGap: number): boolean {
  if (uttStart(b) - uttEnd(a) > maxGap) return false;
  const ta = tokensOf(a.words);
  const tb = tokensOf(b.words);
  if (ta.length < 2 || tb.length < 2) return uttStart(b) - uttEnd(a) <= maxGap;
  return similarity(ta, tb) >= 0.2;
}

export function applyTakeLinks(
  utts: Utterance[],
  extra: Map<number, number>,
  drop: boolean,
): void {
  const links = new Map<number, number>();
  utts.forEach((u, i) => {
    if (u.takeNext >= 0) links.set(i, u.takeNext);
  });
  for (const [i, j] of extra) {
    if (i >= 0 && j < utts.length && i < j && !links.has(i)) {
      links.set(i, j);
      utts[i]!.takeNext = j;
    }
  }
  for (const u of utts) {
    u.takeIndex = 0;
    u.takeTotal = 0;
  }
  const clusters = numberTakes(utts, links);
  if (drop) {
    for (const cluster of clusters) {
      for (const idx of cluster.slice(0, -1)) {
        const u = utts[idx]!;
        if (!u.dropped) {
          u.dropped = true;
          u.reason = `toma repetida de #${cluster[cluster.length - 1]} (Grok)`;
        }
      }
    }
  }
}

export function linksFromGroups(
  groups: number[][],
  utts: Utterance[],
  maxGap: number,
): Map<number, number> {
  const links = new Map<number, number>();
  for (const raw of groups) {
    const idxs = [...new Set(raw.filter((i) => i >= 0 && i < utts.length))].sort((a, b) => a - b);
    if (idxs.length < 2) continue;
    const tracks = new Set(idxs.map((i) => utts[i]!.track));
    if (tracks.size !== 1) continue;
    for (let k = 0; k < idxs.length - 1; k++) {
      const a = idxs[k]!;
      const b = idxs[k + 1]!;
      if (looksLikeSameTake(utts[a]!, utts[b]!, maxGap)) links.set(a, b);
    }
  }
  return links;
}
