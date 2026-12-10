# omp-temporal-awareness-extension

An experimental Oh My Pi (`omp`) extension that gives an agent a working clock, turn gaps, and tool timing stats without breaking KV-cache prefix reuse.

Most LLMs have no real feel for elapsed time during long sessions. They can't tell whether 10 seconds or 2 hours passed between turns, they lose track of how many tool retries they've burned through, and they still estimate coding work in pre-AI human timelines ("days/weeks") instead of minutes.

This is a harness-level experiment (no weight changes, no context compaction). It is opt-in by default, so installing it won't touch your normal sessions unless you turn it on.

## What it actually injects

Everything is append-only. The system prompt is never modified and earlier turns are never rewritten, so prompt caching (`llama.cpp`, ExLlamaV3, cloud prefix caches) stays intact.

1. **One-time calibration note** (hidden `custom_message`, `display: false`) sent once when enabled (and re-sent after compaction). It explains the tag format and tells the model to estimate tasks in agent execution time instead of human sprints. Turning the harness off appends a matching disabled notice so the model stops expecting tags.
2. **Per-turn header** prepended to each normal user prompt:
   ```text
   [T+12:08 | Δt=+5m13s | work=2m40s | turn=3 | clock=06:52]
   your actual prompt here
   ```
   Slash commands (`/temporal ...`, etc.) and already-tagged prompts are skipped.
3. **Periodic anchor** (hidden `custom_message`, every 6 turns by default, toggleable) appended after `agent_end` to counter attention dilution in long contexts:
   ```text
   [TEMPORAL ANCHOR #2 | turn=12 | session_elapsed=18m40s | clock=07:10]
  tools_total=19 (avg=1.4s, slowest=bash 9.2s, errors=2, streak=1) | recent: read(4ms), edit(11ms), bash(3.8s)
   ```
4. **Tool timing & status bar** (`⏱ T+12:08 · t3 · 9 tools · A:6`). Every tool call is timed (`tool_execution_start`/`tool_call` to `tool_result`/`tool_execution_end`, deduped by `toolCallId`) and logged locally without adding per-tool tokens to the prompt.
5. **Task timer (opt-in)** — with `/temporal task on`, anchors carry a `TASK: <name> | elapsed=... | phase=i/n | in_progress="..."` line fed by a shadow parse of `todo` tool calls. Raw todo inputs are logged read-only to `temporal-harness/todo-shadow.jsonl`; nothing is injected per todo call.

Subagents (`agentKind === "sub"` or child sessions with `parentSession`) are ignored so delegated tasks aren't polluted.

## Install / try it

Clone the repo first:

```bash
git clone https://github.com/MSA545/omp-temporal-awareness-extension.git
```

Then pick whichever fits:

**Run once without installing:**
```bash
omp -e ./omp-temporal-awareness-extension --temporal
```

**Link as a local package:**
```bash
omp install ./omp-temporal-awareness-extension
```

**Or copy the single file directly** into your OMP extensions folder:
- Default: `~/.omp/agent/extensions/temporal-harness.ts`
- Custom dir: `$PI_CODING_AGENT_DIR/extensions/temporal-harness.ts`

Since it's opt-in, start a session with `omp --temporal` or run `/temporal on` inside an active session.

Pick ONE install method only — using `-e ./folder` AND copying the file into extensions at the same time loads the extension twice (doubled calibration/anchor injection).

## Commands & flags

| Command / Flag | What it does |
| :--- | :--- |
| `omp --temporal` | Start the session with the harness enabled |
| `/temporal on` / `off` | Toggle on or off (saved in session state) |
| `/temporal status` | Show current state, elapsed time, turns, tool avg, and trace path |
| `/temporal anchor now` | Inject a `[TEMPORAL ANCHOR]` right away |
| `/temporal anchor on` / `off` | Enable or disable periodic anchors (useful for ablation) |
| `/temporal interval <1..100>` | Set periodic anchor interval in turns (default `6`) |
| `/temporal reset` | Reset counters for the current session |
| `/temporal task [on\|off]` | Toggle the task-timer `TASK:` line in anchors (default off) |

