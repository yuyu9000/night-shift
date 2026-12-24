// A tiny OpenAI-compatible streaming server for local tests.
// It replies with canned text and a report tool call based on keywords.
import http from "node:http";
const port = Number(process.argv[2] || 8799);
const seen = new Map();
http.createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  const j = JSON.parse(body);
  const last = [...j.messages].reverse().find((m) => m.role === "user" || m.role === "system");
  const said = String(last?.content || "").toLowerCase();
  // "busy" in the caller's line: the first three tries (every model in the
  // fallback list) get a per-minute 429, then it clears.
  if (said.includes("busy") && (seen.get(said) || 0) < 3) {
    seen.set(said, (seen.get(said) || 0) + 1);
    res.writeHead(429, { "content-type": "application/json", "retry-after": "2" });
    return res.end(JSON.stringify({ error: { message: "Rate limit reached on input tokens per minute (ITPM). Please try again in 2s." } }));
  }
  let text = "Okay okay, um, it's still beeping. What should I check?";
  let tool = null;
  if (said.includes("reboot")) { text = "Rebooting... oh no, it came back even hotter."; tool = { event: "mistake", note: "Rebooted hot servers" }; }
  else if (said.includes("unplug")) { text = "Unplugged it. Okay, that's done."; tool = { event: "progress", note: "Unplugged the polisher" }; }
  else if (said.includes("plug") ) { text = "It's humming again! Oh wow, it's cooling down. Thank you so much!"; tool = { event: "solved", note: "AC back on" }; }
  else if (said.includes("silent")) { text = "Hello? Are you still there? It's getting hotter."; }
  if (!j.tools) tool = null;
  // TOOL_ONLY=1 copies models that answer with the tool call and no words.
  if (tool && process.env.TOOL_ONLY === "1") text = "";
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (d) => res.write(`data: ${JSON.stringify(d)}\n\n`);
  for (const w of text.split(/(?<= )/)) { send({ choices: [{ delta: { content: w } }] }); await new Promise((r) => setTimeout(r, 15)); }
  if (tool) send({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "report", arguments: JSON.stringify(tool) } }] } }] });
  // Usage arrives in a last chunk, like OpenAI-compatible APIs with include_usage.
  const promptTokens = Math.round(JSON.stringify(j.messages).length / 4);
  send({ choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: Math.round(text.length / 4) + 20, prompt_tokens_details: { cached_tokens: Math.max(0, promptTokens - 200) }, completion_tokens_details: { reasoning_tokens: 20 } } });
  res.write("data: [DONE]\n\n"); res.end();
}).listen(port, () => console.log("mock llm on", port));
