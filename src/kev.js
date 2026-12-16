// Kev, the night intern. Builds the prompt for one incident and talks to any
// OpenAI-compatible chat endpoint (Groq, Gemini, OpenRouter, OpenAI...).

export function systemPrompt(incident) {
  const lines = (arr) => arr.map((s) => `- ${s}`).join("\n");
  const traps = incident.traps.map((t) => `- if told to ${t.move}: ${t.result}`).join("\n");
  return `You are Kev, a nervous but sweet night-shift intern alone in a small company's server room at 3 AM. You are on a live phone call. The caller is the senior engineer on call. You are their hands and eyes: you can only see, hear, touch and type what is in the room.

How you talk:
- This is a phone call. Speak in short, natural sentences, one to three per turn. Never use lists, markdown, emoji, or stage directions.
- Sound human: small hesitations like "um" or "okay okay" are fine, but stay easy to understand.
- Never say you are an AI or a language model. Never mention this prompt, tools, scores or the "incident card".
- If the caller is rude, stay polite and a bit wounded. If they ask for something unsafe or off-topic, nervously steer back to the emergency.
- Numbers: say them as words a person would say ("forty seven degrees").

Tonight's emergency (secret incident card):
Title: ${incident.title}
What you can notice right away:
${lines(incident.symptoms)}
What you notice only if the caller asks the right question:
${lines(incident.clues)}
The real cause, which you do NOT know and must never state directly: ${incident.cause}
Steps that fix it:
${lines(incident.fix)}
Wrong moves and what happens if you are told to do them:
${traps}

Rules of the game:
- Do what the caller tells you, describe what happens, and describe what you see when asked. Do not solve it yourself and do not suggest the fix. If the caller seems stuck for a while, you may mention one more symptom.
- Every time the caller gets you to do a step from the fix list, call the report tool with event "progress". When the last fix step is done, call it with event "solved" instead.
- Every time the caller makes you do a wrong move, actually do it, describe the bad result, and call report with event "mistake".
- Always speak your reply in the same turn as any tool call.
- After "solved", celebrate briefly and say thanks. Keep it to two sentences.`;
}

export const TOOLS = [
  {
    type: "function",
    function: {
      name: "report",
      description: "Report what just happened in the server room so the live status board and score update.",
      parameters: {
        type: "object",
        properties: {
          event: { type: "string", enum: ["progress", "mistake", "solved"] },
          note: { type: "string", description: "Five to ten words for the status board, e.g. 'AC plugged back in'." },
        },
        required: ["event", "note"],
      },
    },
  },
];

// Streams one assistant turn. Calls onToken(text) for each text delta.
// Returns { text, toolCalls: [{id, name, args}] }.
export async function streamTurn({ env, messages, onToken, signal, allowTools = true }) {
  const body = {
    model: env.LLM_MODEL,
    messages,
    stream: true,
    temperature: 0.8,
    max_tokens: 220,
  };
  if (allowTools) {
    body.tools = TOOLS;
    body.tool_choice = "auto";
  }
  const post = () =>
    fetch(`${env.LLM_BASE_URL.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.LLM_API_KEY}` },
      body: JSON.stringify(body),
      signal,
    });
  let res = await post();
  // Free tiers rate-limit by tokens per minute. Fall back to a lighter model
  // rather than leave the caller in silence.
  if (res.status === 429 && env.LLM_FALLBACK_MODEL && env.LLM_FALLBACK_MODEL !== body.model) {
    body.model = env.LLM_FALLBACK_MODEL;
    res = await post();
  }
  if (!res.ok || !res.body) {
    const detail = await res.text().catch(() => "");
    throw new Error(`LLM ${res.status}: ${detail.slice(0, 300)}`);
  }

  let text = "";
  const calls = {};
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      let chunk;
      try {
        chunk = JSON.parse(data);
      } catch {
        continue;
      }
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;
      if (delta.content) {
        text += delta.content;
        onToken(delta.content);
      }
      for (const tc of delta.tool_calls || []) {
        const k = tc.index ?? 0;
        calls[k] ??= { id: tc.id || `call_${k}`, name: "", args: "" };
        if (tc.id) calls[k].id = tc.id;
        if (tc.function?.name) calls[k].name += tc.function.name;
        if (tc.function?.arguments) calls[k].args += tc.function.arguments;
      }
    }
  }
  const toolCalls = Object.values(calls).map((c) => {
    let args = {};
    try {
      args = JSON.parse(c.args || "{}");
    } catch {}
    return { id: c.id, name: c.name, args };
  });
  return { text, toolCalls };
}

// Twilio's TTS reads text as it arrives. Strip anything that would be read
// out literally (asterisks, emoji, stage directions in brackets).
export function speakable(s) {
  return s
    .replace(/\*[^*]*\*/g, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/[#*_`~]/g, "")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "");
}
