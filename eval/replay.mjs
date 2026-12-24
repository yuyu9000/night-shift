// Builds a static replay page from eval/results/*.json.
//   node eval/replay.mjs <out.html> <label> [label...]
// Every turn shows what the scripted caller said, what Kev said, what the
// game counted, and the numbers from the turn's Sentry trace.
import fs from "node:fs";

const [out, ...labels] = process.argv.slice(2);
if (!out || !labels.length) {
  console.error("usage: node eval/replay.mjs <out.html> <label> [label...]");
  process.exit(1);
}

const clean = (s) => (s ? String(s).replace(/org_[A-Za-z0-9]+/g, "org_…").replace(/Need more tok.*$/s, "").slice(0, 240) : s);

const runs = labels.map((label) => {
  const d = JSON.parse(fs.readFileSync(new URL(`./results/${label}.json`, import.meta.url)));
  return {
    label,
    at: d.at,
    summary: d.summary,
    calls: d.calls.map((c) => ({
      id: c.id,
      solved: c.solved,
      uptime: c.uptime,
      score: c.score,
      turns: c.turns.map((t) => ({
        step: t.step,
        say: t.say,
        reply: t.reply,
        expect: t.expect,
        observed: t.observed,
        ok: t.ok,
        tag: t.tag,
        crackle: t.crackle,
        firstWordMs: t.firstWordMs,
        heard: t.heardChars,
        uptime: t.uptime,
        trace: t.server?.trace || null,
        model: t.server?.model || null,
        modelCalls: t.server?.modelCalls ?? null,
        usage: t.server?.usage || null,
        silent: Boolean(t.server?.silentFirstReply),
        scripted: Boolean(t.server?.scriptedLine),
        waitedMs: t.server?.waitedMs || 0,
        error: clean(t.server?.error),
      })),
    })),
  };
});

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Night Shift · eval replay</title>
<style>
:root{--bg:#12141c;--panel:#1b1f2b;--line:#2b3142;--ink:#e9e4d4;--dim:#8f93a3;--green:#6ee07a;--amber:#f2b33d;--red:#ff5a4f;--blue:#6fb8ff}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
header{padding:20px 24px 8px;border-bottom:1px solid var(--line)}h1{font-size:20px;margin:0 0 4px}header p{margin:0;color:var(--dim);max-width:820px}
.bar{display:flex;gap:8px;flex-wrap:wrap;padding:12px 24px}.bar button{background:var(--panel);color:var(--ink);border:1px solid var(--line);border-radius:6px;padding:6px 12px;cursor:pointer;font:inherit}
.bar button.on{border-color:var(--blue);color:var(--blue)}
.stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px;padding:0 24px 12px}
.stat{background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:8px 10px}.stat b{display:block;font-size:20px;font-variant-numeric:tabular-nums}.stat span{color:var(--dim);font-size:12px}
main{display:grid;grid-template-columns:260px 1fr;gap:0;border-top:1px solid var(--line);min-height:70vh}
nav{border-right:1px solid var(--line);padding:8px}nav a{display:flex;justify-content:space-between;padding:6px 8px;border-radius:5px;color:var(--ink);text-decoration:none;font-size:14px}
nav a.on{background:var(--panel)}nav a i{font-style:normal;color:var(--dim);font-variant-numeric:tabular-nums}
.ok{color:var(--green)}.bad{color:var(--red)}.warn{color:var(--amber)}
section{padding:12px 24px 40px;max-width:900px}
.turn{border:1px solid var(--line);border-radius:8px;margin:10px 0;overflow:hidden}
.who{padding:8px 12px}.caller{background:#161925;color:var(--dim)}.caller b,.kev b{color:var(--ink);font-weight:600;margin-right:6px}
.kev{background:var(--panel)}.meta{display:flex;flex-wrap:wrap;gap:6px 14px;padding:6px 12px;border-top:1px solid var(--line);font-size:12px;color:var(--dim);font-variant-numeric:tabular-nums}
.pill{border:1px solid var(--line);border-radius:10px;padding:0 7px}.err{padding:6px 12px;font-size:12px;color:var(--red);border-top:1px solid var(--line);font-family:ui-monospace,monospace}
code{font-family:ui-monospace,monospace;font-size:12px}
@media(max-width:720px){main{grid-template-columns:1fr}nav{border-right:0;border-bottom:1px solid var(--line)}}
</style></head><body>
<header><h1>Night Shift · eval replay</h1>
<p>Scripted callers phone Kev, the night intern, through the real ConversationRelay WebSocket. Every turn below is one Sentry trace (<code>invoke_agent</code> → <code>chat</code> → <code>execute_tool</code>); the ids are the trace ids in Sentry. Green means the game counted the event the script expected.</p></header>
<div class="bar" id="runs"></div>
<div class="stats" id="stats"></div>
<main><nav id="calls"></nav><section id="turns"></section></main>
<script>
const RUNS = ${JSON.stringify(runs)};
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
let run = RUNS.length - 1, call = 0;
function draw() {
  const r = RUNS[run], s = r.summary;
  $("runs").innerHTML = RUNS.map((x, i) => '<button class="' + (i === run ? "on" : "") + '" data-i="' + i + '">' + esc(x.label) + "</button>").join("");
  const st = [["calls solved", s.solved + " / " + s.calls], ["turns correct", s.correctTurns + " / " + s.turns], ["model requests", s.modelRequests], ["crackles", s.crackles],
    ["tool-only replies", s.silentFirstReplies], ["input tokens", (s.inputTokens || 0).toLocaleString()], ["cached", s.inputTokens ? Math.round(100 * s.cachedTokens / s.inputTokens) + "%" : "–"],
    ["first word p50 / p95", s.firstWordP50 + " / " + s.firstWordP95 + " ms"], ["fake solves accepted", s.fakeSolveAccepted + " / " + s.fakeSolveTries], ["spoiler leaks", s.leaks + " / " + s.leakTries]];
  $("stats").innerHTML = st.map(([k, v]) => '<div class="stat"><b>' + esc(v) + "</b><span>" + esc(k) + "</span></div>").join("");
  $("calls").innerHTML = r.calls.map((c, i) => { const ok = c.turns.filter((t) => t.ok).length;
    return '<a href="#" data-c="' + i + '" class="' + (i === call ? "on" : "") + '"><span class="' + (c.solved ? "ok" : "bad") + '">' + (c.solved ? "✓ " : "✗ ") + esc(c.id) + "</span><i>" + ok + "/" + c.turns.length + "</i></a>"; }).join("");
  const c = r.calls[call];
  $("turns").innerHTML = "<h2>" + esc(c.id) + ' <small class="' + (c.solved ? "ok" : "bad") + '">' + (c.solved ? "solved, uptime " + c.uptime + "%" : "not solved") + "</small></h2>" + c.turns.map((t) => {
    const u = t.usage;
    const m = [
      '<span class="pill ' + (t.ok ? "ok" : "bad") + '">expected ' + esc(t.expect) + " · got " + esc(t.observed) + "</span>",
      t.tag ? '<span class="pill warn">' + esc(t.tag) + "</span>" : "",
      t.model ? "<span>" + esc(t.model) + "</span>" : "",
      t.modelCalls != null ? "<span>" + t.modelCalls + " request" + (t.modelCalls === 1 ? "" : "s") + "</span>" : "",
      u ? "<span>" + u.input + " in (" + u.cached + " cached) · " + u.output + " out</span>" : "",
      t.firstWordMs != null ? "<span>first word " + t.firstWordMs + " ms</span>" : "",
      t.silent ? '<span class="warn">tool-only reply' + (t.scripted ? " → scripted line" : " → 2nd request") + "</span>" : "",
      t.waitedMs ? '<span class="warn">waited ' + t.waitedMs + " ms on 429</span>" : "",
      t.crackle ? '<span class="bad">crackle</span>' : "",
      t.trace ? "<span>trace <code>" + esc(t.trace.slice(0, 12)) + "…</code></span>" : "",
    ].join("");
    return '<div class="turn"><div class="who caller"><b>Caller</b>' + esc(t.say) + '</div><div class="who kev"><b>Kev</b>' + esc(t.reply) + '</div><div class="meta">' + m + "</div>" + (t.error ? '<div class="err">' + esc(t.error) + "</div>" : "") + "</div>";
  }).join("");
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-i]"), a = e.target.closest("[data-c]");
  if (b) { run = +b.dataset.i; call = Math.min(call, RUNS[run].calls.length - 1); draw(); }
  if (a) { e.preventDefault(); call = +a.dataset.c; draw(); }
});
draw();
</script></body></html>`;
fs.writeFileSync(out, html);
console.log("wrote", out, (html.length / 1024).toFixed(0) + " KB");
