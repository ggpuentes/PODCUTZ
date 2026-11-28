import type { Segment } from "./types.ts";
import { KIND_META } from "./types.ts";

const VALID = new Set([
  "Violet",
  "Iris",
  "Caribbean",
  "Lavender",
  "Cerulean",
  "Forest",
  "Rose",
  "Mango",
  "Purple",
  "Blue",
  "Teal",
  "Magenta",
  "Tan",
  "Green",
  "Brown",
  "Yellow",
]);

const LABELS: Record<string, string> = {
  silencio: "Tan",
  muletilla: "Mango",
  toma_repetida: "Rose",
  toma_final: "Cerulean",
  toma_sugerida: "Magenta",
  sin_transcripcion: "Iris",
  highlight: "Forest",
};

function esc(s: string): string {
  return s
    .replace(/&/g, "&" + "amp;")
    .replace(/</g, "&" + "lt;")
    .replace(/>/g, "&" + "gt;")
    .replace(/"/g, "&" + "quot;");
}

function clipName(seg: Segment, fallback: string): string {
  if (seg.kind === "keep") return fallback;
  const title = KIND_META[seg.kind]?.title || seg.kind.toUpperCase();
  const snippet = seg.text.trim().replace(/\s+/g, " ");
  if (!snippet) return `${title} (${(seg.end - seg.start).toFixed(1)}s)`;
  return `${title}: ${snippet.length > 48 ? `${snippet.slice(0, 45)}...` : snippet}`;
}

export type XmlTrack = {
  name: string;
  fileName: string;
  folder: string;
  sampleRate: number;
  channels: number;
  sourceTrack: number;
};

function fileUrl(folder: string, fileName: string): string {
  const base = folder.replace(/\/+$/, "");
  const full = base ? `${base}/${fileName}` : fileName;
  const encoded = full
    .split("/")
    .map((part, i) => (i === 0 && part === "" ? "" : encodeURIComponent(part)))
    .join("/");
  return `file://localhost${encoded.startsWith("/") ? "" : "/"}${encoded}`;
}

export function buildPremiereXml(opts: {
  name: string;
  tracks: XmlTrack[];
  segments: Segment[];
  mode: "review" | "cut";
  fps?: number;
  duration: number;
}): string {
  const fps = opts.fps ?? 30;
  const review = opts.mode === "review";
  const use = review ? opts.segments : opts.segments.filter((s) => !isCutKind(s.kind));
  const totalFrames = use.reduce((n, s) => n + Math.max(1, Math.round((s.end - s.start) * fps)), 0);
  const srcFrames = Math.round(opts.duration * fps);
  const sampleRate = opts.tracks[0]?.sampleRate || 48000;

  const tracksXml = opts.tracks
    .map((track, ti) => {
      let playhead = 0;
      let first = true;
      const fileId = `file-${ti + 1}`;
      const clips = use
        .map((seg, ci) => {
          const inF = Math.round(seg.start * fps);
          const outF = Math.round(seg.end * fps);
          const durF = Math.max(1, outF - inF);
          const startF = review ? inF : playhead;
          playhead += durF;
          const label = LABELS[seg.kind] ?? "";
          const labelXml =
            label && VALID.has(label) ? `<labels><label2>${label}</label2></labels>` : "";
          const comment =
            seg.kind === "keep"
              ? ""
              : `<comments><mastercomment1>${esc(KIND_META[seg.kind]?.title || seg.kind)}</mastercomment1><mastercomment2>${esc(seg.text)}</mastercomment2></comments>`;
          const fileXml = first
            ? `<file id="${fileId}"><name>${esc(track.fileName)}</name><pathurl>${esc(fileUrl(track.folder, track.fileName))}</pathurl><rate><timebase>${fps}</timebase><ntsc>FALSE</ntsc></rate><duration>${srcFrames}</duration><media><audio><samplecharacteristics><depth>16</depth><samplerate>${track.sampleRate}</samplerate></samplecharacteristics><channelcount>${track.channels}</channelcount></audio></media></file>`
            : `<file id="${fileId}"/>`;
          first = false;
          return `<clipitem id="clip-${ti + 1}-${ci}"><name>${esc(clipName(seg, track.fileName))}</name><duration>${srcFrames}</duration><rate><timebase>${fps}</timebase><ntsc>FALSE</ntsc></rate><start>${startF}</start><end>${startF + durF}</end><in>${inF}</in><out>${outF}</out><enabled>TRUE</enabled>${labelXml}${comment}${fileXml}<sourcetrack><mediatype>audio</mediatype><trackindex>${track.sourceTrack}</trackindex></sourcetrack></clipitem>`;
        })
        .join("");
      return `<track>${clips}<enabled>TRUE</enabled><locked>FALSE</locked></track>`;
    })
    .join("");

  const seqName = `${opts.name} [${review ? "revisar" : "cortado"}]`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE xmeml>
<xmeml version="4">
  <sequence id="podcut-seq">
    <name>${esc(seqName)}</name>
    <duration>${totalFrames}</duration>
    <rate><timebase>${fps}</timebase><ntsc>FALSE</ntsc></rate>
    <media>
      <video></video>
      <audio>
        <format><samplecharacteristics><depth>16</depth><samplerate>${sampleRate}</samplerate></samplecharacteristics></format>
        ${tracksXml}
      </audio>
    </media>
  </sequence>
</xmeml>
`;
}

function isCutKind(kind: string): boolean {
  return !["keep", "highlight", "toma_final", "toma_sugerida", "sin_transcripcion"].includes(kind);
}
