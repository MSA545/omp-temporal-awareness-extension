// Temporal Harness POC (Layer 2: Append-Only Clock, Per-Tool Telemetry & Anti-Dilution Anchors)
// Designed for KV-cache & recurrent-state prefix stability (e.g. ExLlamaV3 / llama.cpp).
// Opt-in by default to avoid mutating unrelated sessions: enable with `/temporal on` or `--temporal`.
// Commands: /temporal [on|off|status|anchor [on|off|now]|interval <N>|reset]

import { mkdirSync, renameSync, statSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const STATUS_KEY = "temporal-harness";
const STATE_ENTRY_TYPE = "temporal-harness-state";
const CALIBRATION_MESSAGE_TYPE = "temporal-harness-calibration";
const DISABLED_MESSAGE_TYPE = "temporal-harness-disabled";
const ANCHOR_MESSAGE_TYPE = "temporal-harness-anchor";
const DEFAULT_ANCHOR_INTERVAL = 6;
const MAX_RECENT_TOOLS = 6;
const MAX_INFLIGHT_TOOLS = 128;

const CALIBRATION_BLOCK = [
  "TEMPORAL HARNESS ACTIVE (Layer 2 — Append-Only Telemetry).",
  "- Each user turn is prefixed with [T+elapsed | Δt=gap | work=prevTurn | turn=N | clock=HH:MM]. Earlier turns are immutable; do not rewrite them. Never echo [T+...] or [TEMPORAL ANCHOR ...] tags in your replies.",
  "- Periodic [TEMPORAL ANCHOR ...] messages appear between turns (every N turns or on manual trigger) summarizing session elapsed time and recent tool runtimes to counter long-context attention dilution.",
  "- AI-Era Duration Calibration: estimate tasks in actual agent execution time (seconds/minutes of tool calls & edits), NEVER pre-AI human sprint scales (days/weeks/months) unless explicitly asked for human team estimates.",
  "- Use the turn elapsed/gap headers and periodic anchor summaries to notice large Δt gaps, flag stale assumptions, and avoid multi-turn loops.",
  "- Δt is the idle gap since the previous turn ended; work= is how long the previous turn actually took (aborted if it never ended). session_elapsed in anchors is wall-clock time including idle — NOT active working time; never mimic smooth progress over an aborted or huge-gap turn.",
].join("\n");

const DISABLED_NOTICE =
  "TEMPORAL HARNESS OFF. Stop expecting new [T+...] headers or [TEMPORAL ANCHOR ...] messages for subsequent turns until re-enabled.";

interface ToolSample {
  name: string;
  durationMs: number;
  ok: boolean;
}

interface PersistedState {
  enabled: boolean;
  calibrated: boolean;
  anchorEnabled: boolean;
  anchorInterval: number;
  sessionStartMs: number;
  lastTurnMs: number | null;
  lastEndMs: number | null;
  totalErrors: number;
  errorStreak: number;
  turnCount: number;
  lastAnchorTurn: number;
  totalToolCalls: number;
  totalToolMs: number;
  timedToolCalls: number;
  slowestToolName: string | null;
  slowestToolMs: number;
  anchorCount: number;
  recentTools: ToolSample[];
}

interface SessionEntryLike {
  type?: string;
  customType?: string;
  data?: unknown;
}

interface SessionHeaderLike {
  parentSession?: unknown;
}

interface SessionManagerLike {
  sessionId?: string;
  getSessionId?: () => string | undefined;
  getHeader?: () => SessionHeaderLike | undefined;
  getEntries?: () => readonly SessionEntryLike[] | Promise<readonly SessionEntryLike[]>;
}

interface UiThemeLike {
  fg?: (color: string, text: string) => string;
}

interface UiLike {
  theme?: UiThemeLike;
  setStatus?: (key: string, value: string | undefined) => void;
  notify?: (message: string, level?: "info" | "warning" | "error") => void;
}

interface ModelLike {
  provider?: string;
  id?: string;
}

interface ExtensionContext {
  agentKind?: string;
  model?: ModelLike | string;
  sessionManager?: SessionManagerLike;
  ui?: UiLike;
}

interface InputEvent {
  text?: string;
}

interface ToolEvent {
  toolCallId?: string;
  tool_call_id?: string;
  id?: string;
  toolName?: string;
  name?: string;
  isError?: boolean;
  error?: unknown;
}

interface ModelSelectEvent {
  model?: ModelLike | string;
}

type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown;

interface ExtensionApi {
  on: (eventName: string, handler: EventHandler) => void;
  registerFlag?: (
    name: string,
    opts: { description: string; type: "boolean" | "string"; default?: boolean | string },
  ) => void;
  registerCommand?: (
    name: string,
    def: {
      description: string;
      handler: (args: string, ctx: ExtensionContext) => void | Promise<void>;
    },
  ) => void;
  getFlag?: (name: string) => unknown;
  sendMessage: (
    message: { customType: string; content: string; display?: boolean },
    options?: { triggerTurn?: boolean },
  ) => void;
  appendEntry?: (customType: string, data: unknown) => void;
}

function getTracePath(): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent");
  return join(agentDir, "temporal-harness", "traces.jsonl");
}

