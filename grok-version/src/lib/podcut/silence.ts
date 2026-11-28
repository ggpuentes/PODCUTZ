import { adaptiveFloorDb } from "./energy.ts";
import type { Interval, TrackEnergy } from "./types.ts";

const ABS_FLOOR = -55;

export function floorsFor(tracks: TrackEnergy[], shiftDb: number): number[] {
  return tracks.map((t) => {
    if (t.refDbfs < -60) return 99;
    return adaptiveFloorDb(t) + shiftDb;
  });
}

export function speechMask(tracks: TrackEnergy[], floors: number[]): boolean[] {
  if (!tracks.length) return [];
  const n = Math.min(...tracks.map((t) => t.db.length));
  const talk = new Array<boolean>(n).fill(false);
  for (let i = 0; i < n; i++) {
    for (let p = 0; p < tracks.length; p++) {
      const rel = tracks[p]!.db[i]!;
      const abs = rel + tracks[p]!.refDbfs;
      if (rel >= floors[p]! && abs >= ABS_FLOOR) {
        talk[i] = true;
        break;
      }
    }
  }
  return talk;
}

export function speechRatio(mask: boolean[]): number {
  if (!mask.length) return 0;
  let n = 0;
  for (const v of mask) if (v) n++;
  return n / mask.length;
}

export function silencesFromMask(mask: boolean[], frameMs: number, minPause: number): Interval[] {
  const sec = frameMs / 1000;
  const out: Interval[] = [];
  let i = 0;
  while (i < mask.length) {
    if (mask[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < mask.length && !mask[j]) j++;
    if ((j - i) * sec >= minPause) out.push({ start: i * sec, end: j * sec });
    i = j;
  }
  return out;
}

export function deadTracks(tracks: { name: string; energy: TrackEnergy }[]): string[] {
  return tracks.filter((t) => t.energy.refDbfs < -60).map((t) => t.name);
}
