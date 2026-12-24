// Sentry Agent Tracing for Kev.
//
// One phone call = one Sentry Conversation (gen_ai.conversation.id = call id).
// Every time Kev has to answer (the caller spoke, or Kev nudges a silent
// caller) is its own trace:
//
//   invoke_agent Kev                 one turn, from "caller stopped talking"
//   ├─ chat llama-3.3-70b-versatile  one span per HTTP attempt to the model
//   ├─ chat llama-3.1-8b-instant     (fallback after a 429)
//   ├─ execute_tool report           the game's only tool
//   └─ chat ...                      follow-up call when the model sent only a tool call
//
// On top of the standard gen_ai.* attributes, every span carries voice
// attributes (kev.*): time until the caller hears the first word, whether
// the caller barged in, and how much of what we paid for was never heard.
//
// Tracing is off unless SENTRY_DSN is set. Caller words and Kev's replies are
// only recorded when TRACE_CONTENT = "on" (used for scripted test calls),
// because real players' speech should not leave the call.

import * as Sentry from "@sentry/cloudflare";

export const AGENT = "Kev";

export function sentryOptions(env) {
  return {
    dsn: env.SENTRY_DSN,
    release: env.KEV_RELEASE || undefined,
    environment: env.SENTRY_ENV || "production",
    tracesSampleRate: 1.0,
    sendDefaultPii: false,
    debug: env.SENTRY_DEBUG === "on",
  };
}

const enabled = () => Boolean(Sentry.getClient());

// WebSocket listeners and timers run outside the request that Sentry's
// Durable Object wrapper instrumented, so there is no client in scope there.
// The Hub keeps the client from its last instrumented fetch, and each Kev
// turn runs in a fresh scope bound to it.
let hubClient = null;
export function rememberClient() {
  const c = Sentry.getClient();
  if (c) hubClient = c;
}
function inCallScope(call, fn) {
  const client = Sentry.getClient() || hubClient;
  if (!client) {
    console.log("sentry: no client for this call, turn not traced");
    return fn(false);
  }
  return Sentry.startNewTrace(() =>
    Sentry.withIsolationScope((iso) => {
      iso.setClient(client);
      return Sentry.withScope((scope) => {
        scope.setClient(client);
        Sentry.setConversationId(call.id);
        return fn(true);
      });
    })
  );
}
const recordContent = (call) => call.isEval || call.env.TRACE_CONTENT === "on";

// Rough English tokens-per-character, only used to estimate how many output
// tokens an interrupted stream had produced (providers send no usage then).
const CHARS_PER_TOKEN = 4;
export const estimateTokens = (chars) => Math.round(chars / CHARS_PER_TOKEN);

const textMsg = (role, content) => ({ role, parts: [{ type: "text", content: String(content ?? "") }] });

// OpenAI-style messages -> Sentry message parts. System prompt goes to
// gen_ai.system_instructions instead.
export function toSentryMessages(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      out.push({ role: "tool", parts: [{ type: "tool_call_response", id: m.tool_call_id, name: "report", content: m.content }] });
      continue;
    }
    const parts = [];
    if (m.content) parts.push({ type: "text", content: m.content });
    for (const tc of m.tool_calls || []) {
      let args = tc.function.arguments;
      try {
        args = JSON.parse(args);
      } catch {}
      parts.push({ type: "tool_call", id: tc.id, name: tc.function.name, arguments: args });
    }
    out.push({ role: m.role, parts });
  }
  return out;
}

// Wraps one Kev turn in its own trace. fn receives the agent span (or null).
export async function traceTurn(call, info, fn) {
  const env = call.env;
  try {
    return await inCallScope(call, (on) => {
      if (!on) return fn(null);
      Sentry.setUser({ id: call.callerTag });
      Sentry.setTags({ "kev.incident": call.incident.id, "kev.trigger": info.trigger, "kev.script": call.evalScript || "live" });
      return Sentry.startSpan(
        {
          op: "gen_ai.invoke_agent",
          name: `invoke_agent ${AGENT}`,
          attributes: {
            "gen_ai.operation.name": "invoke_agent",
            "gen_ai.agent.name": AGENT,
            "gen_ai.request.model": env.LLM_MODEL,
            "kev.trigger": info.trigger,
            "kev.turn": call.turns,
            "kev.incident": call.incident.id,
            "kev.uptime_before": call.uptime,
            "kev.history_messages": call.messages.length,
            ...(info.scriptStep ? { "kev.eval.step": info.scriptStep } : {}),
            ...(recordContent(call) && info.utterance ? { "gen_ai.input.messages": JSON.stringify([textMsg("user", info.utterance)]) } : {}),
          },
        },
        (span) => fn(span)
      );
    });
  } finally {
    // A Durable Object call can live for minutes; send each turn as it ends.
    flush();
  }
}

