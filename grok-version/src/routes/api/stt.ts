import { createFileRoute } from "@tanstack/react-router";

const MAX_BYTES = 4_200_000;

export const Route = createFileRoute("/api/stt")({
  server: {
    handlers: {
      GET: async () =>
        Response.json({ ok: false as const, error: "Este endpoint solo acepta POST." }, { status: 405 }),
      POST: async ({ request }) => {
        const apiKey = process.env.XAI_API_KEY;
        if (!apiKey) {
          return Response.json(
            { ok: false as const, error: "Grok no está disponible en este entorno." },
            { status: 503 },
          );
        }
        let form: FormData;
        try {
          form = await request.formData();
        } catch {
          return Response.json({ ok: false as const, error: "No pude leer el audio." }, { status: 400 });
        }
        const file = form.get("file");
        if (!(file instanceof Blob) || file.size === 0) {
          return Response.json({ ok: false as const, error: "Falta el audio." }, { status: 400 });
        }
        if (file.size > MAX_BYTES) {
          return Response.json(
            { ok: false as const, error: "Ese tramo pesa demasiado para enviarlo de una vez." },
            { status: 413 },
          );
        }
        const language = String(form.get("language") || "es").slice(0, 12);
        const keyterms = String(form.get("keyterms") || "")
          .split("\n")
          .map((s) => s.trim())
          .filter((s) => s && s.length <= 50 && !s.includes("  "))
          .slice(0, 100);

        const body = new FormData();
        body.set("model", "grok-voice-transcribe-2.0");
        body.set("filler_words", "true");
        body.set("format", "false");
        if (language && language !== "auto") body.set("language", language);
        for (const term of keyterms) body.append("keyterm", term);
        body.set("file", file, "chunk.wav");

        let res: Response;
        try {
          res = await fetch("https://api.x.ai/v1/stt", {
            method: "POST",
            headers: { Authorization: `Bearer ${apiKey}` },
            body,
            signal: AbortSignal.timeout(25_000),
          });
        } catch {
          return Response.json(
            { ok: false as const, error: "No pude llegar a Grok. Prueba de nuevo." },
            { status: 502 },
          );
        }
        if (!res.ok) {
          return Response.json(
            { ok: false as const, error: `Grok no pudo transcribir este tramo (${res.status}).` },
            { status: 502 },
          );
        }
        let json: { words?: { text?: string; word?: string; start?: number; end?: number }[] };
        try {
          json = (await res.json()) as typeof json;
        } catch {
          return Response.json(
            { ok: false as const, error: "Grok respondió algo que no pude leer. Prueba de nuevo." },
            { status: 502 },
          );
        }
        const words = (json.words ?? [])
          .map((w) => ({
            text: String(w.text ?? w.word ?? "").trim(),
            start: Number(w.start ?? 0),
            end: Number(w.end ?? w.start ?? 0),
          }))
          .filter((w) => w.text && Number.isFinite(w.start) && Number.isFinite(w.end));
        return Response.json({ ok: true as const, words });
      },
    },
  },
});
