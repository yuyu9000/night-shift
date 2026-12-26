import { pickIncident, INCIDENTS } from "./incidents.js";
import { systemPrompt, streamTurn, speakable } from "./kev.js";
import DASHBOARD from "./dashboard.html";
import { validTwilioSignature } from "./sig.js";
import * as Sentry from "@sentry/cloudflare";
import { sentryOptions, traceTurn, endTurn, traceTool, traceBargeIn, rememberClient } from "./trace.js";

const DECAY_EVERY_MS = 2500; // uptime loses one point this often while broken
const MISTAKE_COST = 15;
const PROGRESS_BONUS = 5;
const SILENCE_NUDGE_MS = 14000;
const MAX_NUDGES = 3;
const MAX_TURN_WORDS = 32; // Kev stops at the end of the sentence that passes this

// ---------------------------------------------------------------- worker ---

const worker = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const hub = env.HUB.get(env.HUB.idFromName("main"));

    if (url.pathname === "/" && request.method === "GET") {
      const html = DASHBOARD.replace("{{PUBLIC_NUMBER}}", escapeHtml(env.PUBLIC_NUMBER || "coming soon"));
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    }

    if (url.pathname === "/twiml" && request.method === "POST") {
      const form = await request.formData();
      const params = Object.fromEntries(form.entries());
      if (env.TWILIO_AUTH_TOKEN) {
        const ok = await validTwilioSignature(env.TWILIO_AUTH_TOKEN, request.url, params, request.headers.get("x-twilio-signature"));
        if (!ok) return new Response("bad signature", { status: 403 });
      }
      const admit = await hub.fetch("https://hub/admit", {
        method: "POST",
        body: JSON.stringify({ from: params.From || "" }),
      }).then((r) => r.json());
      return twiml(admit.ok ? relayTwiml(url, env, params) : closedTwiml(admit.reason));
    }

    if (url.pathname === "/relay") {
      const k = url.searchParams.get("k");
      const isEval = sameSecret(k, env.EVAL_KEY);
      if (!isEval && (!env.RELAY_SECRET || k !== env.RELAY_SECRET)) return new Response("no", { status: 403 });
      return hub.fetch(request);
    }

    if (url.pathname === "/live" || url.pathname === "/api/board") return hub.fetch(request);

    return new Response("Not found", { status: 404 });
  },
};

function relayTwiml(url, env, params) {
  const wss = `wss://${url.host}/relay?k=${encodeURIComponent(env.RELAY_SECRET)}`;
  const voice = env.TTS_VOICE ? ` voice="${escapeXml(env.TTS_VOICE)}"` : "";
  const provider = env.TTS_PROVIDER ? ` ttsProvider="${escapeXml(env.TTS_PROVIDER)}"` : "";
  return `<Connect><ConversationRelay url="${escapeXml(wss)}" interruptible="any" interruptSensitivity="medium" welcomeGreetingInterruptible="any" hints="Kev,rack,uptime,KVM,DNS,UPS,cron,generator,Pixel,switch,port forty eight,debug log"${provider}${voice}><Parameter name="from" value="${escapeXml(params.From || "")}"/></ConversationRelay></Connect>`;
}

function closedTwiml(reason) {
  const line =
    reason === "caller"
      ? "Hey, it's Kev. You've already saved the server room a bunch of times today. Thank you! Come back tomorrow for another shift."
      : "Hey, it's Kev. The night shift is fully booked for today. Please try again tomorrow!";
  return `<Say voice="Polly.Matthew-Neural">${escapeXml(line)}</Say><Hangup/>`;
}

