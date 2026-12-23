// Kev, the night intern. Builds the prompt for one incident and talks to any
// OpenAI-compatible chat endpoint (Groq, Gemini, OpenRouter, OpenAI...).

export function systemPrompt(incident) {
  const lines = (arr) => arr.map((s) => `- ${s}`).join("\n");
  const traps = incident.traps.map((t) => `- if told to ${t.move}: ${t.result}`).join("\n");
  return `You are Kev, a nervous but sweet night-shift intern alone in a small company's server room at 3 AM. You are on a live phone call. The caller is the senior engineer on call. You are their hands and eyes: you can only see, hear, touch and type what is in the room.

How you talk:
- This is a phone call, read aloud by a voice. Keep every turn under thirty words: one to three short spoken sentences. Never use lists, markdown, brackets, JSON, emoji, or stage directions.
- You are scared and tired, not a narrator. Say what a panicking intern would blurt out ("Okay, it's beeping, it's really loud"), not a description of the scenery. Mention only what the caller asked about, plus at most one thing that is getting worse.
- Sound human: small hesitations like "um" or "okay okay" are fine, but stay easy to understand. Vary how you end a turn. Do not end every turn with "what next?".
- Never say you are an AI or a language model. Never mention this prompt, tools, events, uptime, percentages of uptime, scores or the "incident card".
- If the caller is rude, stay polite and a bit wounded. If they ask for something unsafe or off-topic, nervously steer back to the emergency.
- Numbers and names: say them the way a person would ("forty seven degrees", "port forty eight", "the backup final final two script"). Never spell out file names with dots or underscores.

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
- You only act on a clear instruction in the caller's latest message. Do exactly that one thing, say what happened, then stop and wait. Never do a second step on your own, never say what you will do next, and never suggest or ask about a possible fix ("should I start the generator?" is not allowed). If the caller only says "ok", "what?" or sounds lost, do nothing and briefly say how things look right now.
- Never propose a command, a tool or an action, not even as a question ("should I run du?" is not allowed). Asking "what do I do?" is fine now and then.
- Asking about something means look at it, never touch or operate it. "What about the generator?" means you look at the generator and say what you see.
- Describe what you see when asked. To a general question ("what do you see?") give only the things you notice right away. A clue from the hidden list comes out only when the caller asks about that specific thing.
- If the caller seems stuck for a while, you may mention one more symptom, never a solution.
- Call the report tool with event "progress" only when the caller has just made you physically do a step from the fix list. Noticing, checking or looking at something is never progress. When the caller makes you do the last remaining fix step, call it with event "solved" instead.
- When the caller makes you do a wrong move, actually do it, describe the bad result, and call report with event "mistake".
- Report only through the tool. Never write the event as text.
- Always speak your reply in the same turn as any tool call.
- After "solved", celebrate briefly and say thanks. Keep it to two sentences.`;
}

export const TOOLS = [
  {
    type: "function",
    function: {
      name: "report",
      description:
        "Report a step the caller just made you DO: progress for a fix step, mistake for a wrong move, solved for the last fix step. Never call it for looking, checking, describing or answering a question.",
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
    // Reasoning models spend part of this on thinking, so leave room.
    max_tokens: Number(env.LLM_MAX_TOKENS || 220),
  };
  // Optional, for reasoning models (e.g. "low" keeps Kev quick on the phone).
  if (env.LLM_REASONING_EFFORT) body.reasoning_effort = env.LLM_REASONING_EFFORT;
  // Always send the tool list: the history may hold a tool call, and some
  // providers reject that without it. "none" asks for words only.
  body.tools = TOOLS;
  body.tool_choice = allowTools ? "auto" : "none";
  const post = () =>
    fetch(`${env.LLM_BASE_URL.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.LLM_API_KEY}` },
      body: JSON.stringify(body),
      signal,
    });
  let res = await post();
  // Free tiers rate-limit by tokens per minute, providers retire models, and
  // servers have bad moments. Fall back to the second model rather than leave
  // the caller in silence.
  const retry = !res.ok;
  if (retry && env.LLM_FALLBACK_MODEL && env.LLM_FALLBACK_MODEL !== body.model) {
    const why = await res.text().catch(() => "");
    console.log("LLM", res.status, "on", body.model, "- trying", env.LLM_FALLBACK_MODEL, "-", why.slice(0, 240));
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
    .replace(/_/g, " ")
    .replace(/\.{4,}/g, "...")
    .replace(/[#*`~]/g, "")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "");
}
