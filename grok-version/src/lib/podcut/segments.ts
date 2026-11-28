import type { DropRecord, Interval, Segment } from "./types.ts";
import { isCut } from "./types.ts";

const PRIORITY = [
  "highlight",
  "toma_final",
  "toma_sugerida",
  "sin_transcripcion",
  "toma_repetida",
  "digresion",
  "flojo",
  "muletilla",
  "silencio",
];

const OVERLAY = new Set(["highlight", "toma_final", "toma_sugerida", "sin_transcripcion"]);

function complement(intervals: Interval[], total: number): Interval[] {
  const out: Interval[] = [];
  let cursor = 0;
  for (const iv of intervals) {
    if (iv.start > cursor) out.push({ start: cursor, end: iv.start });
    cursor = Math.max(cursor, iv.end);
  }
  if (cursor < total) out.push({ start: cursor, end: total });
  return out.filter((iv) => iv.end - iv.start > 1e-6);
}

function bestReason(a: number, b: number, records: DropRecord[]): [string, string] {
  let best: { ov: number; rank: number; kind: string; text: string } | null = null;
  for (const r of records) {
    const ov = Math.min(b, r.end) - Math.max(a, r.start);
    if (ov <= 0) continue;
    const rank = PRIORITY.indexOf(r.kind);
    const cand = { ov, rank: rank < 0 ? PRIORITY.length : rank, kind: r.kind, text: r.text };
    if (!best || cand.ov > best.ov || (cand.ov === best.ov && cand.rank < best.rank)) best = cand;
  }
  if (!best) return ["silencio", ""];
  return [best.kind, best.text];
}

function splitAt(segments: Segment[], points: number[]): Segment[] {
  const pts = [...new Set(points)].sort((a, b) => a - b);
  const out: Segment[] = [];
  for (const s of segments) {
    let cur = s.start;
    for (const p of pts) {
      if (s.start < p && p < s.end) {
        out.push({ start: cur, end: p, kind: s.kind, text: s.text });
        cur = p;
      }
    }
    out.push({ start: cur, end: s.end, kind: s.kind, text: s.text });
  }
  return out.filter((s) => s.end - s.start > 1e-6);
}

function absorbSlivers(segs: Segment[], minPiece: number): Segment[] {
  const tiny = Math.min(minPiece, 0.15);
  const out = segs.map((s) => ({ ...s }));
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < out.length; i++) {
      const s = out[i]!;
      const silenceSliver = s.kind === "silencio" && s.end - s.start < minPiece;
      const other = s.kind !== "keep" && s.kind !== "silencio" && s.end - s.start < tiny;
      if (!silenceSliver && !other) continue;
      const prev = i > 0 ? out[i - 1] : null;
      const next = i + 1 < out.length ? out[i + 1] : null;
      let host: Segment | null = null;
      for (const cand of [prev, next]) {
        if (cand && cand.kind === s.kind && cand.text === s.text) host = cand;
      }
      if (!host) {
        for (const cand of [prev, next]) {
          if (cand && isCut(cand.kind)) host = cand;
        }
      }
      if (!host) continue;
      host.start = Math.min(host.start, s.start);
      host.end = Math.max(host.end, s.end);
      out.splice(i, 1);
      changed = true;
      break;
    }
  }
  return out;
}

function bridgeOverlays(segs: Segment[], maxBridge = 2): Segment[] {
  const out = segs.map((s) => ({ ...s }));
  let i = 0;
  while (i < out.length - 2) {
    const a = out[i]!;
    const mid = out[i + 1]!;
    const b = out[i + 2]!;
    if (
      OVERLAY.has(a.kind) &&
      a.kind === b.kind &&
      a.text === b.text &&
      mid.kind === "silencio" &&
      mid.end - mid.start <= maxBridge &&
      Math.abs(a.end - mid.start) < 1e-6 &&
      Math.abs(mid.end - b.start) < 1e-6
    ) {
      out[i] = { start: a.start, end: b.end, kind: a.kind, text: a.text };
      out.splice(i + 1, 2);
    } else i++;
  }
  return out;
}