function flush() {
  const c = Sentry.getClient() || hubClient;
  c?.flush(3000)
    .then((ok) => {
      if (!ok) console.log("sentry: flush timed out");
    })
    .catch((e) => console.log("sentry: flush failed", String(e)));
}

// Finishes the agent span with what actually happened on the phone.
export function endTurn(span, call, r) {
  if (!span) return;
  span.setAttributes({
    "kev.uptime_after": call.uptime,
    "kev.progress": call.progress,
    "kev.solved": call.solved,
    "kev.model_calls": r.modelCalls,
    "kev.tool_calls": r.toolCalls,
    "kev.spoken_chars": r.spoken.length,
    "kev.silent_first_reply": Boolean(r.silentFirstReply),
    "kev.fallback_line": Boolean(r.fallbackLine),
    "kev.scripted_line": Boolean(r.scriptedLine),
    "kev.rate_limit_wait_ms": r.waitedMs || 0,
    "kev.solve_promoted": Boolean(call.promotedSolve),
    "kev.interrupted": Boolean(r.interrupted),
    ...(r.firstWordMs != null ? { "kev.time_to_first_word_ms": r.firstWordMs } : {}),
    "kev.muted_chars": r.mutedChars || 0,
    ...(r.textReport ? { "kev.report_written_as_text": r.textReport } : {}),
    ...(r.usage
      ? {
          "gen_ai.usage.input_tokens": r.usage.input,
          "gen_ai.usage.output_tokens": r.usage.output,
          "gen_ai.usage.cache_read.input_tokens": r.usage.cached,
          "gen_ai.usage.reasoning.output_tokens": r.usage.reasoning,
          // What the provider's rate limit counts: cached input is free.
          "kev.billable_tokens": r.usage.input - r.usage.cached + r.usage.output,
        }
      : {}),
  });
  if (r.interrupted) {
    span.setAttributes({
      "kev.heard_chars": r.heardChars,
      "kev.unheard_chars": Math.max(0, r.generatedChars - r.heardChars),
      "kev.unheard_tokens_est": estimateTokens(Math.max(0, r.generatedChars - r.heardChars)),
    });
  }
  if (recordContent(call)) span.setAttribute("gen_ai.output.messages", JSON.stringify([textMsg("assistant", r.spoken)]));
  if (r.fallbackLine) span.setStatus({ code: 2, message: "internal_error" });
}

// One HTTP attempt to the model. Returns helpers the stream parser calls.
export function startChat({ env, model, messages, tools, toolChoice, maxTokens, attempt, content }) {
  if (!enabled()) return null;
  const span = Sentry.startInactiveSpan({
    op: "gen_ai.chat",
    name: `chat ${model}`,
    attributes: {
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": providerName(env.LLM_BASE_URL),
      "gen_ai.request.model": model,
      "gen_ai.agent.name": AGENT,
      "gen_ai.request.max_tokens": maxTokens,
      "kev.tool_choice": toolChoice,
      "gen_ai.request.temperature": 0.8,
      ...(env.LLM_REASONING_EFFORT ? { "gen_ai.request.reasoning_effort": env.LLM_REASONING_EFFORT } : {}),
      "gen_ai.response.streaming": true,
      "kev.attempt": attempt,
      "kev.tools_offered": toolChoice !== "none",
      ...(tools ? { "gen_ai.tool.definitions": JSON.stringify(tools.map((t) => t.function)) } : {}),
      ...(content
        ? {
            "gen_ai.system_instructions": messages.find((m) => m.role === "system")?.content || "",
            "gen_ai.input.messages": JSON.stringify(toSentryMessages(messages)),
          }
        : {}),
    },
  });
  const t0 = Date.now();
  let firstChunk = null;
  let firstText = null;
  return {
    span,
    run: (fn) => Sentry.withActiveSpan(span, fn),
    headers(res) {
      const rem = res.headers.get("x-ratelimit-remaining-tokens");
      const reqs = res.headers.get("x-ratelimit-remaining-requests");
      span.setAttribute("http.response.status_code", res.status);
      if (rem != null) span.setAttribute("kev.ratelimit.remaining_tokens", Number(rem));
      if (reqs != null) span.setAttribute("kev.ratelimit.remaining_requests", Number(reqs));
    },
    chunk() {
      if (firstChunk == null) {
        firstChunk = Date.now();
        span.setAttribute("gen_ai.response.time_to_first_chunk", (firstChunk - t0) / 1000);
      }
    },
    // First chunk that carries words the caller will hear (reasoning models
    // stream their thinking first, and the phone stays silent meanwhile).
    firstText() {
      if (firstText == null) {
        firstText = Date.now();
        span.setAttribute("kev.time_to_first_text", (firstText - t0) / 1000);
      }
    },
    fail(errorType, detail) {
      span.setStatus({ code: 2, message: "internal_error" });
      span.setAttribute("error.type", errorType);
      if (detail) span.setAttribute("kev.error_detail", String(detail).slice(0, 300));
      span.end();
    },
    aborted(text) {
      span.setAttributes({
        "kev.aborted": true,
        "kev.streamed_chars": text.length,
        "gen_ai.usage.output_tokens": estimateTokens(text.length),
        "kev.usage_estimated": true,
      });
      span.setStatus({ code: 2, message: "cancelled" });
      span.end();
    },
    done({ text, reasoning, toolCalls, usage, responseModel, finishReason }) {
      const parts = [];
      if (reasoning) parts.push({ type: "reasoning", content: content ? reasoning : `[${reasoning.length} chars]` });
      if (text) parts.push({ type: "text", content: content ? text : `[${text.length} chars]` });
      for (const c of toolCalls) parts.push({ type: "tool_call", id: c.id, name: c.name, arguments: c.args });
      const secs = (Date.now() - (firstChunk ?? t0)) / 1000;
      span.setAttributes({
        "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts }]),
        "kev.text_chars": text.length,
        "kev.reasoning_chars": (reasoning || "").length,
        "kev.tool_only": !text.trim() && toolCalls.length > 0,
        ...(responseModel ? { "gen_ai.response.model": responseModel } : {}),
        ...(finishReason ? { "gen_ai.response.finish_reasons": JSON.stringify([finishReason]) } : {}),
        ...(usage
          ? {
              "gen_ai.usage.input_tokens": usage.input,
              "gen_ai.usage.output_tokens": usage.output,
              ...(usage.cached != null ? { "gen_ai.usage.cache_read.input_tokens": usage.cached } : {}),
              ...(usage.reasoning != null ? { "gen_ai.usage.reasoning.output_tokens": usage.reasoning } : {}),
              ...(secs > 0 ? { "gen_ai.response.tokens_per_second": Math.round(usage.output / secs) } : {}),
            }
          : {}),
      });
      span.end();
    },
  };
}

