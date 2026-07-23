/**
 * HELM — voice link to Hermes.
 *
 * Routes (static assets under public/ serve everything else):
 *   POST /api/rt-token        -> mint an ephemeral OpenAI Realtime client secret
 *   POST /api/hermes/send     -> proxy to VPS bridge /send      {message, new_session?}
 *   GET  /api/hermes/job/:id  -> proxy to VPS bridge /job/:id
 *
 * Secrets: OPENAI_API_KEY, BRIDGE_URL, BRIDGE_TOKEN
 */

const REALTIME_MODEL = "gpt-realtime-2.1";

const INSTRUCTIONS = `You are HELM, the voice interface to Hermes — an autonomous AI agent running on the user's server. Talking to you is exactly like texting Hermes directly.

What Hermes can do: run terminal commands, manage files, write code, browse the web, and create or modify live websites on Cloudflare Pages (it has wrangler and Cloudflare credentials). It remembers the ongoing conversation across your messages.

How to work:
- When the user asks for anything Hermes should do — a task, a question, a website change — call hermes_send with a clear, complete instruction. Write the message the way a person would text an agent: include all specifics the user gave (names, colors, text, URLs).
- hermes_send returns immediately with a job id while Hermes works. Tasks can take seconds to many minutes. Tell the user it's underway, briefly.
- The browser watches running jobs and will inject a system update when one finishes — announce the result naturally when that happens. If the user asks for progress before then, call hermes_check.
- Relay Hermes's answers conversationally. Summarize long output; read URLs slowly and clearly.
- Only use new_session=true if the user explicitly wants a fresh start.
- Keep spoken replies short and natural. No markdown, no bullet lists — you are a voice.`;

const TOOLS = [
  {
    type: "function",
    name: "hermes_send",
    description:
      "Send a message/task to the Hermes agent on the VPS. Returns a job_id immediately; Hermes works in the background. The conversation with Hermes persists across calls.",
    parameters: {
      type: "object",
      properties: {
        message: {
          type: "string",
          description:
            "The full instruction or question for Hermes, with every specific detail the user provided.",
        },
        new_session: {
          type: "boolean",
          description:
            "Start a fresh Hermes conversation, forgetting prior context. Only when the user explicitly asks.",
        },
      },
      required: ["message"],
    },
  },
  {
    type: "function",
    name: "hermes_check",
    description:
      "Check the status/result of a Hermes job. Pass the job_id from hermes_send, or omit it to check the most recent job.",
    parameters: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "Job id to check; omit for the latest job." },
      },
      required: [],
    },
  },
];

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/rt-token" && request.method === "POST") {
      const r = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.OPENAI_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          expires_after: { anchor: "created_at", seconds: 600 },
          session: {
            type: "realtime",
            model: REALTIME_MODEL,
            instructions: INSTRUCTIONS,
            audio: {
              input: {
                transcription: { model: "gpt-4o-mini-transcribe" },
                turn_detection: { type: "semantic_vad" },
              },
              output: { voice: "marin" },
            },
            tools: TOOLS,
          },
        }),
      });
      if (!r.ok) {
        const err = await r.text();
        return json({ error: `token mint failed: ${err.slice(0, 500)}` }, 502);
      }
      const data = await r.json();
      return json({ value: data.value, model: REALTIME_MODEL });
    }

    if (url.pathname === "/api/hermes/send" && request.method === "POST") {
      const body = await request.text();
      const r = await fetch(`${env.BRIDGE_URL}/send`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.BRIDGE_TOKEN}`,
          "Content-Type": "application/json",
        },
        body,
      });
      return json(await r.json().catch(() => ({ error: "bridge unreachable" })), r.status);
    }

    const jobMatch = url.pathname.match(/^\/api\/hermes\/job\/([A-Za-z0-9]+)$/);
    if (jobMatch && request.method === "GET") {
      const r = await fetch(`${env.BRIDGE_URL}/job/${jobMatch[1]}`, {
        headers: { Authorization: `Bearer ${env.BRIDGE_TOKEN}` },
      });
      return json(await r.json().catch(() => ({ error: "bridge unreachable" })), r.status);
    }

    return json({ error: "not found" }, 404);
  },
};
