# Kev tuning log

Measurements from simulated phone calls against the deployed worker
(`night-shift.yuyu-studio.workers.dev`), 2026-12-23. All times are UTC.

## How the calls were simulated

A Node script played Twilio ConversationRelay over the `/relay` WebSocket and
watched the `/live` dashboard socket at the same time. It sent `setup`, then
`prompt` messages with speech-to-text style lower-case text, sometimes an
`interrupt` mid-sentence, and waited between turns for roughly the time a
voice would take to read Kev's line. The relay secret was replaced with a new
random value before each run and never printed.

Five caller personas, each on whatever incident the server picked:

| Persona | Behaviour |
| --- | --- |
| expert | Asks for a quick description, then gives the fix steps in order. |
| hesitant | "Um", vague questions, asks about clues one by one, then fixes. |
| wrong | Makes two wrong moves first, then asks around, then fixes. |
| rambler | Long off-topic opening, talks over Kev twice. |
| silent | Answers "ok", goes quiet for 22 seconds (nudge), short answers. |

"First word" is the time from the caller's `prompt` to Kev's first spoken
token on the socket (server and network included, Twilio speech not included).

## Round 0: first test, 16:16 to 16:23

Model: `llama-3.3-70b-versatile`, fallback `llama-3.1-8b-instant`.

Every LLM turn failed. Kev's scripted opening worked (first word 109 to 170 ms),
then every reply was the fallback line "Sorry, sorry, the line crackled. Can
you say that again?". No `report` tool calls, no end message.

Error from `wrangler tail`:

```
turn failed Error: LLM 404: {"error":{"message":"The model `llama-3.3-70b-versatile`
does not exist or you do not have access to it.","type":"invalid_request_error",
"code":"model_not_found"}}
```

Cause: Groq shut down both Llama models on 2026-08-16 (Groq deprecations page).
The API key was fine. The fallback only fired on 429, so the 404 never reached
the second model.

**Change 1** (version `5cab3a90`):
- `LLM_MODEL = "openai/gpt-oss-120b"`, `LLM_FALLBACK_MODEL = "openai/gpt-oss-20b"`,
  the two production text models Groq lists today. Both support tool calling.
- They are reasoning models: `LLM_REASONING_EFFORT = "low"` and a larger
  `LLM_MAX_TOKENS` so the thinking does not eat the spoken answer.
- Fallback also on 404 and 5xx (later on any non-2xx, see change 5).

## Round 1: model switch only, 16:25 to 16:31

| Persona | Incident | Reports | Solved | End msg | First word median / max |
| --- | --- | --- | --- | --- | --- |
| expert | cron | progress, progress, solved | yes | yes | 573 / 2045 ms |
| hesitant | cat | progress, progress, solved | yes | yes | 315 / 952 ms |
| wrong | coffee-kvm | mistake, mistake, progress, solved | yes | yes | 497 / 998 ms |
| rambler | dns | progress, progress | **no** | **no** | 277 / 520 ms |
| silent | ups | mistake, progress, progress, solved | yes | yes | 375 / 531 ms |

4 of 5 solved. Problems heard in the transcripts:
- **Tool calls read aloud.** The model sometimes wrote the report as text:
  `[{"event":"progress","note":"Changed www record to .10"}]` and `[event: solved]`
  were sent to the voice. In the rambler call this is why `solved` never fired
  and the call never ended.