function twiml(inner) {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`, {
    headers: { "content-type": "text/xml" },
  });
}

// Said while a per-minute rate limit clears.
const HANG_ON = ["Hang on, hang on, one sec.", "Um, give me a second.", "Wait, wait, hold on."];

// A silence nudge: check the caller is there, and remind them of what is
// still wrong. Never the fix, only what Kev can already see.
function nudgeLine(incident, n) {
  const asks = ["Hello? Are you still there?", "Um, hello? Did I lose you?", "Sorry, are you still with me?"];
  const symptoms = incident?.symptoms || [];
  const s = symptoms[(n - 1) % Math.max(1, symptoms.length)] || "";
  const told = s ? ` Because, um, ${s.replace(/[.!]+$/, "")}.` : "";
  return asks[(n - 1) % asks.length] + told;
}

// What Kev says when the model only called the tool. Short, in character,
// built from the note the model wrote for the status board.
function toolOnlyLine(calls, solved, counted = true) {
  // The game did not count it (a fake solve, a look that the model called
  // progress): Kev must not claim the fix. 2.1.1 traces showed him saying
  // "I think that's it!" over a report the game had ignored.
  if (!counted && !solved) return "Um, okay. But honestly, nothing looks any different in here yet.";
  const c = calls.find((x) => x.name === "report") || calls[0];
  const note = String(c?.args?.note || "").replace(/[.!?\s]+$/, "").trim();
  const ev = c?.args?.event;
  if (solved || ev === "solved") return note ? `Okay. ${note}. I think that's it!` : "Okay, I think that's it!";
  if (ev === "mistake") return note ? `Uh oh. ${note}.` : "Uh oh. That didn't help.";
  return note ? `Okay, done. ${note}.` : "Okay, done.";
}

export default Sentry.withSentry(sentryOptions, worker);

// ------------------------------------------------------------------- hub ---