function formatDuration(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1000) return `${safe}ms`;
  const totalSec = safe / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  if (mins < 60) return `${mins}m${String(secs).padStart(2, "0")}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h${String(remMins).padStart(2, "0")}m`;
}

function formatClockHMS(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function formatLocalHHMM(nowMs: number): string {
  const d = new Date(nowMs);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function createFreshState(nowMs: number, enabled = false): PersistedState {
  return {
    enabled,
    calibrated: false,
    anchorEnabled: true,
    anchorInterval: DEFAULT_ANCHOR_INTERVAL,
    sessionStartMs: nowMs,
    lastTurnMs: null,
    lastEndMs: null,
    totalErrors: 0,
    errorStreak: 0,
    turnCount: 0,
    lastAnchorTurn: 0,
    totalToolCalls: 0,
    totalToolMs: 0,
    timedToolCalls: 0,
    slowestToolName: null,
    slowestToolMs: 0,
    anchorCount: 0,
    recentTools: [],
  };
}

function cloneToolSamples(tools: ToolSample[]): ToolSample[] {
  if (!Array.isArray(tools)) return [];
  return tools.map((t) => ({ ...t }));
}

function isSubagentContext(ctx: ExtensionContext | undefined): boolean {
  if (!ctx) return false;
  if (ctx.agentKind === "sub") return true;
  try {
    const header = ctx.sessionManager?.getHeader?.();
    if (typeof header?.parentSession === "string" && header.parentSession.length > 0) {
      return true;
    }
  } catch {
    // Advisory check only.
  }
  return false;
}

function formatModelName(model: ModelLike | string | undefined, fallback: string): string {
  if (!model) return fallback;
  if (typeof model === "string") return model.length > 0 ? model : fallback;
  if (model.provider && model.id) return `${model.provider}/${model.id}`;
  if (model.id) return model.id;
  return fallback;
}

async function loadSavedState(ctx: ExtensionContext): Promise<Partial<PersistedState> | null> {
  const sm = ctx?.sessionManager;
  if (!sm || typeof sm.getEntries !== "function") return null;
  try {
    const entries = await sm.getEntries();
    if (!Array.isArray(entries)) return null;
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (
        entry?.type === "custom" &&
        entry?.customType === STATE_ENTRY_TYPE &&
        entry?.data &&
        typeof entry.data === "object"
      ) {
        return entry.data as Partial<PersistedState>;
      }
    }
  } catch (err) {
    traceError("loadSavedState", err);
  }
  return null;
}

const MAX_JSONL_BYTES = 2 * 1024 * 1024;

function appendJsonl(filePath: string, record: Record<string, unknown>): void {
  try {
    if (!traceDirReady) {
      mkdirSync(dirname(filePath), { recursive: true });
      traceDirReady = true;
    }
    try {
      if (statSync(filePath).size > MAX_JSONL_BYTES) renameSync(filePath, `${filePath}.1`);
    } catch {
      // File not created yet: nothing to rotate.
    }
    void appendFile(filePath, `${JSON.stringify(record)}\n`, "utf8").catch(() => {});
  } catch {
    // Telemetry logging must never interrupt an agent turn.
  }
}

let traceDirReady = false;

function writeTrace(record: Record<string, unknown>): void {
  appendJsonl(getTracePath(), record);
}

function traceError(where: string, err: unknown): void {
  writeTrace({
    ts: new Date().toISOString(),
    event: "error",
    where,
    message: err instanceof Error ? err.message : String(err),
  });
}

function readToolCallId(event: ToolEvent | undefined): string | null {
  const raw = event?.toolCallId ?? event?.tool_call_id ?? event?.id;
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

function readSessionId(ctx: ExtensionContext | undefined): string | null {
  try {
    if (typeof ctx?.sessionManager?.getSessionId === "function") {
      return ctx.sessionManager.getSessionId() ?? null;
    }
    return ctx?.sessionManager?.sessionId ?? null;
  } catch {
    return null;
  }
}

export default function temporalHarnessExtension(pi: ExtensionApi) {
  let state: PersistedState = createFreshState(Date.now(), false);
  const inflightTools = new Map<string, { name: string; startMs: number }>();
  let activeModel = "unknown";
  let offTurns = 0;
  let offToolCalls = 0;
  let offErrors = 0;

  const persistState = (): void => {
    try {
      if (typeof pi.appendEntry === "function") {
        pi.appendEntry(STATE_ENTRY_TYPE, {
          ...state,
          recentTools: cloneToolSamples(state.recentTools),
        });
      }
    } catch (err) {
      traceError("persistState", err);
    }
  };

  const updateStatus = (ctx: ExtensionContext): void => {
    try {
      if (isSubagentContext(ctx)) return;
      if (!ctx?.ui || typeof ctx.ui.setStatus !== "function") return;
      if (!state.enabled) {
        ctx.ui.setStatus(STATUS_KEY, undefined);
        return;
      }
      const elapsed = formatClockHMS(Date.now() - state.sessionStartMs);
      const anchorTag = state.anchorEnabled ? `A:${state.anchorInterval}` : "A:off";
      const text = `⏱ T+${elapsed} · t${state.turnCount} · ${state.totalToolCalls} tools · ${anchorTag}`;
      const theme = ctx.ui.theme;
      const styled = typeof theme?.fg === "function" ? theme.fg("accent", text) : text;
      ctx.ui.setStatus(STATUS_KEY, styled);
    } catch {
      // Ignore outside interactive UI.
    }
  };

  const syncCalibrationContext = (ctx: ExtensionContext): boolean => {
    if (isSubagentContext(ctx)) return true;
    if (state.enabled && !state.calibrated) {
      try {
        pi.sendMessage(
          {
            customType: CALIBRATION_MESSAGE_TYPE,
            content: CALIBRATION_BLOCK,
            display: false,
          },
          { triggerTurn: false },
        );
        state.calibrated = true;
        persistState();
        return true;
      } catch (err) {
        traceError("syncCalibrationContext:calibrate", err);
        return false;
      }
    }
    if (!state.enabled && state.calibrated) {
      try {
        pi.sendMessage(
          {
            customType: DISABLED_MESSAGE_TYPE,
            content: DISABLED_NOTICE,
            display: false,
          },
          { triggerTurn: false },
        );
        state.calibrated = false;
        persistState();
        return true;
      } catch (err) {
        traceError("syncCalibrationContext:disable", err);
        return false;
      }
    }
    return false;
  };

  const emitAnchor = (ctx: ExtensionContext, reason: "periodic" | "manual"): string | null => {
    const now = Date.now();
    const elapsed = formatDuration(now - state.sessionStartMs);
    const avgMs =
      state.timedToolCalls > 0 ? Math.round(state.totalToolMs / state.timedToolCalls) : 0;
    const slowest =
      state.slowestToolName !== null
        ? `${state.slowestToolName} ${formatDuration(state.slowestToolMs)}`
        : "none";
    const recent =
      state.recentTools.length > 0
        ? state.recentTools
            .map((t) => `${t.name}(${formatDuration(t.durationMs)}${t.ok ? "" : ",err"})`)
            .join(", ")
        : "none";

    const nextCount = state.anchorCount + 1;
    const content = [
      `[TEMPORAL ANCHOR #${nextCount} | turn=${state.turnCount} | session_elapsed=${elapsed} | clock=${formatLocalHHMM(now)}]`,
      `tools_total=${state.totalToolCalls} (avg=${formatDuration(avgMs)}, slowest=${slowest}, errors=${state.totalErrors}, streak=${state.errorStreak}) | recent: ${recent}`,
    ].join("\n");

    try {
      pi.sendMessage(
        {
          customType: ANCHOR_MESSAGE_TYPE,
          content,
          display: false,
        },
        { triggerTurn: false },
      );
    } catch (err) {
      traceError("emitAnchor:sendMessage", err);
      return null;
    }

    state.anchorCount = nextCount;
    if (reason === "periodic") {
      state.lastAnchorTurn = state.turnCount;
    }
    writeTrace({
      ts: new Date(now).toISOString(),
      event: "anchor",
      reason,
      sessionId: readSessionId(ctx),
      model: activeModel,
      turn: state.turnCount,
      elapsedMs: Math.max(0, now - state.sessionStartMs),
      anchorCount: nextCount,
      totalToolCalls: state.totalToolCalls,
      avgToolMs: avgMs,
    });
    if (reason === "manual") persistState();
    updateStatus(ctx);
    return content;
  };

  const restoreSession = async (ctx: ExtensionContext): Promise<void> => {
    if (isSubagentContext(ctx)) return;
    const now = Date.now();
    inflightTools.clear();
    offTurns = 0;
    offToolCalls = 0;
    offErrors = 0;
    activeModel = formatModelName(ctx?.model, activeModel);
    const saved = await loadSavedState(ctx);
    const flagOn = typeof pi.getFlag === "function" && pi.getFlag("temporal") === true;
    const enabled = flagOn || (saved?.enabled ?? false);
    state = {
      ...createFreshState(now, enabled),
      ...(saved ?? {}),
      enabled,
    };
    for (const key of Object.keys(state)) {
      if (key.startsWith("task")) delete (state as Record<string, unknown>)[key];
    }
    state.recentTools = cloneToolSamples(state.recentTools);
    if (!Number.isFinite(state.anchorInterval)) state.anchorInterval = DEFAULT_ANCHOR_INTERVAL;
    state.anchorInterval = Math.min(100, Math.max(1, Math.round(state.anchorInterval)));
    updateStatus(ctx);
    syncCalibrationContext(ctx);
  };

  const recordToolStart = (rawEvent: unknown, ctx: ExtensionContext): void => {
    if (!state.enabled || isSubagentContext(ctx)) return;
    const event = (rawEvent ?? {}) as ToolEvent;
    const id = readToolCallId(event);
    if (!id) return;
    if (inflightTools.size >= MAX_INFLIGHT_TOOLS) {
      const oldest = inflightTools.keys().next().value;
      if (oldest !== undefined) inflightTools.delete(oldest);
    }
    inflightTools.set(id, {
      name: String(event.toolName ?? event.name ?? "tool"),
      startMs: Date.now(),
    });
  };

  const recordToolEnd = (rawEvent: unknown, ctx: ExtensionContext): void => {
    if (isSubagentContext(ctx)) return;
    const event = (rawEvent ?? {}) as ToolEvent;
    if (!state.enabled) {
      // OFF baseline: tool/error counts so A/B traces have a control side.
      offToolCalls += 1;
      if (event.isError || event.error) offErrors += 1;
      return;
    }
    const id = readToolCallId(event);

    const now = Date.now();
    const tracked = id ? inflightTools.get(id) : undefined;
    if (id) inflightTools.delete(id);

    const name = tracked?.name ?? String(event.toolName ?? event.name ?? "tool");
    const durationMs = tracked ? Math.max(0, now - tracked.startMs) : 0;
    const ok = !(event.isError || event.error);
    if (ok) {
      state.errorStreak = 0;
    } else {
      state.totalErrors += 1;
      state.errorStreak += 1;
    }

    state.totalToolCalls += 1;
    if (tracked) {
      state.totalToolMs += durationMs;
      state.timedToolCalls += 1;
    }
    if (tracked && (state.slowestToolName === null || durationMs > state.slowestToolMs)) {
      state.slowestToolMs = durationMs;
      state.slowestToolName = name;
    }
    state.recentTools.push({ name, durationMs, ok });
    if (state.recentTools.length > MAX_RECENT_TOOLS) {
      state.recentTools.shift();
    }

    writeTrace({
      ts: new Date(now).toISOString(),
      event: "tool_end",
      sessionId: readSessionId(ctx),
      model: activeModel,
      turn: state.turnCount,
      toolCallId: id,
      toolName: name,
      durationMs,
      ok,
    });
    updateStatus(ctx);
  };

  if (typeof pi.registerFlag === "function") {
    pi.registerFlag("temporal", {
      description: "Enable the temporal harness extension for this session",
      type: "boolean",
      default: false,
    });
  }

  if (typeof pi.registerCommand === "function") {
    pi.registerCommand("temporal", {
      description: "Control Temporal Harness POC (on|off|status|anchor [on|off|now]|interval <N>|reset)",
      handler: (args: string, ctx: ExtensionContext) => {
        if (isSubagentContext(ctx)) return;
        const parts = (args || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
        const sub = parts[0] || "status";

        if (sub === "on") {
          if (state.turnCount === 0 && state.totalToolCalls === 0) {
            state.sessionStartMs = Date.now();
            state.lastTurnMs = null;
            state.lastEndMs = null;
          }
          state.enabled = true;
          activeModel = formatModelName(ctx?.model, activeModel);
          if (!syncCalibrationContext(ctx)) persistState();
          updateStatus(ctx);
          ctx?.ui?.notify?.("Temporal harness enabled", "info");
          return;
        }
        if (sub === "off") {
          state.enabled = false;
          if (!syncCalibrationContext(ctx)) persistState();
          updateStatus(ctx);
          ctx?.ui?.notify?.("Temporal harness disabled", "info");
          return;
        }
        if (sub === "anchor") {
          const mode = parts[1] || "now";
          if (mode !== "on" && mode !== "off" && mode !== "now") {
            ctx?.ui?.notify?.("Usage: /temporal anchor [on|off|now]", "warning");
            return;
          }
          if (mode === "now" && !state.enabled) {
            ctx?.ui?.notify?.("Temporal harness is OFF; manual anchors need /temporal on first", "warning");
            return;
          }
          if (mode === "on") {
            state.anchorEnabled = true;
            persistState();
            updateStatus(ctx);
            ctx?.ui?.notify?.(`Temporal anchors enabled (every ${state.anchorInterval} turns)`, "info");
            return;
          }
          if (mode === "off") {
            state.anchorEnabled = false;
            persistState();
            updateStatus(ctx);
            ctx?.ui?.notify?.("Temporal anchors disabled (Layer 1 ablation-safe)", "info");
            return;
          }
          const content = emitAnchor(ctx, "manual");
          if (content === null) {
            ctx?.ui?.notify?.("Failed to inject anchor (sendMessage threw)", "warning");
            return;
          }
          ctx?.ui?.notify?.(`Injected: ${content.split("\n")[0]}`, "info");
          return;
        }
        if (sub === "interval") {
          const n = Number.parseInt(parts[1] || "", 10);
          if (!Number.isFinite(n) || n < 1 || n > 100) {
            ctx?.ui?.notify?.("Usage: /temporal interval <1..100>", "warning");
            return;
          }
          state.anchorInterval = n;
          persistState();
          updateStatus(ctx);
          ctx?.ui?.notify?.(`Anchor interval set to every ${n} turns`, "info");
          return;
        }
        if (sub === "reset") {
          const anchorEnabled = state.anchorEnabled;
          const anchorInterval = state.anchorInterval;
          const calibrated = state.calibrated;
          state = createFreshState(Date.now(), state.enabled);
          state.anchorEnabled = anchorEnabled;
          state.anchorInterval = anchorInterval;
          state.calibrated = calibrated && state.enabled;
          offTurns = 0;
          offToolCalls = 0;
          offErrors = 0;
          inflightTools.clear();
          persistState();
          updateStatus(ctx);
          ctx?.ui?.notify?.("Temporal harness counters reset", "info");
          return;
        }

        if (sub !== "status") {
          ctx?.ui?.notify?.("Usage: /temporal [on|off|status|anchor [on|off|now]|interval <N>|reset]", "warning");
          return;
        }
        const elapsed = formatDuration(Date.now() - state.sessionStartMs);
        const avgMs =
          state.timedToolCalls > 0 ? Math.round(state.totalToolMs / state.timedToolCalls) : 0;
        const summary = [
          `Temporal Harness: ${state.enabled ? "ON" : "OFF"} | Anchors: ${state.anchorEnabled ? `ON (every ${state.anchorInterval} turns)` : "OFF"}`,
          `Elapsed: ${elapsed} | Turns: ${state.turnCount} | Tools: ${state.totalToolCalls} (avg ${formatDuration(avgMs)}) | Anchors sent: ${state.anchorCount}`,
          `Traces: ${getTracePath()}`,
        ].join("\n");
        ctx?.ui?.notify?.(summary, "info");
      },
    });
  }

  pi.on("input", (rawEvent: unknown, ctx: ExtensionContext) => {
    if (isSubagentContext(ctx)) return { action: "continue" };
    const event = (rawEvent ?? {}) as InputEvent;
    const raw = typeof event.text === "string" ? event.text : "";
    const trimmed = raw.trim();
    if (!trimmed || /^\/[a-z0-9_-]+(?:\s|$)/i.test(trimmed) || /^\[T\+[\d:]+\s*\|/.test(trimmed)) {
      return { action: "continue" };
    }
    if (!state.enabled) {
      offTurns += 1;
      return { action: "continue" };
    }

    syncCalibrationContext(ctx);

    const now = Date.now();
    activeModel = formatModelName(ctx?.model, activeModel);
    const elapsedMs = Math.max(0, now - state.sessionStartMs);
    const prevInputMs = state.lastTurnMs;
    const workMs =
      prevInputMs !== null && state.lastEndMs !== null && state.lastEndMs >= prevInputMs
        ? state.lastEndMs - prevInputMs
        : null;
    const idleBaseMs = workMs !== null ? state.lastEndMs : prevInputMs;
    const deltaMs = idleBaseMs === null ? 0 : Math.max(0, now - idleBaseMs);
    if (idleBaseMs !== null && now - idleBaseMs < 0) {
      writeTrace({ ts: new Date(now).toISOString(), event: "clock_skew", rawGapMs: now - idleBaseMs });
    }
    state.turnCount += 1;
    state.lastTurnMs = now;

    const deltaLabel = prevInputMs === null ? "start" : `+${formatDuration(deltaMs)}`;
    const workLabel = prevInputMs === null ? "start" : workMs === null ? "aborted" : formatDuration(workMs);
    const header = `[T+${formatClockHMS(elapsedMs)} | Δt=${deltaLabel} | work=${workLabel} | turn=${state.turnCount} | clock=${formatLocalHHMM(now)}]`;

    writeTrace({
      ts: new Date(now).toISOString(),
      event: "user_turn",
      sessionId: readSessionId(ctx),
      model: activeModel,
      turn: state.turnCount,
      elapsedMs,
      deltaMs,
      workMs,
      charLen: raw.length,
    });
    persistState();
    updateStatus(ctx);

    return {
      action: "transform",
      text: `${header}\n${raw}`,
    };
  });

  pi.on("tool_execution_start", (event: unknown, ctx: ExtensionContext) => recordToolStart(event, ctx));

  pi.on("tool_execution_end", (event: unknown, ctx: ExtensionContext) => recordToolEnd(event, ctx));

  pi.on("agent_end", (_event: unknown, ctx: ExtensionContext) => {
    if (isSubagentContext(ctx)) return;
    const now = Date.now();
    writeTrace({
      ts: new Date(now).toISOString(),
      event: "agent_end",
      enabled: state.enabled,
      sessionId: readSessionId(ctx),
      model: activeModel,
      turn: state.turnCount,
      elapsedMs: Math.max(0, now - state.sessionStartMs),
      ...(state.enabled ? {} : { offTurns, offToolCalls, offErrors }),
    });
    if (!state.enabled) return;
    state.lastEndMs = now;
    inflightTools.clear();
    if (
      state.anchorEnabled &&
      state.turnCount > 0 &&
      state.turnCount !== state.lastAnchorTurn &&
      state.turnCount - state.lastAnchorTurn >= state.anchorInterval
    ) {
      emitAnchor(ctx, "periodic");
    } else {
      updateStatus(ctx);
    }
    persistState();
  });

  pi.on("model_select", (rawEvent: unknown, ctx: ExtensionContext) => {
    if (isSubagentContext(ctx)) return;
    const event = (rawEvent ?? {}) as ModelSelectEvent;
    activeModel = formatModelName(event.model, activeModel);
  });

  pi.on("session_start", async (_event: unknown, ctx: ExtensionContext) => {
    await restoreSession(ctx);
  });
  pi.on("session_switch", async (_event: unknown, ctx: ExtensionContext) => {
    await restoreSession(ctx);
  });
  pi.on("session_branch", async (_event: unknown, ctx: ExtensionContext) => {
    await restoreSession(ctx);
  });
  pi.on("session_tree", async (_event: unknown, ctx: ExtensionContext) => {
    await restoreSession(ctx);
  });
  pi.on("session_compact", (_event: unknown, ctx: ExtensionContext) => {
    if (isSubagentContext(ctx) || !state.enabled) return;
    state.calibrated = false;
    if (!syncCalibrationContext(ctx)) persistState();
    updateStatus(ctx);
  });
}