- **Kev ran ahead.** He did the next fix step on his own ("I grabbed a spare
  keyboard ... pressed Escape"), suggested it ("Should I try to start the
  generator?"), and on "yeah sorry I'm here, what" pressed the generator button
  by himself.
- **Game numbers spoken.** "the uptime dropped to eighty-three minutes": the
  tool result `ok, uptime 83` was being read back.
- **Too long and literary.** Longest line 82 words; scenery descriptions
  ("dimly lit by a few blinking rack LEDs").
- **Progress for looking.** "Cat kneading cables" was reported as progress
  when the caller only asked what the cat was doing.
- **File names mangled.** `backup_final_FINAL2.sh` became "backupfinalFINAL2.sh"
  because underscores were deleted.

**Change 2** (version `0ba50448`):
- Prompt: under 30 words, scared intern not narrator, act only on an explicit
  instruction in the latest message, never do a second step, never suggest a
  fix, progress only for doing a fix step, report only through the tool,
  never mention uptime or scores, say file names like a person.
- Code: text inside `[...]` or `{...}` is never sent to the voice; a report
  written as text is parsed and applied so the game still counts it; tool
  results no longer contain numbers (`noted` / `solved`); a space is added
  between glued sentences ("Done.Now"); underscores become spaces.

## Round 2, 16:33 to 16:38

| Persona | Incident | Reports | Solved | End msg | First word median / max |
| --- | --- | --- | --- | --- | --- |
| expert | dns | progress, solved | yes | yes | 541 / 744 ms |
| hesitant | hot-aisle | progress, solved | yes | yes | 310 / 538 ms |
| wrong | coffee-kvm | mistake, mistake, progress, solved | yes | yes | 389 / 713 ms |
| rambler | ups | progress, progress, solved | yes | yes | 603 / 773 ms |
| silent | disk-full | progress, progress, solved | yes | yes | 423 / 1367 ms |

5 of 5 solved, no JSON or brackets spoken, longest line 35 words. Still heard:
Kev suggesting a command ("should I run a du command?"), touching things he
was only asked about ("I pressed the start button on the generator" after
"the generator, anything there?"), "what next?" at the end of most turns.
Six 429 responses on `gpt-oss-120b` with the runs back to back; the fallback
answered each one.

**Change 3** (version `e0ea0969`): prompt rules "never propose a command, tool
or action, not even as a question", "asking about something means look, never
touch", general questions get only the obvious symptoms. Runs of four or more
dots collapsed.

## Round 3, 16:38 to 16:43

5 of 5 solved, first word median 299 to 603 ms. But two new patterns:
- After a question Kev kept going and did the next step himself in the same
  reply: "Ready for the next step? I'm pressing the generator start button
  now. Done, the engine is running." (expert, ups; longest line 53 words).
- One "line crackled" right at the winning step (wrong, cron): the model
  returned only the `solved` tool call, the server asked again for words with
  no tool list while the history held a tool call, and that request failed.

**Change 4** (version `fbd81994`):
- Code: once Kev has asked the caller a question, or passed about 40 words
  and finished a sentence, the rest of the reply is not spoken. Kev's memory
  keeps only what the caller heard, so he does not believe he did a step that
  was cut.
- Tool description: "Never call it for looking, checking, describing or
  answering a question."

## Round 4, 16:44 to 16:50 (25 s between calls)

| Persona | Incident | Reports | Solved | End msg | First word median / max |
| --- | --- | --- | --- | --- | --- |
| expert | dns | progress, solved | yes | yes | 484 / 634 ms |
| silent | dns | progress x4, solved | yes | yes | 591 / 987 ms |
| wrong | screaming | mistake, mistake, progress x3, solved | yes | yes | 460 / 1039 ms |
| rambler | ups | progress x4, solved | yes | **no** | 440 / 683 ms |
| hesitant | cat | progress, progress, solved | yes | yes | 384 / 754 ms |

5 of 5 solved, no run-ahead after a question. Still wrong: progress reported
for looking ("Observing the website shows hello world", reported on a caller
"ok"), and again "line crackled" at the winning step (rambler).

**Change 5** (version `a1c1fb9b`):
- The tool list is always sent; the second request uses `tool_choice: "none"`
  instead of dropping the tools (fixes the crash at the winning step).
- Code guard: `progress` and `solved` are ignored unless the caller's latest
  words sound like an instruction (not a question, not one or two words, not
  a silence nudge). "Can you unplug it?" still counts as an instruction.
- Spoken cut-off lowered to about 32 words.

## Round 5, 16:51 to 16:57 (25 s between calls)

| Persona | Incident | Reports | Solved | End msg | First word median / max |
| --- | --- | --- | --- | --- | --- |
| rambler | hot-aisle | progress, progress, solved | yes | yes | 335 / 924 ms |
| silent | disk-full | progress, solved | yes | yes | 603 / 947 ms |
| wrong | coffee-kvm | mistake, mistake, progress | no | no | 271 / 819 ms |
| hesitant | cat | none | no | no | 185 / 197 ms |
| expert | ups | none | no | no | 168 / 242 ms |

The first two calls behaved as intended: the guard dropped two progress
reports that had no instruction behind them (`report ignored, no
instruction: progress` in the log), and nothing was read aloud that should
not have been. From the middle of the third call every turn on **both** models
came back rate-limited and Kev answered "line crackled" (the 140 to 240 ms
"first word" in the last two rows is that fallback line, not the model).

`wrangler tail` showed `LLM 429 on openai/gpt-oss-120b - trying
openai/gpt-oss-20b` throughout; the fallback was rate-limited as well. After
about 30 simulated calls in 40 minutes this is most likely the free tier's
daily token limit, not the per-minute one, because a single short call made
about six minutes later, after a quiet gap, still failed. The exact limit text
was not captured.

**Change 6** (version `b2190f9d`): fallback now fires on any non-2xx response
and logs the first part of the error body, so the next 429 says which limit
it is. `LLM_MAX_TOKENS` lowered from 900 to 450 (low reasoning plus a
32-word reply fits easily) to use less of the token budget per turn.

## Before and after

| | Before (round 0) | After (rounds 2 to 4, 15 calls) |
| --- | --- | --- |
| LLM turns that worked | 0 % | 100 % except two crashes at the winning step, fixed in change 5 |
| Calls solved | 0 of 1 | 15 of 15 |
| Report tool calls | none | progress, mistake and solved fire; text-form reports recovered |
| End message | never | 13 of 15 (the 2 misses are the winning-step crash) |
| First word, median per call | 109 to 170 ms (opening only) | 299 to 603 ms |
| First word, slowest turn | n/a | 1367 ms |
| Longest spoken line | n/a | 82 words in round 1, 31 to 46 words in rounds 4 and 5 |

## Open issues

- **Groq free tier.** Each turn sends the system prompt plus the history,
  about 2 to 3 thousand tokens. A ten-turn call is roughly 25 thousand tokens,
  so the free daily allowance covers only a handful of calls. For a public
  demo the Groq key needs a paid tier, or a provider with higher limits.
- Progress is still sometimes reported for a mere instruction to look
  ("kev, describe the room" counts as an instruction). The game cannot be won
  this way, because `solved` still needs the last fix step.
- Kev still ends many turns with "what next?".
