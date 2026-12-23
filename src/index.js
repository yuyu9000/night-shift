import { pickIncident } from "./incidents.js";
import { systemPrompt, streamTurn, speakable } from "./kev.js";
import DASHBOARD from "./dashboard.html";
import { validTwilioSignature } from "./sig.js";

const DECAY_EVERY_MS = 2500; // uptime loses one point this often while broken
const MISTAKE_COST = 15;
const PROGRESS_BONUS = 5;
const SILENCE_NUDGE_MS = 14000;
const MAX_NUDGES = 3;
const MAX_TURN_WORDS = 32; // Kev stops at the end of the sentence that passes this

// ---------------------------------------------------------------- worker ---

export default {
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
      if (!env.RELAY_SECRET || url.searchParams.get("k") !== env.RELAY_SECRET) return new Response("no", { status: 403 });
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

// ------------------------------------------------------------------- hub ---

export class Hub {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.viewers = new Set();
    this.calls = new Map();
    this.recent = []; // incident ids of the last few calls, to avoid repeats
  }

  async fetch(request) {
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
    else if (url.pathname === "/relay") new Call(this, server);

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

// ------------------------------------------------------------------ call ---

class Call {
  constructor(hub, ws) {
    this.hub = hub;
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
    this.hub.broadcast(this.snapshot());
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
        await this.respond();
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
  }

  // Stops a turn that is still streaming. Returns true if there was one.
  cancelInflight(heard) {
    const cur = this.inflight;
    if (!cur) return false;
    cur.ctrl.abort();
    this.inflight = null;
    const said = (heard || cur.spoken).trim();
    if (said) {
      this.messages.push({ role: "assistant", content: said + "..." });
      this.addLine("kev", said + "...");
    }
    return true;
  }

  async respond(systemNote) {
    this.cancelInflight();
    if (systemNote) this.lastCaller = ""; // a silence nudge is not an instruction
    const ctrl = new AbortController();
    const cur = { ctrl, spoken: "" };
    this.inflight = cur;
    clearTimeout(this.nudgeTimer);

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
      cur.spoken = spoken;
      this.say(out, false);
    };

    try {
      let turn = await streamTurn({ env: this.env, messages: msgs, onToken, signal: ctrl.signal });
      if (ctrl.signal.aborted) return;

      if (turn.toolCalls.length) {
        this.messages.push({
          role: "assistant",
          // Remember only what the caller heard, not what was cut.
          content: spoken.trim() || turn.text || null,
          tool_calls: turn.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })),
        });
        for (const c of turn.toolCalls) {
          const result = this.applyReport(c.args);
          this.messages.push({ role: "tool", tool_call_id: c.id, content: result });
        }
        // Some models return only the tool call. Ask once more for the words.
        if (!turn.text.trim()) {
          turn = await streamTurn({ env: this.env, messages: this.messages, onToken, signal: ctrl.signal, allowTools: false });
          if (ctrl.signal.aborted) return;
          this.messages.push({ role: "assistant", content: spoken.trim() || turn.text });
        }
      } else {
        this.messages.push({ role: "assistant", content: spoken.trim() || turn.text });
        // Some models write the report as text instead of calling the tool.
        // It was not read aloud (see onToken); apply it so the game still counts.
        const m = turn.text.match(/"?event"?\s*[:=]\s*"?(progress|mistake|solved)"?(?:[^}\]]*?"?note"?\s*[:=]\s*"([^"]*)")?/i);
        if (m) {
          console.log("report written as text:", m[1]);
          this.applyReport({ event: m[1].toLowerCase(), note: m[2] || "" });
        }
      }

      this.say("", true);
      if (spoken.trim()) this.addLine("kev", spoken.trim());
      this.push();

      if (this.solved && !this.over) this.finish(true, spoken);
      else this.armNudge(spoken);
    } catch (err) {
      if (ctrl.signal.aborted) return;
      console.log("turn failed", String(err));
      const sorry = "Sorry, sorry, the line crackled. Can you say that again?";
      this.say(sorry, true);
      this.armNudge(sorry);
    } finally {
      if (this.inflight === cur) this.inflight = null;
    }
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
    const text = String(note || "").slice(0, 80);
    if (event === "mistake") {
      this.mistakes += 1;
      this.uptime = Math.max(0, this.uptime - MISTAKE_COST);
      this.events.push({ kind: "mistake", text, t: this.elapsed() });
    } else if (event === "progress" || event === "solved") {
      this.progress = Math.min(this.incident.fix.length, this.progress + 1);
      this.uptime = Math.min(100, this.uptime + PROGRESS_BONUS);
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
      this.respond(
        "(The caller has been silent for a while. Stay in character: check they are still there, or mention that something is getting worse. One or two sentences. Do not give away the fix.)"
      );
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

function soundsLikeInstruction(text) {
  const t = String(text || "").trim().toLowerCase();
  if (!t || t.split(/\s+/).length <= 2) return false;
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
