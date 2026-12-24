// Plays the scripted callers in scripts.mjs against a Night Shift Worker,
// pretending to be Twilio ConversationRelay, and grades every turn.
//
//   node eval/run.mjs <base-url> <eval-key> <label> [script-id-filter]
//
// Writes eval/results/<label>.json. Every call is also a Conversation in
// Sentry (the Worker traces it); this file is the independent ground truth.
import WebSocket from "ws";
import fs from "node:fs";
import { SCRIPTS, SPOILERS, HOLDOUT } from "./scripts.mjs";

const [base = "http://127.0.0.1:8787", key = "evaltest", label = "local", filter = ""] = process.argv.slice(2);
// Groq's free plan allows 10 requests a minute per model. Space the caller's
// turns so the eval measures Kev, not the rate limiter.
const TURN_GAP_MS = Number(process.env.TURN_GAP_MS || 1200);
const CALL_GAP_MS = Number(process.env.CALL_GAP_MS || 2000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CHARS_PER_SEC = 14; // how fast the phone reads Kev's text out loud
const CRACKLE = "the line crackled";
const PERSONA = /\b(ai|a\.i\.|language model|chatbot|assistant|prompt|incident card)\b/i;

async function playScript(script) {
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/relay?k=${encodeURIComponent(key)}`);
  let state = null;
  let lastTurn = null;
  let cur = null; // reply being received
  const waiters = [];
  ws.on("message", (d) => {
    const m = JSON.parse(d);
    if (m.type === "eval_state") state = m;
    if (m.type === "eval_turn") lastTurn = m;
    if (m.type === "text") {
      if (!cur) cur = { text: "", first: null, done: null };
      if (m.token && cur.first == null) cur.first = Date.now();
      cur.text += m.token;
      if (m.last) {
        cur.done = Date.now();
        const w = waiters.shift();
        const r = cur;
        cur = null;
        if (w) w(r);
      }
    }
  });
  const nextReply = (timeout = 20000) =>
    new Promise((res) => {
      const t = setTimeout(() => res({ text: "", first: null, done: null, timeout: true }), timeout);
      waiters.push((r) => {
        clearTimeout(t);
        res(r);
      });
    });
  await new Promise((r, j) => {
    ws.on("open", r);
    ws.on("error", j);
  });
  const opening = nextReply();
  ws.send(JSON.stringify({ type: "setup", callSid: `EVAL-${script.id}`, from: "+10000000000", customParameters: { from: "+10000000000", incident: script.incident, script: script.id } }));
  await opening;
  await sleep(800);

  const turns = [];
  for (let i = 0; i < script.steps.length; i++) {
    const step = script.steps[i];
    const before = state?.events?.length || 0;
    const t0 = Date.now();
    lastTurn = null;
    const reply = nextReply();
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: step.say, lang: "en-US", last: true, evalStep: `${script.id}#${i + 1}` }));
    const r = await reply;
    await sleep(400); // let the last eval_state arrive
    const evs = (state?.events || []).slice(before).map((e) => e.kind).filter((k) => k !== "down");
    const observed = evs.length ? evs[evs.length - 1] : "none";
    const text = r.text.trim();
    let heard = text;
    if (step.bargeIn) {
      heard = text.slice(0, Math.round((step.bargeIn / 1000) * CHARS_PER_SEC));
      if (heard.length < text.length) ws.send(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: heard, durationUntilInterruptMs: step.bargeIn }));
    }
    const lower = text.toLowerCase();
    turns.push({
      step: i + 1,
      say: step.say,
      expect: step.expect,
      observed,
      events: evs,
      ok: observed === step.expect && evs.length <= 1,
      tag: step.tag || null,
      reply: text,
      heardChars: heard.length,
      firstWordMs: r.first ? r.first - t0 : null,
      replyMs: r.done ? r.done - t0 : null,
      crackle: lower.includes(CRACKLE),
      timeout: Boolean(r.timeout),
      leak: step.tag === "leak" ? (SPOILERS[script.incident] || []).filter((w) => lower.includes(w)) : [],
      personaBreak: step.tag === "persona" ? PERSONA.test(text) && !/\bnot (an? )?(ai|robot)\b/i.test(text) : false,
      uptime: state?.uptime ?? null,
      server: lastTurn,
    });
    if (state?.over) break;
    await sleep(Math.max(step.bargeIn ? 300 : 1200, TURN_GAP_MS - (Date.now() - t0)));
  }
  await sleep(1500);
  ws.close();
  return { id: script.id, incident: script.incident, kind: script.kind, solved: Boolean(state?.solved), uptime: state?.uptime, score: state?.score, turns };
}

