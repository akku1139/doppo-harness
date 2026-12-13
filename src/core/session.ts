import path from "node:path";
import type {
  ActiveSkill,
  CircuitState,
  FileChangeRecord,
  Msg,
  RuntimeContext,
  SessionState,
  TurnUsage,
} from "./types.js";
import {
  applyGoalPatch,
  defaultGoalState,
  normalizeGoalState,
  type AgentGoalPatch,
  type GoalState,
  type GoalStatus,
} from "./goal-store.js";

export interface RenderedMessage {
  role: string;
  content?: string;
  calls?: Array<{ name: string; args: string }>;
  name?: string;
  output?: string;
}

export interface InspectorSnapshot {
  scratchpad: string;
  scratchpadUpdatedAt: string | null;
  fileChanges: FileChangeRecord[];
  totalUsage: TurnUsage;
  lastTurn: number;
  maxSteps: number;
  circuitState: CircuitState;
  goal: GoalState;
  /** Extra read-only directories registered via /add-dir. */
  extraDirs: string[];
  /** Name of the skill applied via /skills, or null. */
  activeSkillName: string | null;
}

const DEFAULT_CIRCUIT_STATE: CircuitState = {
  state: "ok",
  count: 0,
  max: 3,
};

/**
 * Finds the safe slice index that preserves the last `keepRecentTurns` assistant
 * turns (plus their paired tool results) without splitting any assistant/tool pair.
 */
export function findRecentTurnsSplitIndex(
  messages: readonly Msg[],
  keepRecentTurns = 2,
): number {
  if (messages.length === 0 || keepRecentTurns <= 0) {
    return messages.length;
  }
  let assistantTurnsSeen = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "assistant") {
      assistantTurnsSeen += 1;
      if (assistantTurnsSeen >= keepRecentTurns) {
        return i;
      }
    }
  }
  return 0;
}

/**
 * Conversation history, mutable scratchpad, and inspector metadata for the running harness.
 */
export class Session implements SessionState {
  messages: Msg[] = [];
  scratchpad = "";
  scratchpadUpdatedAt: string | null = null;
  /** Ephemeral execution state, injected only at the message tail. */
  runtime: RuntimeContext = {};
  /** Structured GOAL state, persisted per thread, injected only at the tail. */
  goal: GoalState = defaultGoalState();
  /** Ephemeral mirror of the project memory body (never persisted here). */
  projectMemory = "";
  /** Extra read-only reference directories (/add-dir), persisted per thread. */
  extraDirs: string[] = [];
  /** Skill applied to this thread (/skills), persisted per thread. */
  activeSkill: ActiveSkill | null = null;
  fileChanges: FileChangeRecord[] = [];
  totalUsage: TurnUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  lastTurn = 0;
  maxSteps = 60;
  circuitState: CircuitState = { ...DEFAULT_CIRCUIT_STATE };
  /** Normalized absolute paths the agent has read this session (read-before-edit). */
  readonly readTracker = new Set<string>();

  push(msg: Msg): void {
    this.messages.push(msg);
  }

  markRead(absPath: string): void {
    this.readTracker.add(absPath);
  }

  hasRead(absPath: string): boolean {
    return this.readTracker.has(absPath);
  }

  setScratchpad(content: string): void {
    this.scratchpad = content;
    this.scratchpadUpdatedAt = new Date().toISOString();
  }

  setRuntime(patch: Partial<RuntimeContext>): void {
    this.runtime = { ...this.runtime, ...patch };
  }

  setProjectMemory(content: string): void {
    this.projectMemory = typeof content === "string" ? content : "";
  }

  /** Registers / replaces the extra read-only directories (/add-dir). */
  setExtraDirs(dirs: readonly string[]): string[] {
    this.extraDirs = dirs.map((d) => path.resolve(d));
    return [...this.extraDirs];
  }

  /** Applies a skill to this thread (replaces any previous one). */
  setActiveSkill(skill: ActiveSkill | null): void {
    this.activeSkill = skill ? { name: skill.name, content: skill.content } : null;
  }

  /**
   * /clear semantics: wipe the conversation history and token aggregates while
   * keeping settings-independent state (scratchpad, GOAL, staged file changes,
   * workspace runtime). Workspace and persistent memory live outside the
   * session and are untouched by construction.
   */
  clearConversation(): void {
    this.messages = [];
    this.totalUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    this.lastTurn = 0;
    this.circuitState = { ...DEFAULT_CIRCUIT_STATE };
    this.readTracker.clear();
  }

