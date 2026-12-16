import WebSocket from "ws";
const ws = new WebSocket("ws://127.0.0.1:8787/relay?k=test");
let sp="";
ws.on("message", (d) => { const m = JSON.parse(d); if (m.type==="text"){sp+=m.token; if(m.last){console.log(new Date().toISOString().slice(17,23),"KEV:",sp.trim()); sp="";}} else console.log("CTRL",d.toString()); });
ws.on("open", () => ws.send(JSON.stringify({ type: "setup", from: "+15559876543" })));
setTimeout(()=>process.exit(0), 40000);