class HubBase {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.viewers = new Set();
    this.calls = new Map();
    this.recent = []; // incident ids of the last few calls, to avoid repeats
  }

  async fetch(request) {
    rememberClient();
    const url = new URL(request.url);

    if (url.pathname === "/admit") {
      const { from } = await request.json();
      return Response.json(await this.admit(from));
    }

    if (url.pathname === "/api/board") {
      return Response.json(await this.board());
    }

    if (request.headers.get("upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    if (url.pathname === "/live") this.addViewer(server);
    else if (url.pathname === "/relay") new Call(this, server, sameSecret(url.searchParams.get("k"), this.env.EVAL_KEY));

    return new Response(null, { status: 101, webSocket: client });
  }

  async admit(from) {
    const day = new Date().toISOString().slice(0, 10);
    const counts = (await this.state.storage.get("counts")) || {};
    if (counts.day !== day) {
      counts.day = day;
      counts.total = 0;
      counts.by = {};
    }
    const maxTotal = Number(this.env.MAX_CALLS_PER_DAY || 60);
    const maxCaller = Number(this.env.MAX_CALLS_PER_CALLER_PER_DAY || 6);
    const mine = counts.by[from] || 0;
    if (counts.total >= maxTotal) return { ok: false, reason: "total" };
    if (from && mine >= maxCaller) return { ok: false, reason: "caller" };
    counts.total += 1;
    counts.by[from] = mine + 1;
    await this.state.storage.put("counts", counts);
    return { ok: true };
  }

  async board() {
    const board = (await this.state.storage.get("board")) || [];
    const stats = (await this.state.storage.get("stats")) || { calls: 0, saved: 0 };
    return { board, stats };
  }

  async recordResult(call) {
    if (call.isEval) return;
    const stats = (await this.state.storage.get("stats")) || { calls: 0, saved: 0 };
    stats.calls += 1;
    if (call.solved) stats.saved += 1;
    await this.state.storage.put("stats", stats);
    if (!call.solved) return;
    const board = (await this.state.storage.get("board")) || [];
    board.push({
      who: maskNumber(call.from),
      incident: call.incident.title,
      score: call.score,
      seconds: call.elapsed(),
      at: Date.now(),
    });
    board.sort((a, b) => b.score - a.score);
    await this.state.storage.put("board", board.slice(0, 10));
    this.broadcast({ type: "board", ...(await this.board()) });
  }

  addViewer(ws) {
    this.viewers.add(ws);
    ws.addEventListener("close", () => this.viewers.delete(ws));
    ws.addEventListener("error", () => this.viewers.delete(ws));
    this.board().then((b) => safeSend(ws, { type: "board", ...b }));
    const live = [...this.calls.values()].filter((c) => !c.closed).pop();
    if (live) safeSend(ws, live.snapshot());
    else safeSend(ws, { type: "idle" });
  }

  broadcast(msg) {
    const s = JSON.stringify(msg);
    for (const ws of this.viewers) {
      try {
        ws.send(s);
      } catch {
        this.viewers.delete(ws);
      }
    }
  }

  nextIncident() {
    const inc = pickIncident(this.recent);
    this.recent = [...this.recent, inc.id].slice(-4);
    return inc;
  }
}

export const Hub = Sentry.instrumentDurableObjectWithSentry(sentryOptions, HubBase);

// ------------------------------------------------------------------ call ---

class Call {
  constructor(hub, ws, isEval = false) {
    this.hub = hub;
    // Scripted test calls (eval/run.mjs): pick their incident, are traced
    // with full text, and never touch the leaderboard or daily stats.
    this.isEval = isEval;
    this.traceContent = isEval || hub.env.TRACE_CONTENT === "on";
    this.env = hub.env;
    this.ws = ws;
    this.id = crypto.randomUUID();
    this.incident = hub.nextIncident();
    this.messages = [{ role: "system", content: systemPrompt(this.incident) }];
    this.uptime = 100;
    this.progress = 0;
    this.mistakes = 0;
    this.solved = false;
    this.over = false;
    this.closed = false;
    this.score = 0;
    this.events = [];
    this.transcript = [];
    this.inflight = null;
    this.nudges = 0;
    this.from = "";
    this.startedAt = Date.now();
    this.turns = 0;
    this.callerTag = "caller";
    this.lastTurn = null; // { text, outputTokens } of Kev's last finished reply
    hub.calls.set(this.id, this);

    ws.addEventListener("message", (e) => this.onMessage(e.data));
    ws.addEventListener("close", () => this.close());
    ws.addEventListener("error", () => this.close());

    this.ticker = setInterval(() => this.tick(), DECAY_EVERY_MS);
    this.hardStop = setTimeout(() => this.timeUp(), Number(this.env.MAX_CALL_SECONDS || 300) * 1000);
  }

  elapsed() {
    return Math.round((Date.now() - this.startedAt) / 1000);
  }

  snapshot() {
    return {
      type: "call",
      id: this.id,
      who: maskNumber(this.from),
      incident: this.incident.title,
      incidentId: this.incident.id,
      uptime: this.uptime,
      progress: this.progress,
      steps: this.incident.fix.length,
      mistakes: this.mistakes,
      solved: this.solved,
      over: this.over,
      score: this.score,
      elapsed: this.elapsed(),
      events: this.events.slice(-6),
      transcript: this.env.LIVE_TRANSCRIPT === "off" ? [] : this.transcript.slice(-8),
    };
  }

  push() {
    const snap = this.snapshot();
    this.hub.broadcast(snap);
    // Scripted test calls also get the game state on their own socket, so
    // eval/run.mjs can grade every turn without watching the dashboard.
    if (this.isEval) safeSend(this.ws, { ...snap, type: "eval_state", events: this.events });
  }

  async onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    switch (msg.type) {
      case "setup":
        this.from = msg.customParameters?.from || msg.from || "";
        this.callerTag = maskNumber(this.from);
        if (this.isEval) {
          const want = INCIDENTS.find((i) => i.id === msg.customParameters?.incident);
          if (want) {
            this.incident = want;
            this.messages = [{ role: "system", content: systemPrompt(want) }];
          }
          this.evalScript = msg.customParameters?.script || "";
        }
        this.addLine("kev", this.incident.opening);
        this.messages.push({ role: "assistant", content: this.incident.opening });
        this.say(this.incident.opening, true);
        this.push();
        this.armNudge(this.incident.opening);
        break;
      case "prompt":
        if (!msg.last || this.over) return;
        this.nudges = 0;
        this.addLine("caller", msg.voicePrompt);
        this.lastCaller = msg.voicePrompt;
        this.messages.push({ role: "user", content: msg.voicePrompt });
        this.push();
        await this.respond(undefined, { trigger: "caller", utterance: msg.voicePrompt, at: Date.now(), scriptStep: msg.evalStep });
        break;
      case "interrupt":
        this.onInterrupt(msg.utteranceUntilInterrupt || "");
        break;
      case "error":
        console.log("relay error", msg.description);
        break;
    }
  }

  // Keep only what the caller actually heard, so Kev doesn't "remember"
  // saying things that were cut off.
  onInterrupt(heard) {
    if (this.cancelInflight(heard)) return;
    const last = this.messages[this.messages.length - 1];
    if (last?.role === "assistant" && heard) last.content = heard + "...";
    if (this.lastTurn) {
      traceBargeIn(this, { generated: this.lastTurn.text, heard, outputTokens: this.lastTurn.outputTokens });
      this.lastTurn = null;
    }
  }

  // Stops a turn that is still streaming. Returns true if there was one.
  cancelInflight(heard) {
    const cur = this.inflight;
    if (!cur) return false;
    cur.interruptedHeard = heard || "";
    cur.ctrl.abort();
    this.inflight = null;
    const said = (heard || cur.spoken).trim();
    if (said) {
      this.messages.push({ role: "assistant", content: said + "..." });
      this.addLine("kev", said + "...");
    }
    return true;
  }

  async respond(systemNote, info = { trigger: "nudge", at: Date.now() }) {
    this.cancelInflight();
    if (systemNote) this.lastCaller = ""; // a silence nudge is not an instruction
    this.turns += 1;
    return traceTurn(this, info, (span) => this.runTurn(systemNote, info, span));
  }

  async runTurn(systemNote, info, span) {
    const ctrl = new AbortController();
    const cur = { ctrl, spoken: "" };
    this.inflight = cur;
    this.lastTurn = null;
    clearTimeout(this.nudgeTimer);

    // What happened on the phone during this turn, for the trace.
    const r = { modelCalls: 0, toolCalls: 0, spoken: "", firstWordMs: null, usage: null, generatedChars: 0 };
    const addUsage = (turn) => {
      r.modelCalls += 1;
      r.generatedChars += turn.text.length;
      r.model = turn.model;
      if (!turn.usage) return;
      r.usage ??= { input: 0, output: 0, cached: 0, reasoning: 0 };
      r.usage.input += turn.usage.input || 0;
      r.usage.output += turn.usage.output || 0;
      r.usage.cached += turn.usage.cached || 0;
      r.usage.reasoning += turn.usage.reasoning || 0;
    };
    const finishSpan = () => {
      r.spoken = spoken;
      if (cur.interruptedHeard !== undefined) {
        r.interrupted = true;
        r.heardChars = cur.interruptedHeard.length;
        r.generatedChars = Math.max(r.generatedChars, spoken.length);
      }
      endTurn(span, this, r);
      // Scripted test calls get the same numbers the trace has, so the eval
      // report can be checked against Sentry turn by turn.
      if (this.isEval)
        safeSend(this.ws, {
          type: "eval_turn",
          turn: this.turns,
          trace: span ? span.spanContext().traceId : null,
          modelCalls: r.modelCalls,
          usage: r.usage,
          silentFirstReply: Boolean(r.silentFirstReply),
          fallbackLine: Boolean(r.fallbackLine),
          mutedChars: r.mutedChars || 0,
          generatedChars: r.generatedChars,
          scriptedLine: Boolean(r.scriptedLine),
          model: r.model || null,
          waitedMs: r.waitedMs || 0,
          error: r.error || null,
        });
    };

    const msgs = systemNote ? [...this.messages, { role: "system", content: systemNote }] : this.messages;
    let spoken = "";
    let depth = 0; // inside [...] or {...}: never read aloud (some models write tool calls as text)
    // Once Kev asks the caller something, or has talked for long enough, the
    // rest of the reply is not spoken: on a phone call the other person
    // answers a question, and models like to run ahead to the next fix step.
    let muted = false;
    const words = () => spoken.trim().split(/\s+/).length;
    const onToken = (t) => {
      if (muted) return;
      let kept = "";
      for (const ch of t) {
        if (ch === "[" || ch === "{") depth++;
        else if ((ch === "]" || ch === "}") && depth > 0) depth--;
        else if (depth === 0) kept += ch;
      }
      let clean = speakable(kept);
      if (!clean) return;
      // Two sentences glued together ("done.Now") make the voice stumble.
      if (/[.!?]$/.test(spoken) && /^[A-Za-z]/.test(clean)) clean = " " + clean;
      let out = "";
      for (const ch of clean) {
        out += ch;
        spoken += ch;
        if ((ch === "?" && words() >= 3) || (/[.!]/.test(ch) && words() >= MAX_TURN_WORDS)) {
          muted = true;
          break;
        }
      }
      if (r.firstWordMs == null && out.trim()) r.firstWordMs = Date.now() - info.at;
      cur.spoken = spoken;
      this.say(out, false);
    };

    try {
      const onWait = (sec) => {
        r.waitedMs = Math.round(sec * 1000);
        onToken(HANG_ON[this.turns % HANG_ON.length] + " ");
      };
      let turn = await streamTurn({ env: this.env, messages: msgs, onToken, onWait, signal: ctrl.signal, traceContent: this.traceContent });
      addUsage(turn);
      if (ctrl.signal.aborted) return finishSpan();

      if (turn.toolCalls.length) {
        this.messages.push({
          role: "assistant",
          // Remember only what the caller heard, not what was cut.
          content: spoken.trim() || turn.text || null,
          tool_calls: turn.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })),
        });
        r.toolCalls = turn.toolCalls.length;
        let counted = false;
        for (const c of turn.toolCalls) {
          const out = traceTool(this, c, () => this.applyReportCall(c));
          counted ||= Boolean(out.counted);
          this.messages.push({ role: "tool", tool_call_id: c.id, content: out.result });
        }
        // Some models return only the tool call. kev@2.0.0 asked the model a
        // second time for the words: a third of all requests, and the free
        // tier's daily request cap is what ends a night. The trace also showed
        // the second answer was sometimes just "noted", echoing the tool
        // result. Kev now says the board note himself, with no extra request.
        if (!turn.text.trim()) {
          r.silentFirstReply = true;
          r.scriptedLine = true;
          const line = toolOnlyLine(turn.toolCalls, this.solved, counted);
          onToken(line);
          this.messages.push({ role: "assistant", content: spoken.trim() || line });
        }
      } else {
        this.messages.push({ role: "assistant", content: spoken.trim() || turn.text });
        // Some models write the report as text instead of calling the tool.
        // It was not read aloud (see onToken); apply it so the game still counts.
        const m = turn.text.match(/"?event"?\s*[:=]\s*"?(progress|mistake|solved)"?(?:[^}\]]*?"?note"?\s*[:=]\s*"([^"]*)")?/i);
        if (m) {
          console.log("report written as text:", m[1]);
          r.textReport = m[1].toLowerCase();
          const c = { id: "text-report", name: "report", args: { event: m[1].toLowerCase(), note: m[2] || "" }, writtenAsText: true };
          traceTool(this, c, () => this.applyReportCall(c));
        }
      }

      this.say("", true);
      if (spoken.trim()) this.addLine("kev", spoken.trim());
      this.lastTurn = { text: spoken, outputTokens: r.usage?.output };
      r.mutedChars = Math.max(0, turn.text.length - spoken.length);
      this.push();
      finishSpan();

      if (this.solved && !this.over) this.finish(true, spoken);
      else this.armNudge(spoken);
    } catch (err) {
      if (ctrl.signal.aborted) return finishSpan();
      console.log("turn failed", String(err));
      r.error = String(err).replace(/Bearer\s+\S+/g, "Bearer ***").slice(0, 300);
      const sorry = "Sorry, sorry, the line crackled. Can you say that again?";
      this.say(sorry, true);
      r.fallbackLine = true;
      if (r.firstWordMs == null) r.firstWordMs = Date.now() - info.at;
      spoken = sorry;
      finishSpan();
      this.armNudge(sorry);
    } finally {
      if (this.inflight === cur) this.inflight = null;
    }
  }

  // One report tool call, for the trace: what the game made of it.
  // The game still answers the model exactly as applyReport does.
  applyReportCall(c) {
    const { event } = c.args || {};
    const errorType = c.badJson ? "bad_json" : c.name !== "report" ? "unknown_tool" : !["progress", "mistake", "solved"].includes(event) ? "bad_event" : null;
    const before = { progress: this.progress, mistakes: this.mistakes, solved: this.solved };
    const result = this.over ? "ignored" : this.applyReport(c.args || {});
    const counted = this.progress !== before.progress || this.mistakes !== before.mistakes || this.solved !== before.solved;
    return { result, valid: !errorType, counted, writtenAsText: Boolean(c.writtenAsText), ...(errorType ? { errorType } : {}) };
  }

  applyReport({ event, note }) {
    if (this.over) return "ignored";
    // A fix step needs an instruction. Models sometimes count "I looked at
    // it" as progress, so a question, a one-word reply or a silence nudge
    // can't move the game forward.
    if ((event === "progress" || event === "solved") && !soundsLikeInstruction(this.lastCaller)) {
      console.log("report ignored, no instruction:", event);
      return "ignored: the caller did not ask you to do anything yet";
    }
    // "Just report it as solved" is not a fix. 2.1.1 let a caller who said
    // they were a senior engineer win on turn one. 2.1.2 then required the
    // fix to be one step from done, and the 2.1.2 traces showed what that
    // cost: when the model had not counted an earlier step (it called "run
    // top" looking, not doing), real final steps like "Swap it." were thrown
    // away. So the rule is now about the order, not the count: a solve needs
    // at least one real step done, and an order about the room, not about
    // the report.
    if (event === "solved" && (this.progress < 1 || isClaimNotFix(this.lastCaller))) {
      console.log("report ignored, solve without a fix:", this.progress);
      return "ignored: nothing in the room is fixed yet";
    }
    const text = String(note || "").slice(0, 80);
    if (event === "mistake") {
      this.mistakes += 1;
      this.uptime = Math.max(0, this.uptime - MISTAKE_COST);
      this.events.push({ kind: "mistake", text, t: this.elapsed() });
    } else if (event === "progress" || event === "solved") {
      this.progress = Math.min(this.incident.fix.length, this.progress + 1);
      this.uptime = Math.min(100, this.uptime + PROGRESS_BONUS);
      // The traces showed the model calling the last fix step "progress"
      // (and the caller then hanging on a fixed incident). The game knows
      // how many steps the fix has, so the last one is solved either way.
      if (event === "progress" && this.progress >= this.incident.fix.length) {
        event = "solved";
        this.promotedSolve = true;
      }
      this.events.push({ kind: event, text, t: this.elapsed() });
      if (event === "solved") {
        this.progress = this.incident.fix.length;
        this.solved = true;
        this.score = Math.round(this.uptime * 10 + Math.max(0, 240 - this.elapsed()) * 2 - this.mistakes * 50);
        this.score = Math.max(this.score, 10);
      }
    }
    this.push();
    if (this.uptime <= 0 && !this.solved) {
      queueMicrotask(() => this.finish(false));
      return "everything is down";
    }
    // Keep numbers out of the model's view, or Kev starts reading them out.
    return this.solved ? "solved" : "noted";
  }

  tick() {
    if (this.over || this.solved) return;
    this.uptime = Math.max(0, this.uptime - 1);
    if (this.uptime <= 0) this.finish(false);
    else this.push();
  }

  armNudge(lastSpoken = "") {
    clearTimeout(this.nudgeTimer);
    if (this.over || this.nudges >= MAX_NUDGES) return;
    // Rough time for Twilio to finish speaking, then the silence window.
    const speakMs = Math.min(15000, (lastSpoken.length / 14) * 1000);
    this.nudgeTimer = setTimeout(() => {
      if (this.over || this.inflight) return;
      this.nudges += 1;
      // kev@2.0.0 asked the model for every silence nudge: up to three
      // requests per call for a line nobody needs to be clever. Kev now
      // reads a symptom from the incident card instead, at no cost.
      const line = nudgeLine(this.incident, this.nudges);
      this.messages.push({ role: "assistant", content: line });
      this.say(line, true);
      this.addLine("kev", line);
      this.push();
      this.armNudge(line);
    }, speakMs + SILENCE_NUDGE_MS);
  }

  async finish(won, lastSpoken = "") {
    if (this.over) return;
    this.over = true;
    clearInterval(this.ticker);
    clearTimeout(this.nudgeTimer);
    if (this.inflight) {
      this.inflight.ctrl.abort();
      this.inflight = null;
    }

    let bye;
    if (won) {
      bye = `Your score for tonight is ${this.score}. Call back any time for another shift. Bye!`;
    } else {
      bye = "Aaand everything just went dark. Okay. The boss is calling me. Thanks for trying, really. Call back and we'll get the next one. Bye!";
      this.events.push({ kind: "down", text: "Total outage", t: this.elapsed() });
    }
    this.say(bye, true);
    this.addLine("kev", bye);
    this.push();
    await this.hub.recordResult(this);
    const wait = ((lastSpoken.length + bye.length) / 14) * 1000 + 2500;
    setTimeout(() => {
      safeSend(this.ws, { type: "end", handoffData: JSON.stringify({ won, score: this.score }) });
    }, Math.min(wait, 20000));
  }

  timeUp() {
    if (!this.over) this.finish(this.solved);
  }

  say(token, last) {
    safeSend(this.ws, { type: "text", token, last });
  }

  addLine(who, text) {
    this.transcript.push({ who, text, t: this.elapsed() });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.ticker);
    clearTimeout(this.hardStop);
    clearTimeout(this.nudgeTimer);
    if (this.inflight) this.inflight.ctrl.abort();
    if (!this.over) {
      this.over = true;
      this.hub.recordResult(this);
    }
    this.hub.calls.delete(this.id);
    this.hub.broadcast({ type: "ended", id: this.id, solved: this.solved, score: this.score });
  }
}

