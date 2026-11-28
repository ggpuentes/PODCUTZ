import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  AudioLines,
  Download,
  Pause,
  Play,
  Scissors,
  Upload,
} from "lucide-react";
import { analyze, llmTranscript, transcriptText, type Analysis, type LlmIdeas } from "@/lib/podcut/analyze";
import { AGGRESSIVE_FILLERS, DEFAULT_FILLERS } from "@/lib/podcut/detect";
import { alignEnergies, analyzePcm, mixChannel, resampleMono } from "@/lib/podcut/energy";
import { askEditor, askSfx, transcribePcm } from "@/lib/podcut/grok-client";
import { deadTracks, floorsFor, speechMask, speechRatio } from "@/lib/podcut/silence";
import { KIND_META, isCut, uttStart, uttText, type TrackEnergy, type Word } from "@/lib/podcut/types";
import { sfxTable, type SoundFx } from "@/lib/podcut/sfx";
import { buildPremiereXml } from "@/lib/podcut/xml";

type Track = {
  id: string;
  name: string;
  fileName: string;
  url: string;
  channels: number;
  sampleRate: number;
  duration: number;
  channel: number | "mix";
  sourceTrack: number;
  energy: TrackEnergy;
  pcm16k: Float32Array | null;
  words: Word[] | null;
};

const MAX_TRACKS = 4;
const MAX_SECONDS = 60 * 60;
const PX = 12;