export function mergeAdjacentRecords(records: DropRecord[], maxGap = 0.35): DropRecord[] {
  const out: DropRecord[] = [];
  for (const r of [...records].sort((a, b) => a.kind.localeCompare(b.kind) || a.start - b.start)) {
    const prev = out[out.length - 1];
    if (prev && prev.kind === r.kind && r.kind === "muletilla" && r.start - prev.end <= maxGap) {
      prev.end = Math.max(prev.end, r.end);
      prev.text = `${prev.text} ${r.text}`.trim();
    } else out.push({ ...r });
  }
  return out.sort((a, b) => a.start - b.start);
}

export function keepIntervals(
  cuts: Interval[],
  total: number,
): Interval[] {
  if (!cuts.length) return total > 1e-6 ? [{ start: 0, end: total }] : [];
  const sorted = [...cuts].sort((a, b) => a.start - b.start);
  const merged: Interval[] = [{ ...sorted[0]! }];
  for (const c of sorted.slice(1)) {
    const last = merged[merged.length - 1]!;
    if (c.start <= last.end) last.end = Math.max(last.end, c.end);
    else merged.push({ ...c });
  }
  const keep: Interval[] = [];
  let cursor = 0;
  for (const c of merged) {
    if (c.start > cursor) keep.push({ start: cursor, end: c.start });
    cursor = Math.max(cursor, c.end);
  }
  if (cursor < total) keep.push({ start: cursor, end: total });
  return keep.filter((iv) => iv.end - iv.start > 1e-6);
}

export function quantize(intervals: Interval[], fps: number): Interval[] {
  const out: Interval[] = [];
  for (const iv of intervals) {
    const s = Math.floor(iv.start * fps) / fps;
    const e = Math.ceil(iv.end * fps) / fps;
    const last = out[out.length - 1];
    if (last && s <= last.end) last.end = Math.max(last.end, e);
    else out.push({ start: s, end: e });
  }
  return out;
}

export function buildSegments(
  keep: Interval[],
  records: DropRecord[],
  total: number,
  overlays: DropRecord[],
  minPiece = 0.3,
): Segment[] {
  let segs: Segment[] = keep.map((iv) => ({ start: iv.start, end: iv.end, kind: "keep", text: "" }));
  const bounds = records.flatMap((r) => [r.start, r.end]);
  for (const iv of complement(keep, total)) {
    const pieces = splitAt([{ start: iv.start, end: iv.end, kind: "silencio", text: "" }], bounds);
    for (const piece of pieces) {
      const [kind, text] = bestReason(piece.start, piece.end, records);
      segs.push({ start: piece.start, end: piece.end, kind, text });
    }
  }
  segs.sort((a, b) => a.start - b.start);
  if (overlays.length) {
    segs = splitAt(segs, overlays.flatMap((o) => [o.start, o.end]));
    for (const s of segs) {
      if (s.kind !== "keep") continue;
      const mid = (s.start + s.end) / 2;
      for (const o of overlays) {
        if (o.start <= mid && mid <= o.end) {
          s.kind = o.kind;
          s.text = o.text;
          break;
        }
      }
    }
  }
  segs = bridgeOverlays(segs);
  const merged: Segment[] = [];
  for (const s of segs) {
    const prev = merged[merged.length - 1];
    const same =
      prev &&
      prev.kind === s.kind &&
      Math.abs(prev.end - s.start) < 1e-6 &&
      (s.kind === "silencio" || prev.text === s.text || !(prev.text && s.text));
    if (same && prev) {
      prev.end = s.end;
      prev.text = prev.text || s.text;
    } else merged.push({ ...s });
  }
  return absorbSlivers(merged, minPiece);
}