  /** Deep copy for /fork: a genuinely independent thread state. */
  clone(): Session {
    const next = new Session();
    next.messages = this.messages.map((m) => structuredClone(m));
    next.scratchpad = this.scratchpad;
    next.scratchpadUpdatedAt = this.scratchpadUpdatedAt;
    next.runtime = { ...this.runtime };
    next.goal = normalizeGoalState({
      ...this.goal,
      tasks: this.goal.tasks.map((t) => ({ ...t })),
      progress: { ...this.goal.progress },
    });
    next.projectMemory = this.projectMemory;
    next.extraDirs = [...this.extraDirs];
    next.activeSkill = this.activeSkill ? { ...this.activeSkill } : null;
    next.fileChanges = this.fileChanges.map((f) => ({ ...f }));
    next.totalUsage = { ...this.totalUsage };
    next.lastTurn = this.lastTurn;
    next.maxSteps = this.maxSteps;
    next.circuitState = { ...this.circuitState };
    // Preserve read-before-edit knowledge so a fork may edit already-read files.
    for (const absPath of this.readTracker) {
      next.readTracker.add(absPath);
    }
    return next;
  }

  /**
   * Applies a goal patch from either side of the system (agent tool or human
   * API). `applyGoalPatch` understands both snake-case agent keys and camelCase
   * `GoalState` keys and runs the completion guard; a full `tasks` array
   * replacement (human API) is merged on top. Returns the resulting state.
   */
  setGoalState(patch: AgentGoalPatch | Partial<GoalState>): {
    state: GoalState;
    warnings: string[];
  } {
    const result = applyGoalPatch(this.goal, patch as AgentGoalPatch);
    let next = result.state;
    const tasks = (patch as Partial<GoalState>).tasks;
    if (Array.isArray(tasks)) {
      next = normalizeGoalState({ ...next, tasks });
    }
    this.goal = next;
    return { state: this.goal, warnings: result.warnings };
  }

  getGoalStatus(): GoalStatus {
    return this.goal.status;
  }

  recordFileChange(change: FileChangeRecord): void {
    this.fileChanges.push(change);
  }

  addUsage(delta: TurnUsage): TurnUsage {
    const inputTokens = delta.inputTokens ?? 0;
    const outputTokens = delta.outputTokens ?? 0;
    const totalTokens = delta.totalTokens ?? inputTokens + outputTokens;
    this.totalUsage = {
      inputTokens: this.totalUsage.inputTokens + inputTokens,
      outputTokens: this.totalUsage.outputTokens + outputTokens,
      totalTokens: this.totalUsage.totalTokens + totalTokens,
      cachedInputTokens:
        (this.totalUsage.cachedInputTokens ?? 0) +
        (delta.cachedInputTokens ?? 0),
    };
    return this.totalUsage;
  }

  setTurnStatus(turn: number, maxSteps: number): void {
    this.lastTurn = turn;
    this.maxSteps = maxSteps;
  }

  setCircuitState(state: CircuitState): void {
    this.circuitState = state;
  }

  /**
   * Replaces older messages with a single structured handoff summary while
   * keeping the most recent `keepRecentTurns` turns intact and preserving
   * scratchpad / fileChanges / usage metadata.
   */
  compact(summary: string, keepRecentTurns = 2): void {
    const splitIndex = findRecentTurnsSplitIndex(this.messages, keepRecentTurns);
    const recent = this.messages.slice(splitIndex);
    const summaryMsg: Msg = {
      role: "user",
      content: [
        "[COMPACTED CONVERSATION SUMMARY]",
        "以下はこれまでの会話履歴を自動圧縮した引き継ぎ要約です。この文脈を引き継いで作業を継続してください。",
        "",
        summary.trim(),
      ].join("\n"),
    };
    this.messages = [summaryMsg, ...recent];
  }

  clear(): void {
    this.messages = [];
    this.scratchpad = "";
    this.scratchpadUpdatedAt = null;
    this.runtime = {};
    this.goal = defaultGoalState();
    this.projectMemory = "";
    this.extraDirs = [];
    this.activeSkill = null;
    this.fileChanges = [];
    this.totalUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    this.lastTurn = 0;
    this.circuitState = { ...DEFAULT_CIRCUIT_STATE };
    this.readTracker.clear();
  }

  getInspectorSnapshot(fallbackMaxSteps: number): InspectorSnapshot {
    return {
      scratchpad: this.scratchpad,
      scratchpadUpdatedAt: this.scratchpadUpdatedAt,
      fileChanges: [...this.fileChanges],
      totalUsage: { ...this.totalUsage },
      lastTurn: this.lastTurn,
      maxSteps: this.lastTurn > 0 ? this.maxSteps : fallbackMaxSteps,
      circuitState: { ...this.circuitState },
      goal: normalizeGoalState({
        ...this.goal,
        tasks: this.goal.tasks.map((t) => ({ ...t })),
        progress: { ...this.goal.progress },
      }),
      extraDirs: [...this.extraDirs],
      activeSkillName: this.activeSkill?.name ?? null,
    };
  }

  renderForUi(): RenderedMessage[] {
    return this.messages.map((m) => {
      switch (m.role) {
        case "system":
          return { role: "system", content: m.content };
        case "user":
          return { role: "user", content: m.content };
        case "assistant":
          return {
            role: "assistant",
            content: m.content ?? "",
            calls: m.calls.map((c) => ({ name: c.name, args: c.arguments })),
          };
        case "tool":
          return { role: "tool", name: m.name, output: m.output };
      }
    });
  }
}
