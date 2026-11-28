const PUNCT = /[^\p{L}\p{N}\s]/gu;

export function normalize(text: string): string {
  const stripped = text.normalize("NFD").replace(/\p{M}/gu, "");
  return stripped.toLowerCase().replace(PUNCT, "").trim();
}

export function tokensOf(words: { text: string }[]): string[] {
  const out: string[] = [];
  for (const w of words) {
    const t = normalize(w.text);
    if (t) out.push(t);
  }
  return out;
}

/** Ratcliff/Obershelp, el mismo criterio que difflib.SequenceMatcher.ratio. */
export function similarity(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  return (2 * gestalt(a, b, 0, a.length, 0, b.length)) / (a.length + b.length);
}

function gestalt(
  a: string[],
  b: string[],
  alo: number,
  ahi: number,
  blo: number,
  bhi: number,
): number {
  let best = 0;
  let bestI = alo;
  let bestJ = blo;
  for (let i = alo; i < ahi; i++) {
    for (let j = blo; j < bhi; j++) {
      if (a[i] !== b[j]) continue;
      let k = 1;
      while (i + k < ahi && j + k < bhi && a[i + k] === b[j + k]) k++;
      if (k > best) {
        best = k;
        bestI = i;
        bestJ = j;
      }
    }
  }
  if (best === 0) return 0;
  let n = best;
  if (bestI > alo && bestJ > blo) n += gestalt(a, b, alo, bestI, blo, bestJ);
  if (bestI + best < ahi && bestJ + best < bhi) {
    n += gestalt(a, b, bestI + best, ahi, bestJ + best, bhi);
  }
  return n;
}

export function percentile(values: ArrayLike<number>, p: number): number {
  const arr = Array.from(values);
  if (!arr.length) return -120;
  arr.sort((x, y) => x - y);
  const i = (arr.length - 1) * p;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  if (lo === hi) return arr[lo]!;
  return arr[lo]! * (hi - i) + arr[hi]! * (i - lo);
}
