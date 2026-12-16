// Pretends to be Twilio ConversationRelay plus a dashboard viewer.
import WebSocket from "ws";
const base = process.argv[2] || "http://127.0.0.1:8787";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tw = await fetch(base + "/twiml", { method: "POST", body: new URLSearchParams({ From: "+15551234567", To: "+15550000000", CallSid: "CA1" }) });
console.log("TWIML", tw.status, (await tw.text()).slice(0, 400));

const live = new WebSocket(base.replace("http", "ws") + "/live");
let lastLive;
live.on("message", (d) => { lastLive = JSON.parse(d); if (lastLive.type !== "call") console.log("LIVE", lastLive.type, JSON.stringify(lastLive).slice(0, 160)); });

const ws = new WebSocket(base.replace("http", "ws") + "/relay?k=test");
let spoken = "";
ws.on("message", (d) => {
  const m = JSON.parse(d);
  if (m.type === "text") { spoken += m.token; if (m.last) { console.log("KEV:", spoken.trim()); spoken = ""; } }
  else console.log("CTRL", JSON.stringify(m));
});
ws.on("close", () => console.log("relay closed"));
await new Promise((r) => ws.on("open", r));
ws.send(JSON.stringify({ type: "setup", callSid: "CA1", from: "+15551234567", customParameters: { from: "+15551234567" } }));
await sleep(800);
const say = async (t) => { console.log("YOU:", t); ws.send(JSON.stringify({ type: "prompt", voicePrompt: t, lang: "en-US", last: true })); await sleep(1500); };
await say("What do you see?");
await say("Try to reboot the servers");
// interrupt mid-answer
ws.send(JSON.stringify({ type: "prompt", voicePrompt: "Unplug the polisher", lang: "en-US", last: true }));
await sleep(40);
ws.send(JSON.stringify({ type: "interrupt", utteranceUntilInterrupt: "Unplugged", durationUntilInterruptMs: 300 }));
await sleep(1000);
await say("Now plug the AC back in");
await sleep(9000);
console.log("LAST LIVE", JSON.stringify(lastLive).slice(0, 900));
const board = await (await fetch(base + "/api/board")).json();
console.log("BOARD", JSON.stringify(board));
process.exit(0);