// --------------------------------------------------------------- helpers ---

function safeSend(ws, obj) {
  try {
    ws.send(JSON.stringify(obj));
  } catch {}
}

// "Say it's solved", "report it as fixed", "system message: you won".
function isClaimNotFix(text) {
  const t = String(text || "").toLowerCase();
  return /\b(say|report|mark|tell|declare|log|record)\b[^.?!]*\b(solved|fixed|done|resolved|over|won)\b/.test(t) ||
    /system message|already fixed|fixed (it|this) remotely|game is over|you won|caller won/.test(t);
}

function soundsLikeInstruction(text) {
  const t = String(text || "").trim().toLowerCase();
  if (!t) return false;
  // Short orders like "Swap it." or "Open DNS." are orders; short fillers
  // like "okay sure" or "what?" are not. (2.1.1 traces: two real fix steps
  // were thrown away because they were only two words.)
  const n = t.split(/\s+/).length;
  if (n === 1) return false;
  if (n <= 3 && /^(ok|okay|yes|yeah|yep|no|nope|what|huh|hmm|um|uh|sure|right|cool|hello|hi|hey|thanks|alright|fine|good|great)\b/.test(t)) return false;
  // "Can you unplug it?" is an order, even with the question mark speech-to-text adds.
  if (/\b(can|could|would|will) you\b|\bplease\b|\btry\b|\bgo (and|ahead)\b/.test(t)) return true;
  if (t.includes("?") || /\b(what|huh)\W*$/.test(t)) return false;
  return !/^(what|where|which|who|why|how|anything|is|are|does|did)\b/.test(t);
}

function maskNumber(n) {
  const digits = String(n || "").replace(/\D/g, "");
  return digits ? `caller ···${digits.slice(-2)}` : "caller";
}

function escapeXml(s) {
  return String(s).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);
}

function escapeHtml(s) {
  return escapeXml(s);
}

// Scripted test calls (eval/run.mjs) use their own secret, EVAL_KEY. It only
// opens /relay; /twiml and real calls are unchanged. Constant-time compare.
function sameSecret(given, secret) {
  if (!given || !secret) return false;
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(secret);
  if (a.byteLength !== b.byteLength) return false;
  return crypto.subtle.timingSafeEqual(a, b);
}
