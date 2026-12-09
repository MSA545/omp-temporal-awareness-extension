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

## Measured: cache impact (2026-12-09)

The "cached_tokens stays flat" question above was answered with a direct A/B against a local llama.cpp server (Qwen4-35B-A3B-GSQ-RCO-IQ3_S, 1 slot): 6 sequential append-only requests per arm via `/completion`, reading `timings.cache_n` from the server. OFF = plain prompt growth; ON = every user turn prefixed with the harness header format.

| req | OFF cached | ON cached | OFF prompt_ms | ON prompt_ms |
| :-- | :-- | :-- | :-- | :-- |
| 1 | 0 | 0 | 174 | 135 |
| 2 | 68 | 101 | 94 | 103 |
| 4 | 180 | 280 | 95 | 107 |
| 6 | 292 | 460 | 98 | 118 |

Identical pattern in both arms: cached tokens accumulate with the growing prefix, `prompt_ms` stays flat. If the header injection broke prefix reuse, the ON arm would show `cached=0` every request and rising `prompt_ms` — it doesn't. **Verdict: append-only injection is cache-safe; the design claim holds.**

Two honest caveats:
- Measured at the raw HTTP layer (the right layer — caching works on the token prefix, not the harness). The OMP-level `-p` mode doesn't fire the `input` event, so Layer-2 telemetry only covers interactive/RPC sessions.
- Single server, single slot, small prompts. A different backend or a much longer context could behave differently; re-measure if in doubt.
