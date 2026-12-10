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
  "- Each user turn is prefixed with [T+elapsed | Δt=gap | work=prevTurn | turn=N | clock=HH:MM]. Earlier turns are immutable; do not rewrite them.",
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
  ts: number;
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
  taskEnabled: boolean;
  workAccumMs: number;
  taskName: string | null;
  taskTotal: number;
  taskCur: number;
  taskInProgress: string | null;
  taskStartWorkMs: number;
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
    taskEnabled: false,
    workAccumMs: 0,
    taskName: null,
    taskTotal: 0,
    taskCur: 0,
    taskInProgress: null,
    taskStartWorkMs: 0,
  };
}

function cloneToolSamples(tools: ToolSample[]): ToolSample[] {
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

function appendJsonl(filePath: string, record: Record<string, unknown>, dirReady: { v: boolean }): void {
  try {
    if (!dirReady.v) {
      mkdirSync(dirname(filePath), { recursive: true });
      dirReady.v = true;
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

let traceDirReady = { v: false };
let shadowDirReady = { v: false };

function writeTrace(record: Record<string, unknown>): void {
  appendJsonl(getTracePath(), record, traceDirReady);
}

function writeShadow(record: Record<string, unknown>): void {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent");
  appendJsonl(join(agentDir, "temporal-harness", "todo-shadow.jsonl"), record, shadowDirReady);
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
  const completedToolIds = new Set<string>();
  let activeModel = "unknown";
  let offTurns = 0;
  let offToolCalls = 0;
  let offErrors = 0;
  const offCompletedIds = new Set<string>();

  let persistTimer: NodeJS.Timeout | null = null;
  let persistPending = false;

  const persistStateNow = (): void => {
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

  const flushPersist = (): void => {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (!persistPending) return;
    persistPending = false;
    persistStateNow();
  };

  // Debounce: collapse turn/anchor/command bursts into one session entry write.
  const persistState = (): void => {
    persistPending = true;
    if (persistTimer !== null) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      if (!persistPending) return;
      persistPending = false;
      persistStateNow();
    }, 300);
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

  const syncCalibrationContext = async (ctx: ExtensionContext): Promise<void> => {
    if (isSubagentContext(ctx)) return;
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
      } catch (err) {
        traceError("syncCalibrationContext:calibrate", err);
      }
      return;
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
      } catch (err) {
        traceError("syncCalibrationContext:disable", err);
      }
    }
  };

  const emitAnchor = (ctx: ExtensionContext, reason: "periodic" | "manual"): string => {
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

    state.anchorCount += 1;
    if (reason === "periodic") {
      state.lastAnchorTurn = state.turnCount;
    }
    const taskLine =
      state.taskEnabled && state.taskName !== null
        ? `TASK: ${state.taskName} | elapsed=${formatDuration(Math.max(0, state.workAccumMs - state.taskStartWorkMs))} | phase=${state.taskCur}/${state.taskTotal} | in_progress="${state.taskInProgress ?? "-"}"`
        : null;
    const content = [
      `[TEMPORAL ANCHOR #${state.anchorCount} | turn=${state.turnCount} | session_elapsed=${elapsed} | clock=${formatLocalHHMM(now)}]`,
      `tools_total=${state.totalToolCalls} (avg=${formatDuration(avgMs)}, slowest=${slowest}, errors=${state.totalErrors}, streak=${state.errorStreak}) | recent: ${recent}`,
      ...(taskLine !== null ? [taskLine] : []),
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
    }

    writeTrace({
      ts: new Date(now).toISOString(),
      event: "anchor",
      reason,
      sessionId: readSessionId(ctx),
      model: activeModel,
      turn: state.turnCount,
      elapsedMs: now - state.sessionStartMs,
      anchorCount: state.anchorCount,
      totalToolCalls: state.totalToolCalls,
      avgToolMs: avgMs,
    });
    persistState();
    updateStatus(ctx);
    return content;
  };

  const restoreSession = async (ctx: ExtensionContext): Promise<void> => {
    if (isSubagentContext(ctx)) return;
    const now = Date.now();
    inflightTools.clear();
    completedToolIds.clear();
    activeModel = formatModelName(ctx?.model, activeModel);
    const saved = await loadSavedState(ctx);
    const flagOn = typeof pi.getFlag === "function" && pi.getFlag("temporal") === true;
    const enabled = flagOn || (saved?.enabled ?? false);
    state = {
      ...createFreshState(now, enabled),
      ...(saved ?? {}),
      enabled,
    };
    state.recentTools = cloneToolSamples(state.recentTools);
    if (!Number.isFinite(state.anchorInterval)) state.anchorInterval = DEFAULT_ANCHOR_INTERVAL;
    state.anchorInterval = Math.min(100, Math.max(1, Math.round(state.anchorInterval)));
    updateStatus(ctx);
    await syncCalibrationContext(ctx);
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

  // Phase 0 (proposal v2): log todo tool calls + best-effort shadow state.
  // Read-only telemetry; no context injection. Verifies the real `input` shape.
  const recordTodoShadow = (rawEvent: unknown, ctx: ExtensionContext): void => {
    if (!state.enabled || isSubagentContext(ctx)) return;
    const event = (rawEvent ?? {}) as ToolEvent;
    const name = String(event.toolName ?? event.name ?? "");
    if (name !== "todo") return;
    const loose = event as unknown as { input?: unknown; args?: unknown; arguments?: unknown };
    const input = loose.input ?? loose.args ?? loose.arguments ?? null;
    let shadow: Record<string, unknown> | null = null;
    let parseError: string | null = null;
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = (typeof input === "string" ? JSON.parse(input) : input) as Record<string, unknown> | null;
    } catch (err) {
      parseError = String(err);
    }
    if (parsed && typeof parsed === "object") {
      shadow = {
        op: parsed.op ?? null,
        task: parsed.task ?? null,
        inProgress: Array.isArray(parsed.items)
          ? (parsed.items as Array<Record<string, unknown>>)
              .filter((it) => it?.status === "in_progress")
              .map((it) => it?.text ?? it?.title ?? null)
          : null,
      };
      // Phase 1: task shadow for the anchor TASK line (defensive; raw shapes stay in the Phase 0 log).
      const op = String(parsed.op ?? "");
      if (op === "init") {
        const items = Array.isArray(parsed.items) ? parsed.items : [];
        state.taskName = typeof parsed.task === "string" ? parsed.task : null;
        state.taskTotal = items.length;
        state.taskCur = items.length > 0 ? 1 : 0;
        state.taskInProgress = typeof items[0] === "string" ? items[0] : null;
        state.taskStartWorkMs = state.workAccumMs;
      } else if (op === "start") {
        const idx = Number(parsed.index ?? parsed.phase ?? -1);
        if (idx >= 1 && idx <= state.taskTotal) state.taskCur = idx;
        const label = parsed.item ?? parsed.text ?? parsed.title;
        if (typeof label === "string" && label.length > 0) state.taskInProgress = label;
      }
    }
    writeShadow({
      ts: new Date().toISOString(),
      sessionId: readSessionId(ctx),
      toolCallId: readToolCallId(event),
      rawInput: input,
      shadow,
      parseError,
    });
  };

  const recordToolEnd = (rawEvent: unknown, ctx: ExtensionContext): void => {
    if (isSubagentContext(ctx)) return;
    const event = (rawEvent ?? {}) as ToolEvent;
    if (!state.enabled) {
      // OFF baseline: deduped tool/error counts so A/B traces have a control side.
      const id = readToolCallId(event);
      if (id && offCompletedIds.has(id)) return;
      if (id) {
        if (offCompletedIds.size >= MAX_INFLIGHT_TOOLS) {
          const oldest = offCompletedIds.values().next().value;
          if (oldest !== undefined) offCompletedIds.delete(oldest);
        }
        offCompletedIds.add(id);
      }
      offToolCalls += 1;
      if (event.isError || event.error) offErrors += 1;
      return;
    }
    const id = readToolCallId(event);
    if (id && completedToolIds.has(id)) return;
    if (id) {
      if (completedToolIds.size >= MAX_INFLIGHT_TOOLS) {
        const oldest = completedToolIds.values().next().value;
        if (oldest !== undefined) completedToolIds.delete(oldest);
      }
      completedToolIds.add(id);
    }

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
    state.recentTools.push({ name, durationMs, ok, ts: now });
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
      handler: async (args: string, ctx: ExtensionContext) => {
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
          persistState();
          await syncCalibrationContext(ctx);
          updateStatus(ctx);
          ctx?.ui?.notify?.("Temporal harness enabled", "info");
          return;
        }
        if (sub === "off") {
          state.enabled = false;
          persistState();
          await syncCalibrationContext(ctx);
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
          ctx?.ui?.notify?.(`Injected: ${content.split("\n")[0]}`, "info");
          return;
        }
        if (sub === "task") {
          const mode = parts[1] || "on";
          if (mode !== "on" && mode !== "off") {
            ctx?.ui?.notify?.("Usage: /temporal task [on|off]", "warning");
            return;
          }
          state.taskEnabled = mode === "on";
          persistState();
          updateStatus(ctx);
          ctx?.ui?.notify?.(`Task timer ${mode === "on" ? "enabled" : "disabled"}`, "info");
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
          state = createFreshState(Date.now(), state.enabled);
          if (state.enabled) state.calibrated = true; // calibration block still in context: do not re-inject
          inflightTools.clear();
          completedToolIds.clear();
          persistState();
          updateStatus(ctx);
          ctx?.ui?.notify?.("Temporal harness counters reset", "info");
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
        if (!["status", "on", "off", "anchor", "interval", "reset", "task"].includes(sub)) {
          ctx?.ui?.notify?.("Usage: /temporal [on|off|status|anchor [on|off|now]|interval <N>|reset|task [on|off]]", "warning");
          return;
        }
        ctx?.ui?.notify?.(summary, "info");
      },
    });
  }

  pi.on("input", async (rawEvent: unknown, ctx: ExtensionContext) => {
    if (isSubagentContext(ctx)) return { action: "continue" };
    if (!state.enabled) {
      offTurns += 1;
      return { action: "continue" };
    }
    const event = (rawEvent ?? {}) as InputEvent;
    const raw = typeof event.text === "string" ? event.text : "";
    const trimmed = raw.trim();
    if (!trimmed || /^\/[a-z0-9_-]+(?:\s|$)/i.test(trimmed)) {
      return { action: "continue" };
    }
    if (/^\[T\+[\d:]+\s*\|/.test(trimmed)) {
      return { action: "continue" };
    }

    await syncCalibrationContext(ctx);

    const now = Date.now();
    activeModel = formatModelName(ctx?.model, activeModel);
    const elapsedMs = Math.max(0, now - state.sessionStartMs);
    const prevInputMs = state.lastTurnMs;
    const idleBaseMs = state.lastEndMs ?? prevInputMs;
    const deltaMs = idleBaseMs === null ? 0 : Math.max(0, now - idleBaseMs);
    if (idleBaseMs !== null && now - idleBaseMs < 0) {
      writeTrace({ ts: new Date(now).toISOString(), event: "clock_skew", rawGapMs: now - idleBaseMs });
    }
    const workMs =
      prevInputMs !== null && state.lastEndMs !== null && state.lastEndMs >= prevInputMs
        ? state.lastEndMs - prevInputMs
        : null;
    if (workMs !== null) state.workAccumMs += workMs;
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
  pi.on("tool_call", (event: unknown, ctx: ExtensionContext) => recordToolStart(event, ctx));
  pi.on("tool_call", (event: unknown, ctx: ExtensionContext) => recordTodoShadow(event, ctx));
  pi.on("tool_result", (event: unknown, ctx: ExtensionContext) => recordToolEnd(event, ctx));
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
      elapsedMs: now - state.sessionStartMs,
      ...(state.enabled ? {} : { offTurns, offToolCalls, offErrors }),
    });
    if (!state.enabled) return;
    state.lastEndMs = now;
    inflightTools.clear();
    completedToolIds.clear();
    flushPersist();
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
  pi.on("session_compact", async (_event: unknown, ctx: ExtensionContext) => {
    if (isSubagentContext(ctx)) return;
    state.calibrated = false;
    persistState();
    await syncCalibrationContext(ctx);
    updateStatus(ctx);
  });
}
