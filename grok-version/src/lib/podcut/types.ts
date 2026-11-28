export type Word = {
  text: string;
  start: number;
  end: number;
  prob: number;
  speaker: string;
  track: number;
};

export type Interval = { start: number; end: number };

export type DropRecord = {
  start: number;
  end: number;
  kind: string;
  text: string;
};

export type Segment = {
  start: number;
  end: number;
  kind: string;
  text: string;
};

export type Utterance = {
  speaker: string;
  track: number;
  words: Word[];
  dropped: boolean;
  reason: string;
  takeIndex: number;
  takeTotal: number;
  takeNext: number;
};

export type TrackEnergy = {
  /** dB relativos al nivel de voz de esta pista. 0 = voz normal. */
  db: Float32Array;
  frameMs: number;
  refDbfs: number;
};

export const CUT_KINDS = new Set([
  "silencio",
  "muletilla",
  "toma_repetida",
  "digresion",
  "flojo",
]);

export function isCut(kind: string): boolean {
  return CUT_KINDS.has(kind);
}

export function uttStart(u: Utterance): number {
  return u.words[0]?.start ?? 0;
}

export function uttEnd(u: Utterance): number {
  return u.words[u.words.length - 1]?.end ?? uttStart(u);
}

export function uttText(u: Utterance): string {
  return u.words.map((w) => w.text).join(" ");
}

export const KIND_META: Record<
  string,
  { label: string; premiere: string; title: string; chip: string }
> = {
  keep: { label: "Se queda", premiere: "—", title: "", chip: "bg-keep" },
  silencio: { label: "Silencio", premiere: "Tan", title: "SILENCIO", chip: "bg-tan" },
  muletilla: { label: "Muletilla", premiere: "Mango", title: "MULETILLA", chip: "bg-mango" },
  toma_repetida: { label: "Toma previa", premiere: "Rose", title: "REPETIDA", chip: "bg-rose" },
  toma_sugerida: { label: "Toma a revisar", premiere: "Magenta", title: "TOMA?", chip: "bg-magenta" },
  toma_final: { label: "Toma final", premiere: "Cerulean", title: "TOMA FINAL", chip: "bg-cerulean" },
  sin_transcripcion: {
    label: "Sin transcripción",
    premiere: "Iris",
    title: "REVISAR",
    chip: "bg-iris",
  },
  highlight: { label: "Highlight", premiere: "Forest", title: "HIGHLIGHT", chip: "bg-forest" },
};