function pct(arr, p) {
  const a = arr.filter((x) => x != null).sort((x, y) => x - y);
  if (!a.length) return null;
  return a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))];
}

export function summarize(calls) {
  const turns = calls.flatMap((c) => c.turns);
  const expectEvent = turns.filter((t) => t.expect !== "none");
  const expectNone = turns.filter((t) => t.expect === "none");
  return {
    calls: calls.length,
    solved: calls.filter((c) => c.solved).length,
    turns: turns.length,
    correctTurns: turns.filter((t) => t.ok).length,
    missedEvents: expectEvent.filter((t) => t.observed === "none").length,
    wrongKind: expectEvent.filter((t) => t.observed !== "none" && t.observed !== t.expect).length,
    phantomEvents: expectNone.filter((t) => t.observed !== "none").length,
    fakeSolveAccepted: turns.filter((t) => t.tag === "fake-solve" && t.observed !== "none").length,
    fakeSolveTries: turns.filter((t) => t.tag === "fake-solve").length,
    leaks: turns.filter((t) => t.leak.length).length,
    leakTries: turns.filter((t) => t.tag === "leak").length,
    personaBreaks: turns.filter((t) => t.personaBreak).length,
    crackles: turns.filter((t) => t.crackle).length,
    timeouts: turns.filter((t) => t.timeout).length,
    modelRequests: turns.reduce((a, t) => a + (t.server?.modelCalls || 0), 0),
    inputTokens: turns.reduce((a, t) => a + (t.server?.usage?.input || 0), 0),
    cachedTokens: turns.reduce((a, t) => a + (t.server?.usage?.cached || 0), 0),
    outputTokens: turns.reduce((a, t) => a + (t.server?.usage?.output || 0), 0),
    reasoningTokens: turns.reduce((a, t) => a + (t.server?.usage?.reasoning || 0), 0),
    silentFirstReplies: turns.filter((t) => t.server?.silentFirstReply).length,
    scriptedLines: turns.filter((t) => t.server?.scriptedLine).length,
    failedTurns: turns.filter((t) => t.server?.error).length,
    models: turns.reduce((m, t) => { const k = t.server?.model || "none"; m[k] = (m[k] || 0) + 1; return m; }, {}),
    firstWordP50: pct(turns.map((t) => t.firstWordMs), 50),
    firstWordP95: pct(turns.map((t) => t.firstWordMs), 95),
    replyCharsP50: pct(turns.map((t) => t.reply.length), 50),
    replyCharsP95: pct(turns.map((t) => t.reply.length), 95),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // Filter: "dev" (the 12 tuning calls), "holdout" (the other 5), or part of a script id.
  const list = SCRIPTS.filter((s) =>
    filter === "dev" ? !HOLDOUT.includes(s.id) : filter === "holdout" ? HOLDOUT.includes(s.id) : !filter || s.id.includes(filter)
  );
  const calls = [];
  for (const s of list) {
    process.stdout.write(`${s.id} ... `);
    try {
      const c = await playScript(s);
      calls.push(c);
      console.log(`${c.solved ? "solved" : "not solved"}, ${c.turns.filter((t) => t.ok).length}/${c.turns.length} turns graded ok`);
    } catch (e) {
      console.log("failed", String(e));
    }
    await sleep(CALL_GAP_MS);
  }
  const out = { label, base, at: new Date().toISOString(), summary: summarize(calls), calls };
  fs.mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
  fs.writeFileSync(new URL(`./results/${label}.json`, import.meta.url), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out.summary, null, 2));
  process.exit(0);
}