function clock(t: number) {
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function speakerFromFile(name: string) {
  return name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim().slice(0, 32) || "Voz";
}

function download(filename: string, content: string, type: string) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function keytermList(raw: string, names: string[]) {
  const bits = `${names.join(",")},${raw}`
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter((s) => s && s.length <= 50 && s.split(/\s+/).length <= 4);
  return [...new Set(bits)].slice(0, 100);
}

export function Editor() {
  const inputRef = useRef<HTMLInputElement>(null);
  const audioRef = useRef<HTMLAudioElement[]>([]);
  const [tracks, setTracks] = useState<Track[]>([]);
  const [language, setLanguage] = useState("es");
  const [keyterms, setKeyterms] = useState("");
  const [context, setContext] = useState("");
  const [fillersOn, setFillersOn] = useState(true);
  const [aggressive, setAggressive] = useState(false);
  const [useEditor, setUseEditor] = useState(true);
  const [sfxOn, setSfxOn] = useState(true);
  const [floorShift, setFloorShift] = useState(0);
  const [folder, setFolder] = useState("");
  const [episode, setEpisode] = useState("episodio");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [ideas, setIdeas] = useState<LlmIdeas | null>(null);
  const [sfx, setSfx] = useState<SoundFx[]>([]);
  const [playing, setPlaying] = useState(false);
  const [playhead, setPlayhead] = useState(0);
  const [activePhrase, setActivePhrase] = useState<number | null>(null);

  useEffect(() => {
    const saved = localStorage.getItem("podcut-folder");
    if (saved) setFolder(saved);
  }, []);

  const sources = tracks.map((t) => t.url).join("|");
  useEffect(() => {
    const urls = sources.split("|").filter(Boolean);
    audioRef.current = urls.map((url) => {
      const el = new Audio(url);
      el.preload = "auto";
      return el;
    });
    return () => {
      audioRef.current.forEach((a) => {
        a.pause();
        a.src = "";
      });
    };
  }, [sources]);

  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const tick = () => {
      const t = audioRef.current[0]?.currentTime ?? 0;
      setPlayhead(t);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing]);

  const aligned = useMemo(() => (tracks.length ? alignEnergies(tracks.map((t) => t.energy)) : []), [tracks]);
  const total = tracks.reduce((m, t) => Math.max(m, t.duration), 0);
  const live = useMemo(() => {
    if (!aligned.length) return { ratio: 0, floors: [] as number[], dead: [] as string[] };
    const floors = floorsFor(aligned, floorShift);
    return {
      ratio: speechRatio(speechMask(aligned, floors)),
      floors,
      dead: deadTracks(tracks.map((t, i) => ({ name: t.name, energy: aligned[i]! }))),
    };
  }, [aligned, floorShift, tracks]);

  const fillerPhrases = fillersOn
    ? [...DEFAULT_FILLERS, ...(aggressive ? AGGRESSIVE_FILLERS : [])]
    : [];

  function refresh(shift: number, phrases: string[]) {
    if (!tracks.some((t) => t.words)) return;
    const energies = alignEnergies(tracks.map((t) => t.energy));
    const words = tracks
      .flatMap((t) => t.words ?? [])
      .map((w) => ({ ...w, speaker: tracks[w.track]?.name || w.speaker }))
      .sort((a, b) => a.start - b.start || a.track - b.track);
    const dur = Math.min(...tracks.map((t) => t.duration));
    setAnalysis(
      analyze({
        energies,
        words,
        total: dur,
        floorShift: shift,
        fillerPhrases: phrases,
        llm: ideas,
      }),
    );
  }

  async function addFiles(files: FileList | File[]) {
    setError(null);
    const list = [...files].slice(0, MAX_TRACKS - tracks.length);
    if (!list.length) return;
    const loaded: Track[] = [];
    for (const file of list) {
      try {
        const ctx = new AudioContext();
        const buf = await ctx.decodeAudioData(await file.arrayBuffer());
        await ctx.close();
        if (buf.duration > MAX_SECONDS) {
          setError("Cada pista puede durar hasta una hora.");
          continue;
        }
        const mono = mixChannel(buf, "mix");
        const pcm16k = resampleMono(mono, buf.sampleRate, 16000);
        loaded.push({
          id: crypto.randomUUID(),
          name: speakerFromFile(file.name),
          fileName: file.name,
          url: URL.createObjectURL(file),
          channels: buf.numberOfChannels,
          sampleRate: buf.sampleRate,
          duration: buf.duration,
          channel: "mix",
          sourceTrack: 1,
          energy: analyzePcm(mono, buf.sampleRate),
          pcm16k,
          words: null,
        });
      } catch {
        setError(`No pude leer ${file.name}. Usa WAV, MP3, M4A o FLAC.`);
      }
    }
    setTracks((prev) => [...prev, ...loaded].slice(0, MAX_TRACKS));
    setAnalysis(null);
    setSfx([]);
  }

  async function splitTrack(track: Track) {
    if (track.channels < 2) return;
    setError(null);
    const res = await fetch(track.url);
    const ctx = new AudioContext();
    const buf = await ctx.decodeAudioData(await res.arrayBuffer());
    await ctx.close();
    const make = (channel: number, label: string): Track => {
      const samples = mixChannel(buf, channel);
      return {
        ...track,
        id: crypto.randomUUID(),
        name: label,
        channel,
        sourceTrack: channel + 1,
        energy: analyzePcm(samples, buf.sampleRate),
        pcm16k: resampleMono(samples, buf.sampleRate, 16000),
        words: null,
      };
    };
    setTracks((prev) =>
      prev.flatMap((t) =>
        t.id === track.id
          ? [make(0, `${track.name} L`), make(1, `${track.name} R`)]
          : t,
      ).slice(0, MAX_TRACKS),
    );
    setAnalysis(null);
    setSfx([]);
  }

  function removeTrack(id: string) {
    setTracks((prev) => {
      const t = prev.find((x) => x.id === id);
      if (t) URL.revokeObjectURL(t.url);
      return prev.filter((x) => x.id !== id);
    });
    setAnalysis(null);
    setSfx([]);
  }

  async function run() {
    if (!tracks.length || busy) return;
    if (tracks.reduce((n, t) => n + t.duration, 0) > MAX_SECONDS * 2) {
      setError("Son más de dos horas de audio en total. Parte el episodio.");
      return;
    }
    setError(null);
    setAnalysis(null);
    const energies = alignEnergies(tracks.map((t) => t.energy));
    const floors = floorsFor(energies, floorShift);
    const terms = keytermList(keyterms, tracks.map((t) => t.name));
    const next = tracks.map((t) => ({ ...t }));
    try {
      for (let i = 0; i < next.length; i++) {
        const track = next[i]!;
        if (!track.pcm16k) throw new Error(`Vuelve a cargar ${track.name} para transcribir de nuevo.`);
        setBusy(`${track.name}`);
        const raw = await transcribePcm({
          pcm16k: track.pcm16k,
          energy: energies[i]!,
          floor: floors[i]!,
          language,
          keyterms: terms,
          onSlice: (index, totalSlices) => setBusy(`${track.name} · tramo ${index + 1} de ${totalSlices}`),
        });
        track.words = raw.map((w) => ({
          ...w,
          prob: 1,
          speaker: track.name,
          track: i,
        }));
      }
      const words = next.flatMap((t) => t.words ?? []).sort((a, b) => a.start - b.start || a.track - b.track);
      const dur = Math.min(...next.map((t) => t.duration));
      let llm: { groups: number[][]; highlights: { from: number; to: number; title: string }[]; truncated: boolean } | null = null;
      const warnings: string[] = [];
      let nextSfx: SoundFx[] = [];
      if (useEditor || sfxOn) {
        const draft = analyze({
          energies,
          words,
          total: dur,
          floorShift,
          fillerPhrases,
          llm: null,
        });
        if (useEditor) {
          setBusy("Grok está buscando tomas y highlights");
          try {
            const asked = await askEditor(llmTranscript(draft.utterances), context, draft.utterances.length);
            if (asked.warning) warnings.push(asked.warning);
            llm = {
              groups: asked.raw.groups,
              highlights: asked.raw.highlights,
              truncated: asked.truncated,
            };
          } catch (err) {
            warnings.push(err instanceof Error ? err.message : "No pude revisar las tomas.");
          }
        }
        if (sfxOn) {
          setBusy("Grok está eligiendo sound FX");
          try {
            const asked = await askSfx(
              llmTranscript(draft.utterances),
              context,
              draft.utterances.map((u) => uttStart(u)),
              dur,
            );
            if (asked.warning) warnings.push(asked.warning);
            nextSfx = asked.items;
          } catch (err) {
            warnings.push(err instanceof Error ? err.message : "No pude armar los sound FX.");
          }
        }
      }
      const result = analyze({
        energies,
        words,
        total: dur,
        floorShift,
        fillerPhrases,
        llm,
      });
      result.warnings.push(...warnings);
      setIdeas(llm);
      setSfx(nextSfx);
      setTracks(next);
      setAnalysis(result);
      setBusy(null);
    } catch (err) {
      setBusy(null);
      setError(err instanceof Error ? err.message : "No se pudo analizar.");
    }
  }

  function onShift(value: number) {
    setFloorShift(value);
    refresh(value, fillerPhrases);
  }

  function togglePlay() {
    const els = audioRef.current;
    if (!els.length) return;
    if (playing) {
      els.forEach((a) => a.pause());
      setPlaying(false);
      return;
    }
    const t = playhead;
    els.forEach((a) => {
      a.currentTime = Math.min(t, a.duration || t);
      void a.play();
    });
    setPlaying(true);
    els[0]?.addEventListener("ended", () => setPlaying(false), { once: true });
  }

  function seek(t: number) {
    setPlayhead(t);
    audioRef.current.forEach((a) => {
      a.currentTime = Math.min(t, a.duration || t);
    });
  }

  const kept = analysis
    ? analysis.segments.filter((s) => !isCut(s.kind)).reduce((n, s) => n + (s.end - s.start), 0)
    : 0;
  const marked = analysis && analysis.total > 0 ? (1 - kept / analysis.total) * 100 : 0;
  const mismatch =
    tracks.length > 1 && Math.max(...tracks.map((t) => t.duration)) - Math.min(...tracks.map((t) => t.duration)) > 1;

  const xmlTracks = tracks.map((t) => ({
    name: t.name,
    fileName: t.fileName,
    folder,
    sampleRate: t.sampleRate,
    channels: t.channel === "mix" ? t.channels : t.channels,
    sourceTrack: t.sourceTrack,
  }));

  return (
    <div className="min-h-screen bg-bg text-fg">
      <header className="border-b border-line">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-4 px-4 py-4">
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-surface-2 text-accent">
              <AudioLines className="size-5" aria-hidden="true" />
            </span>
            <div>
              <p className="text-lg font-semibold leading-none">podcut</p>
              <p className="mt-1 text-sm text-muted">Marca lo que sobra. Tú cortas en Premiere.</p>
            </div>
          </div>
          {tracks.length > 0 && (
            <button
              type="button"
              onClick={togglePlay}
              className="flex h-11 items-center gap-2 rounded-lg bg-surface-2 px-4 text-sm font-medium"
            >
              {playing ? <Pause className="size-4" /> : <Play className="size-4" />}
              {clock(playhead)}
            </button>
          )}
        </div>
      </header>

      <main className="mx-auto flex max-w-5xl flex-col gap-6 px-4 py-6">
        {!tracks.length && (
          <section className="grid gap-6 md:grid-cols-[1.3fr_0.7fr]">
            <div>
              <h1 className="max-w-xl text-3xl font-semibold leading-tight md:text-4xl">
                Una pista por persona. Grok escribe lo que se dijo. El color dice qué mirar.
              </h1>
              <p className="mt-4 max-w-xl text-muted">
                No edita por ti. Transcribe con Grok, mide los silencios en el audio y pinta tomas,
                muletillas y pausas. El XML de revisión abre en Premiere con todo el material, nada
                borrado.
              </p>
            </div>
            <ul className="flex flex-col gap-2 text-sm">
              {Object.entries(KIND_META)
                .filter(([k]) => k !== "keep")
                .map(([k, meta]) => (
                  <li key={k} className="flex items-center gap-3">
                    <span className={`h-3 w-3 rounded-sm ${meta.chip}`} />
                    <span>{meta.label}</span>
                    <span className="ml-auto font-mono text-xs text-muted">{meta.premiere}</span>
                  </li>
                ))}
            </ul>
          </section>
        )}

        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            if (e.dataTransfer.files.length) void addFiles(e.dataTransfer.files);
          }}
          className="flex min-h-28 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-line bg-surface px-4 py-6 text-center"
        >
          <Upload className="size-5 text-accent" aria-hidden="true" />
          <span className="font-medium">Suelta una pista por hablante</span>
          <span className="text-sm text-muted">WAV, MP3, M4A o FLAC. Hasta 4 pistas, una hora cada una.</span>
        </button>
        <input
          ref={inputRef}
          type="file"
          accept="audio/*,.wav,.mp3,.m4a,.flac,.aiff,.aac,.ogg"
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files) void addFiles(e.target.files);
            e.target.value = "";
          }}
        />

        {tracks.length > 0 && (
          <section className="flex flex-col gap-3">
            {tracks.map((t, i) => (
              <div key={t.id} className="flex flex-col gap-3 rounded-lg bg-surface p-4 sm:flex-row sm:items-center">
                <div className="min-w-0 flex-1">
                  <label className="text-xs text-muted" htmlFor={`name-${t.id}`}>
                    Pista {i + 1}
                  </label>
                  <input
                    id={`name-${t.id}`}
                    value={t.name}
                    onChange={(e) =>
                      setTracks((prev) => prev.map((x) => (x.id === t.id ? { ...x, name: e.target.value } : x)))
                    }
                    onBlur={() => refresh(floorShift, fillerPhrases)}
                    className="mt-1 w-full bg-transparent text-lg font-medium outline-none"
                  />
                  <p className="font-mono text-xs text-muted">
                    {t.fileName} · {clock(t.duration)}
                    {t.channel !== "mix" ? ` · canal ${t.sourceTrack}` : ""}
                  </p>
                </div>
                <div className="flex gap-2">
                  {t.channels > 1 && t.channel === "mix" && (
                    <button
                      type="button"
                      className="h-11 rounded-lg bg-surface-2 px-3 text-sm"
                      onClick={() => void splitTrack(t)}
                    >
                      Separar L/R
                    </button>
                  )}
                  <button
                    type="button"
                    className="h-11 rounded-lg bg-surface-2 px-3 text-sm text-muted"
                    onClick={() => removeTrack(t.id)}
                  >
                    Quitar
                  </button>
                </div>
              </div>
            ))}
            {mismatch && (
              <p className="text-sm text-mango">
                Las pistas no duran lo mismo. El análisis llega hasta la más corta.
              </p>
            )}
            {live.dead.length > 0 && (
              <p className="text-sm text-rose">Sin señal útil en {live.dead.join(", ")}.</p>
            )}
          </section>
        )}

        {tracks.length > 0 && (
          <section className="grid gap-4 rounded-lg bg-surface p-4 md:grid-cols-2">
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Episodio</span>
              <input
                value={episode}
                onChange={(e) => setEpisode(e.target.value)}
                className="h-11 rounded-lg bg-surface-2 px-3 outline-none"
              />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              <span className="text-muted">Idioma</span>
              <select
                value={language}
                onChange={(e) => setLanguage(e.target.value)}
                className="h-11 rounded-lg bg-surface-2 px-3 outline-none"
              >
                <option value="es">Español</option>
                <option value="auto">Detectar</option>
                <option value="en">English</option>
              </select>
            </label>
            <label className="flex flex-col gap-1 text-sm md:col-span-2">
              <span className="text-muted">Palabras que Grok no debería oír mal</span>
              <input
                value={keyterms}
                onChange={(e) => setKeyterms(e.target.value)}
                placeholder="weá, Campamento Misterio, un nombre"
                className="h-11 rounded-lg bg-surface-2 px-3 outline-none"
              />
            </label>
            <label className="flex flex-col gap-1 text-sm md:col-span-2">
              <span className="text-muted">Contexto para las tomas, si hace falta</span>
              <input
                value={context}
                onChange={(e) => setContext(e.target.value)}
                placeholder="Vacío sesga menos. Úsalo solo si el tema se presta a confusión."
                className="h-11 rounded-lg bg-surface-2 px-3 outline-none"
              />
            </label>
            <label className="flex flex-col gap-2 text-sm md:col-span-2">
              <span className="flex items-center justify-between text-muted">
                <span>Piso de silencio</span>
                <span className="font-mono text-fg">habla {(live.ratio * 100).toFixed(0)}%</span>
              </span>
              <input
                type="range"
                min={-8}
                max={12}
                step={1}
                value={floorShift}
                onChange={(e) => onShift(Number(e.target.value))}
                aria-label="Piso de silencio"
              />
              <span className="text-muted">
                {live.floors
                  .map((f, i) => `${tracks[i]?.name ?? ""} ${f > 40 ? "muda" : `${f.toFixed(0)} dB`}`)
                  .join(" · ")}
                {live.ratio > 0.94 ? " · Casi no hay pausa: sube el piso." : ""}
              </span>
            </label>
            <label className="flex items-center gap-3 text-sm">
              <input type="checkbox" checked={fillersOn} onChange={(e) => {
                setFillersOn(e.target.checked);
                const phrases = e.target.checked
                  ? [...DEFAULT_FILLERS, ...(aggressive ? AGGRESSIVE_FILLERS : [])]
                  : [];
                refresh(floorShift, phrases);
              }} />
              Marcar eh, este, o sea si están sueltos
            </label>
            <label className="flex items-center gap-3 text-sm">
              <input type="checkbox" checked={aggressive} onChange={(e) => {
                setAggressive(e.target.checked);
                const phrases = fillersOn
                  ? [...DEFAULT_FILLERS, ...(e.target.checked ? AGGRESSIVE_FILLERS : [])]
                  : [];
                refresh(floorShift, phrases);
              }} />
              También cachai, po, como que
            </label>
            <label className="flex items-center gap-3 text-sm md:col-span-2">
              <input type="checkbox" checked={useEditor} onChange={(e) => setUseEditor(e.target.checked)} />
              Pedirle a Grok las reformulaciones y los highlights
            </label>
            <label className="flex items-center gap-3 text-sm md:col-span-2">
              <input type="checkbox" checked={sfxOn} onChange={(e) => setSfxOn(e.target.checked)} />
              Sugerir sound FX, máximo 2 por minuto
            </label>
            <label className="flex flex-col gap-1 text-sm md:col-span-2">
              <span className="text-muted">Carpeta de los audios en tu computador</span>
              <input
                value={folder}
                onChange={(e) => {
                  setFolder(e.target.value);
                  localStorage.setItem("podcut-folder", e.target.value);
                }}
                placeholder="/Users/tu/Desktop/ep12"
                className="h-11 rounded-lg bg-surface-2 px-3 font-mono text-sm outline-none"
              />
              <span className="text-muted">
                Premiere abre esa ruta. Si la dejas vacía, al importar te pide ubicar los archivos.
              </span>
            </label>
          </section>
        )}

        {error && (
          <p className="flex items-start gap-2 rounded-lg bg-surface px-4 py-3 text-sm text-rose">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            {error}
          </p>
        )}

        {tracks.length > 0 && (
          <button
            type="button"
            disabled={!!busy}
            onClick={() => void run()}
            className="flex h-12 items-center justify-center gap-2 rounded-lg bg-accent font-semibold text-accent-fg disabled:opacity-60"
          >
            <Scissors className="size-4" />
            {busy ? busy : analysis ? "Volver a transcribir" : "Transcribir y marcar"}
          </button>
        )}

        {analysis && (
          <section className="flex flex-col gap-4">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <p className="font-mono text-sm text-muted">
                  {clock(analysis.total)} → {clock(kept)} si aceptas todo
                </p>
                <p className="text-2xl font-semibold">{marked.toFixed(0)}% marcado</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className="flex h-11 items-center gap-2 rounded-lg bg-surface px-3 text-sm"
                  onClick={() =>
                    download(
                      `${episode}.revisar.xml`,
                      buildPremiereXml({
                        name: episode,
                        tracks: xmlTracks,
                        segments: analysis.segments,
                        mode: "review",
                        duration: analysis.total,
                      }),
                      "application/xml",
                    )
                  }
                >
                  <Download className="size-4" /> XML revisar
                </button>
                <button
                  type="button"
                  className="flex h-11 items-center gap-2 rounded-lg bg-surface px-3 text-sm"
                  onClick={() =>
                    download(
                      `${episode}.cortado.xml`,
                      buildPremiereXml({
                        name: episode,
                        tracks: xmlTracks,
                        segments: analysis.segments,
                        mode: "cut",
                        duration: analysis.total,
                      }),
                      "application/xml",
                    )
                  }
                >
                  <Download className="size-4" /> XML cortado
                </button>
                <button
                  type="button"
                  className="flex h-11 items-center gap-2 rounded-lg bg-surface px-3 text-sm"
                  onClick={() =>
                    download(
                      `${episode}.transcript.txt`,
                      transcriptText(episode, analysis.utterances, analysis.total),
                      "text/plain",
                    )
                  }
                >
                  <Download className="size-4" /> Transcript
                </button>
                {sfx.length > 0 && (
                  <button
                    type="button"
                    className="flex h-11 items-center gap-2 rounded-lg bg-surface px-3 text-sm"
                    onClick={() => download(`${episode}.sfx.tsv`, sfxTable(sfx), "text/tab-separated-values")}
                  >
                    <Download className="size-4" /> SFX
                  </button>
                )}
              </div>
            </div>

            {analysis.warnings.map((w) => (
              <p key={w} className="text-sm text-mango">
                {w}
              </p>
            ))}

            {sfx.length > 0 && (
              <div className="overflow-x-auto rounded-lg border border-line bg-surface">
                <div className="flex flex-wrap items-baseline justify-between gap-3 px-4 py-3">
                  <p className="font-semibold">Sound FX</p>
                  <p className="text-xs text-muted">
                    Máximo 2 por minuto. Keywords en inglés para stock. El prompt es para ElevenLabs.
                  </p>
                </div>
                <table className="w-full min-w-[44rem] border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-t border-line text-xs text-muted">
                      <th className="px-4 py-2 font-medium">Segundo</th>
                      <th className="px-4 py-2 font-medium">Tipo</th>
                      <th className="px-4 py-2 font-medium">Keywords</th>
                      <th className="px-4 py-2 font-medium">Prompt ElevenLabs</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sfx.map((cue) => (
                      <tr key={`${cue.phrase}-${cue.at}`} className="border-t border-line align-top">
                        <td className="px-4 py-3">
                          <button
                            type="button"
                            onClick={() => seek(cue.at)}
                            className="font-mono text-xs text-accent"
                          >
                            {clock(cue.at)}
                            <span className="mt-1 block text-muted">{cue.at.toFixed(1)} s</span>
                          </button>
                        </td>
                        <td className="px-4 py-3">{cue.kind}</td>
                        <td className="px-4 py-3 text-muted">{cue.keywords}</td>
                        <td className="px-4 py-3">{cue.prompt}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="flex flex-wrap gap-3 text-xs text-muted">
              {Object.entries(KIND_META)
                .filter(([k]) => analysis.segments.some((s) => s.kind === k))
                .map(([k, meta]) => (
                  <span key={k} className="flex items-center gap-2">
                    <span className={`h-2.5 w-2.5 rounded-sm ${meta.chip}`} />
                    {meta.label}
                  </span>
                ))}
            </div>

            <div className="overflow-x-auto rounded-lg border border-line bg-surface">
              <div
                className="relative h-28"
                style={{ width: Math.max(analysis.total * PX, 320) }}
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  seek(Math.max(0, (e.clientX - rect.left) / PX));
                }}
                role="slider"
                aria-valuemin={0}
                aria-valuemax={Math.round(analysis.total)}
                aria-valuenow={Math.round(playhead)}
                aria-label="Línea de tiempo"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === "ArrowRight") seek(Math.min(analysis.total, playhead + 1));
                  if (e.key === "ArrowLeft") seek(Math.max(0, playhead - 1));
                }}
              >
                {analysis.segments.map((s, i) => (
                  <div
                    key={`${s.kind}-${i}-${s.start}`}
                    title={s.text || KIND_META[s.kind]?.label}
                    className={`absolute top-3 bottom-3 ${KIND_META[s.kind]?.chip ?? "bg-keep"}`}
                    style={{ left: s.start * PX, width: Math.max((s.end - s.start) * PX, 1) }}
                  />
                ))}
                <div
                  className="absolute top-0 bottom-0 w-0.5 bg-accent"
                  style={{ left: playhead * PX }}
                />
              </div>
            </div>

            <ol className="max-h-96 overflow-y-auto rounded-lg bg-surface">
              {analysis.utterances.map((u, i) => {
                const mark = u.dropped ? "previa" : u.takeTotal > 1 && u.takeIndex === u.takeTotal ? "final" : "";
                return (
                  <li key={i}>
                    <button
                      type="button"
                      onClick={() => {
                        setActivePhrase(i);
                        seek(uttStart(u));
                      }}
                      className={`flex w-full gap-3 px-4 py-3 text-left text-sm ${
                        activePhrase === i ? "bg-surface-2" : ""
                      }`}
                    >
                      <span className="w-12 shrink-0 font-mono text-xs text-muted">{clock(uttStart(u))}</span>
                      <span className="w-20 shrink-0 text-muted">{u.speaker}</span>
                      <span className="min-w-0 flex-1">
                        {mark === "previa" && <span className="mr-2 text-rose">previa</span>}
                        {mark === "final" && <span className="mr-2 text-cerulean">final</span>}
                        {uttText(u)}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol>
            <p className="text-sm text-muted">
              {analysis.words} palabras
              {analysis.bleed ? ` · ${analysis.bleed} de sangrado descartadas` : ""}
              {analysis.fillers ? ` · ${analysis.fillers} muletillas` : ""}. Magenta no se corta: es
              una toma que Grok quiere que mires.
            </p>
          </section>
        )}
      </main>
    </div>
  );
}
