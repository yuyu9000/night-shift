# Night Shift

**Call a phone number. Kev, the night intern, picks up. Something in the server room is broken, and you're the engineer on call.**

Night Shift is a voice-first NPC game for the Twilio Voice AI Hackathon (Track 2). There is no app to install. You play it entirely by talking on a real phone call. Kev can only see, hear and touch what's in the room. You ask questions, give orders, and talk him through the fix before uptime drains to zero.

- 8 hand-written emergencies: an overheating rack, the office cat lying on the core switch, a console typing by itself, a disk full of debug logs, a test page in production, a power cut with a stubborn generator, a runaway 3 AM backup script, and a fan screaming in rack 5.
- Every emergency has hidden clues that Kev mentions only if you ask the right question, and plausible wrong moves that make things worse.
- Uptime drains every 2.5 seconds. Each fix step adds 5%. Each wrong move costs 15%.
- Interrupt Kev whenever you want. He stops, and he remembers only the part you actually heard.
- A live page shows the server room camera, the uptime bar, the incident log and a leaderboard while you're on the call.

## How Twilio is used

| Piece | What it does |
| --- | --- |
| **Twilio phone number** | The game's front door. Its voice webhook points at `/twiml`. |
| **ConversationRelay** | Handles speech-to-text, text-to-speech and barge-in, and streams the conversation over a WebSocket. We stream Kev's reply token by token, so he starts talking before the model has finished writing. |
| **`interrupt` events** | When the caller cuts in, we stop the model mid-sentence and trim Kev's memory to `utteranceUntilInterrupt`. |
| **`<Parameter>`** | Passes the caller's number into the session for per-caller limits and the masked leaderboard name. |
| **`end` message** | Hangs up cleanly after Kev's goodbye line. |
| **Request signing** | `X-Twilio-Signature` is checked on every webhook (`src/sig.js`, tested against Twilio's documented example). |

## Architecture

```mermaid
flowchart LR
  P[Caller's phone] -- PSTN --> T[Twilio number]
  T -- voice webhook --> W[Cloudflare Worker /twiml]
  W -- TwiML Connect + ConversationRelay --> T
  T <-- WebSocket: prompt / interrupt / text tokens --> H[Durable Object 'Hub': game state, timer, score]
  H -- streaming chat + report tool --> L[LLM, any OpenAI-compatible API]
  H -- WebSocket /live --> B[Live dashboard in the browser]
```

1. A call hits `/twiml`. The Worker checks the Twilio signature and the daily call limits, then returns `<Connect><ConversationRelay>`.
2. ConversationRelay opens `/relay`. A Durable Object picks an emergency (never the same one twice in a row) and Kev speaks his opening line straight away.
3. Every caller utterance (`prompt`) goes to the model together with the secret incident card. The model plays Kev and calls a single `report` tool (`progress`, `mistake` or `solved`) when the caller makes a fix step or a wrong move. Game rules such as uptime, score and the end of the game live in code, not in the prompt, so the model can't be talked into "you win".
4. If the caller goes quiet, Kev nudges them (up to three times). If uptime hits zero, Kev delivers a scripted line and the call ends.

## Run it yourself

Requirements: Node 20+, a Cloudflare account (the free plan is enough), a Twilio account with a voice number, and an API key for any OpenAI-compatible LLM. The defaults use Groq.

```bash
npm install
npx wrangler secret put LLM_API_KEY        # e.g. your Groq key
npx wrangler secret put RELAY_SECRET       # any long random string
npx wrangler secret put TWILIO_AUTH_TOKEN  # from the Twilio console
npx wrangler deploy
```

Then in the Twilio console, set your number's **A call comes in** webhook to `https://<your-worker>.workers.dev/twiml` (HTTP POST). Set `PUBLIC_NUMBER` in `wrangler.toml` so the dashboard shows it.

Settings live in `wrangler.toml`: `LLM_BASE_URL`, `LLM_MODEL`, `LLM_FALLBACK_MODEL` (used automatically when the first model returns an error or a 429), `LLM_REASONING_EFFORT` and `LLM_MAX_TOKENS` (for reasoning models such as `openai/gpt-oss-120b`), `MAX_CALLS_PER_DAY`, `MAX_CALLS_PER_CALLER_PER_DAY`, `MAX_CALL_SECONDS`, `LIVE_TRANSCRIPT`, plus optional `TTS_PROVIDER` and `TTS_VOICE`.

### Local test without a phone

```bash
npm run mock-llm &          # fake streaming LLM on :8799
echo 'LLM_API_KEY=test
RELAY_SECRET=test
LLM_BASE_URL=http://127.0.0.1:8799/v1' > .dev.vars
npm run dev &               # Worker on :8787
npm run sim                 # pretends to be ConversationRelay, prints the whole call
npm test                    # Twilio signature check
```

## Privacy

Calls are not recorded. The live page shows the current call's transcript, which you can turn off with `LIVE_TRANSCRIPT = "off"`. The leaderboard shows only the last two digits of the caller's number.

## Built with AI

Kev is an AI character, and a large part of this project's code was written with the help of Claude (Anthropic). The emergencies, the game design and the testing were directed by the author.

## License

MIT, © 2026 Yuyu Studio
