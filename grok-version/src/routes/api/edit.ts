import { createFileRoute } from "@tanstack/react-router";
import { EDITOR_SYSTEM } from "@/lib/podcut/llm";
import { SFX_SYSTEM } from "@/lib/podcut/sfx";

export const Route = createFileRoute("/api/edit")({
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
        let payload: { transcript?: string; context?: string; task?: string };
        try {
          payload = (await request.json()) as { transcript?: string; context?: string; task?: string };
        } catch {
          return Response.json({ ok: false as const, error: "Pedido inválido." }, { status: 400 });
        }
        const task = payload.task === "sfx" ? "sfx" : "edit";
        const empty = task === "sfx" ? "{\"sfx\":[]}" : "{\"tomas_repetidas\":[],\"highlights\":[]}";
        const transcript = String(payload.transcript || "").slice(0, 32_000);
        if (transcript.length < 20) {
          return Response.json({ ok: true as const, raw: empty });
        }
        const context = String(payload.context || "").trim().slice(0, 600);
        const base = task === "sfx" ? SFX_SYSTEM : EDITOR_SYSTEM;
        const system = context ? `${base}\n\nContexto de esta grabacion:\n${context}` : base;

        const call = async (signal: AbortSignal) => {
          const body = {
            model: "grok-4.5",
            temperature: 0.2,
            max_output_tokens: task === "sfx" ? 700 : 1600,
            reasoning: { effort: "low" },
            input: [
              { role: "system", content: system },
              { role: "user", content: transcript },
            ],
          };
          return fetch("https://api.x.ai/v1/responses", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify(body),
            signal,
          });
        };

        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 40_000);
        let res: Response;
        try {
          res = await call(ac.signal);
        } catch {
          return Response.json(
            { ok: false as const, error: "Grok tardó demasiado. La transcripción sigue; los extras no." },
            { status: 502 },
          );
        } finally {
          clearTimeout(timer);
        }
        if (!res.ok) {
          return Response.json(
            { ok: false as const, error: `Grok no pudo revisar las tomas (${res.status}).` },
            { status: 502 },
          );
        }
        let json: {
          output_text?: string;
          output?: { content?: { text?: string }[] }[];
        };
        try {
          json = (await res.json()) as typeof json;
        } catch {
          return Response.json(
            { ok: false as const, error: "Grok respondió algo que no pude leer." },
            { status: 502 },
          );
        }
        const raw =
          json.output_text ||
          json.output?.flatMap((item) => item.content ?? []).map((part) => part.text || "").join("") ||
          "";
        return Response.json({ ok: true as const, raw });
      },
    },
  },
});