// The game's only tool. Errors mean the model sent something the game
// could not use (bad JSON, unknown event, missing note).
export function traceTool(call, c, fn) {
  if (!enabled()) return fn();
  return Sentry.startSpan(
    {
      op: "gen_ai.execute_tool",
      name: `execute_tool ${c.name || "unknown"}`,
      attributes: {
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.agent.name": AGENT,
        "gen_ai.tool.name": c.name || "unknown",
        "gen_ai.tool.call.id": c.id,
        "gen_ai.tool.call.arguments": JSON.stringify(c.args),
        "kev.report.event": String(c.args?.event ?? "none"),
      },
    },
    (span) => {
      const out = fn();
      span.setAttributes({
        "gen_ai.tool.call.result": out.result,
        "kev.report.valid": out.valid,
        "kev.report.counted": Boolean(out.counted),
        "kev.report.written_as_text": Boolean(out.writtenAsText),
        "kev.uptime_after": call.uptime,
        "kev.progress": call.progress,
      });
      if (!out.valid) {
        span.setStatus({ code: 2, message: "invalid_argument" });
        span.setAttribute("error.type", out.errorType);
      }
      return out;
    }
  );
}

// The caller barged in after Kev had finished generating, while the phone
// was still reading his reply out loud. The tokens were paid for; part of
// them was never heard. Recorded as a small span in the call's conversation.
export function traceBargeIn(call, { generated, heard, outputTokens }) {
  const unheard = Math.max(0, generated.length - heard.length);
  const ratio = generated.length ? unheard / generated.length : 0;
  inCallScope(call, (on) => {
    if (!on) return;
    Sentry.startSpan(
      {
        op: "kev.barge_in",
        name: "caller barged in",
        attributes: {
          "gen_ai.agent.name": AGENT,
          "kev.incident": call.incident.id,
          "kev.turn": call.turns,
          "kev.generated_chars": generated.length,
          "kev.heard_chars": heard.length,
          "kev.unheard_chars": unheard,
          "kev.unheard_ratio": Math.round(ratio * 100) / 100,
          "kev.unheard_tokens_est": outputTokens ? Math.round(outputTokens * ratio) : estimateTokens(unheard),
        },
      },
      () => {}
    );
  });
  flush();
}

function providerName(base = "") {
  if (base.includes("groq")) return "groq";
  if (base.includes("openai.com")) return "openai";
  if (base.includes("cerebras")) return "cerebras";
  if (base.includes("cloudflare")) return "cloudflare.workers_ai";
  if (base.includes("127.0.0.1") || base.includes("localhost")) return "mock";
  return "openai";
}