Traces are appended as JSONL to:
- `$PI_CODING_AGENT_DIR/temporal-harness/traces.jsonl` (if `PI_CODING_AGENT_DIR` is set)
- `~/.omp/agent/temporal-harness/traces.jsonl` (otherwise)

## Testing it honestly

This is a POC, not a proven win. If you're trying it out, compare it against normal sessions (harness off) on comparable long tasks (15+ turns or 30k+ tokens) and watch for actual differences:
- Does it catch stale state after a long `Δt` gap instead of assuming old outputs are still valid?
- Does it stop spinning in retry loops earlier?
- Are duration estimates grounded in minutes/steps instead of days/weeks?
- Does `cached_tokens` / prompt-eval latency stay flat across turns?

"No noticeable difference" is a valid result too.

## Measured: cache impact

The "cached_tokens stays flat" question above was answered with a direct A/B measurement against a local llama.cpp server (Qwen4-35B-A3B-GSQ-RCO-IQ3_S, 1 slot). This section documents exactly how it was measured, so you can repeat or challenge it.

### Metrics used

All metrics come from the server's own `timings` block in each `/completion` response — no client-side estimation:

| Metric | Meaning | What it tells us |
| :-- | :-- | :-- |
| `timings.cache_n` | tokens served from the existing prefix cache | the health signal: high + growing = prefix reuse intact |
| `timings.prompt_n` | tokens actually re-evaluated this request | the cost signal: should be only the newly appended tail |
| `timings.prompt_ms` | wall time of prompt evaluation | latency confirmation of the two above |

### How it was measured

1. Two arms, 6 sequential requests each, one after the other (never parallel — the server has 1 slot, and parallel requests would poison the timing).
2. Each request's prompt = a static base preamble + turn pairs (User/Assistant lines), growing by one pair per request — exactly how a real session's context grows.
3. **OFF arm**: plain turn text. **ON arm**: every User line prefixed with the harness header format (`[T+... | Δt=... | work=... | turn=N | clock=...]`), each header a fixed string frozen at "injection time" — mirroring how the real extension injects once and never rewrites earlier turns.
4. Generation isolated: `n_predict=1`, `temperature=0`, so measured time is prompt-eval only, not decoding.
5. Per request, read `cache_n` / `prompt_n` / `prompt_ms` straight from the response JSON.

### Results

| req | OFF cached | ON cached | OFF prompt_ms | ON prompt_ms |
| :-- | :-- | :-- | :-- | :-- |
| 1 | 0 | 0 | 174 | 135 |
| 2 | 68 | 101 | 94 | 103 |
| 4 | 180 | 280 | 95 | 107 |
| 6 | 292 | 460 | 98 | 118 |

### How to read it (the failure case)

Request 1 has `cache_n=0` in both arms — nothing cached yet, expected. From request 2 on, `cache_n` must accumulate with the growing prefix: request k reuses everything the server already holds and only evaluates the new tail. If header injection broke prefix reuse, the ON arm would show `cache_n=0` on every request and `prompt_ms` climbing with context length. It doesn't — both arms track each other within noise.

**Verdict: append-only injection is cache-safe; the design claim holds.**

### Caveats

- Measured at the raw HTTP layer (the right layer — caching works on the token prefix, not the harness). The OMP-level `-p` mode doesn't fire the `input` event, so Layer-2 telemetry only covers interactive/RPC sessions.
- Single server, single slot, small prompts. A different backend or a much longer context could behave differently; re-measure if in doubt.
- The raw-layer A/B above uses plain prompts: it does not carry `CALIBRATION_BLOCK` or `[TEMPORAL ANCHOR]` payloads. The stronger evidence layer is server-side cache similarity (`f_sim`) on real temporal-ON OMP sessions; cite that for production claims. Re-run this A/B only with a live local server.

---

Licensed under the MIT license — see `package.json`.
