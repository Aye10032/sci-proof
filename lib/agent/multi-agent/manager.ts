import crypto from "node:crypto";
import type { LanguageModelUsage, ModelMessage } from "ai";

import {
  isFinalAgentStatus,
  sanitizeForkedParentHistory,
  type AgentStatus,
  type CloseSubAgentResult,
  type IMultiAgentController,
  type ResumeSubAgentResult,
  type SendSubAgentInputParams,
  type SendSubAgentInputResult,
  type SpawnSubAgentParams,
  type SpawnSubAgentResult,
  type SubAgentAttribution,
  type SubagentNotificationRecord,
  type SubAgentSummarySnapshot,
  type WaitSubAgentsParams,
  type WaitSubAgentsResult,
} from "@/lib/agent/multi-agent/types";
import { RespondToModelError } from "@/lib/agent/parallel";
import {
  resolveReasoningOption,
  type ReasoningOption,
} from "@/lib/agent/provider";
import { tokensPolicy, truncateText } from "@/lib/agent/truncation";
import { getAgentMaxDepth, getAgentMaxThreads } from "@/lib/config/env";
import { appendTaskEvent } from "@/lib/storage/workspace";

/**
 * Codex-aligned Local Multi-Agent Control & Registry.
 *
 * Strictly ports:
 * - `codex-rs/core/assets/agent/agent_names.txt`
 * - `codex-rs/core/src/agent/registry.rs` (nickname reservation, `DEFAULT_AGENT_MAX_DEPTH = 1`, `DEFAULT_AGENT_MAX_THREADS = 6`)
 * - `codex-rs/core/src/agent/control.rs` (completion watcher -> `SubagentNotification`)
 * - `codex-rs/core/src/tools/handlers/multi_agents/{spawn,wait,send_input,close_agent,resume_agent}.rs`
 */

export const MIN_WAIT_TIMEOUT_MS = 10_000;
export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
export const MAX_WAIT_TIMEOUT_MS = 3_600_000;
const MAX_SUBAGENT_RESULT_TOKENS = 6_000;

/** Exact list from `codex-rs/core/assets/agent/agent_names.txt`. */
const AGENT_NAMES: readonly string[] = [
  "Euclid",
  "Archimedes",
  "Ptolemy",
  "Hypatia",
  "Avicenna",
  "Averroes",
  "Aquinas",
  "Copernicus",
  "Kepler",
  "Galileo",
  "Bacon",
  "Descartes",
  "Pascal",
  "Fermat",
  "Huygens",
  "Leibniz",
  "Newton",
  "Halley",
  "Euler",
  "Lagrange",
  "Laplace",
  "Volta",
  "Gauss",
  "Ampere",
  "Faraday",
  "Darwin",
  "Lovelace",
  "Boole",
  "Pasteur",
  "Maxwell",
  "Mendel",
  "Curie",
  "Planck",
  "Tesla",
  "Poincare",
  "Noether",
  "Hilbert",
  "Einstein",
  "Raman",
  "Bohr",
  "Turing",
  "Hubble",
  "Feynman",
  "Franklin",
  "McClintock",
  "Meitner",
  "Herschel",
  "Linnaeus",
  "Wegener",
  "Chandrasekhar",
  "Sagan",
  "Goodall",
  "Carson",
  "Carver",
  "Socrates",
  "Plato",
  "Aristotle",
  "Epicurus",
  "Cicero",
  "Confucius",
  "Mencius",
  "Zeno",
  "Locke",
  "Hume",
  "Kant",
  "Hegel",
  "Kierkegaard",
  "Mill",
  "Nietzsche",
  "Peirce",
  "James",
  "Dewey",
  "Russell",
  "Popper",
  "Sartre",
  "Beauvoir",
  "Arendt",
  "Rawls",
  "Singer",
  "Anscombe",
  "Parfit",
  "Kuhn",
  "Boyle",
  "Hooke",
  "Harvey",
  "Dalton",
  "Ohm",
  "Helmholtz",
  "Gibbs",
  "Lorentz",
  "Schrodinger",
  "Heisenberg",
  "Pauli",
  "Dirac",
  "Bernoulli",
  "Godel",
  "Nash",
  "Banach",
  "Ramanujan",
  "Erdos",
  "Jason",
] as const;

function formatAgentNickname(name: string, nicknameResetCount: number): string {
  if (nicknameResetCount === 0) {
    return name;
  }
  const value = nicknameResetCount + 1;
  const mod100 = value % 100;
  const suffix =
    mod100 >= 11 && mod100 <= 13
      ? "th"
      : value % 10 === 1
        ? "st"
        : value % 10 === 2
          ? "nd"
          : value % 10 === 3
            ? "rd"
            : "th";
  return `${name} the ${value}${suffix}`;
}

export interface SubAgentTurnRunnerInput {
  attribution: SubAgentAttribution;
  messages: ModelMessage[];
  initialTaskPrompt: string;
  isFirstTurn: boolean;
  hasForkedContext: boolean;
  promptInput: string;
  reasoning: ReasoningOption;
  abortSignal: AbortSignal;
  onRecordUsage: (usage: LanguageModelUsage) => Promise<void> | void;
}

export interface SubAgentTurnRunnerOutput {
  messages: ModelMessage[];
  finalText: string;
  stepsDone: number;
}

interface QueuedSubmission {
  submissionId: string;
  message: string;
}

interface ManagedSubAgentRecord {
  agentId: string;
  nickname: string;
  depth: number;
  parentAgentId: string | null;
  reasoning: ReasoningOption;
  status: AgentStatus;
  closed: boolean;
  slotReserved: boolean;
  hasForkedContext: boolean;
  messages: ModelMessage[];
  initialTaskPrompt: string;
  hasCompletedFirstTurn: boolean;
  pendingInputs: QueuedSubmission[];
  turnAbortController: AbortController | null;
  interruptRequested: boolean;
  workerLoopActive: boolean;
  stepsDone: number;
  startedAtMs: number;
  statusListeners: Set<(status: AgentStatus) => void>;
}

export interface MultiAgentManagerOptions {
  taskId: string;
  defaultReasoning: ReasoningOption;
  rootAbortSignal: AbortSignal;
  maxDepth?: number;
  maxThreads?: number;
  onRecordUsage: (
    usage: LanguageModelUsage,
    meta: { agentId: string; nickname: string }
  ) => Promise<void> | void;
  runSubAgentTurn: (
    input: SubAgentTurnRunnerInput
  ) => Promise<SubAgentTurnRunnerOutput>;
}

export class MultiAgentManager implements IMultiAgentController {
  public readonly maxDepth: number;
  public readonly maxThreads: number;

  private readonly taskId: string;
  private readonly defaultReasoning: ReasoningOption;
  private readonly rootAbortSignal: AbortSignal;
  private readonly onRecordUsage: MultiAgentManagerOptions["onRecordUsage"];
  private readonly runSubAgentTurn: MultiAgentManagerOptions["runSubAgentTurn"];

  private readonly agents = new Map<string, ManagedSubAgentRecord>();
  private readonly parentNotifications = new Map<
    string,
    SubagentNotificationRecord[]
  >();
  private activeSlotCount = 0;
  private nicknameIndex = 0;
  private nicknameResetCount = 0;
  private disposed = false;

  constructor(opts: MultiAgentManagerOptions) {
    this.taskId = opts.taskId;
    this.defaultReasoning = opts.defaultReasoning;
    this.rootAbortSignal = opts.rootAbortSignal;
    this.maxDepth = opts.maxDepth ?? getAgentMaxDepth();
    this.maxThreads = opts.maxThreads ?? getAgentMaxThreads();
    this.onRecordUsage = opts.onRecordUsage;
    this.runSubAgentTurn = opts.runSubAgentTurn;
  }

  private parentKey(parentAgentId: string | null): string {
    return parentAgentId ?? "__root__";
  }

  private allocateNickname(): string {
    const base =
      AGENT_NAMES[this.nicknameIndex % AGENT_NAMES.length] ?? "Euclid";
    const reset = this.nicknameResetCount;
    this.nicknameIndex += 1;
    if (this.nicknameIndex >= AGENT_NAMES.length) {
      this.nicknameIndex = 0;
      this.nicknameResetCount += 1;
    }
    return formatAgentNickname(base, reset);
  }

  private reserveSpawnSlot(): void {
    if (this.activeSlotCount >= this.maxThreads) {
      throw new RespondToModelError(
        `agent thread limit reached (max_threads: ${this.maxThreads})`
      );
    }
    this.activeSlotCount += 1;
  }

  private releaseSpawnedThread(record: ManagedSubAgentRecord): void {
    if (record.slotReserved) {
      record.slotReserved = false;
      this.activeSlotCount = Math.max(0, this.activeSlotCount - 1);
    }
  }

  private resolveRecord(target: string): ManagedSubAgentRecord | undefined {
    const trimmed = target.trim();
    if (!trimmed) return undefined;

    const direct = this.agents.get(trimmed);
    if (direct) return direct;

    const lower = trimmed.toLowerCase();
    for (const rec of this.agents.values()) {
      if (rec.nickname.toLowerCase() === lower) {
        return rec;
      }
    }
    return undefined;
  }

  private updateStatus(
    record: ManagedSubAgentRecord,
    nextStatus: AgentStatus,
    notifyParent = false
  ): void {
    record.status = nextStatus;
    for (const listener of record.statusListeners) {
      try {
        listener(nextStatus);
      } catch {
        // Ignore listener errors.
      }
    }

    const durationMs = Math.max(0, Date.now() - record.startedAtMs);
    void appendTaskEvent(this.taskId, {
      type: "subagent_status",
      agentId: record.agentId,
      nickname: record.nickname,
      status: nextStatus,
      stepsDone: record.stepsDone,
      durationMs,
    });

    // Match `maybe_start_completion_watcher` in `codex-rs/core/src/agent/control.rs`:
    // inject `SubagentNotification::new(child_reference, status)` when final (except during tree teardown).
    if (notifyParent && !this.disposed && isFinalAgentStatus(nextStatus)) {
      const key = this.parentKey(record.parentAgentId);
      const queue = this.parentNotifications.get(key) ?? [];
      const filtered = queue.filter((n) => n.agentReference !== record.agentId);
      filtered.push({
        agentReference: record.agentId,
        status: nextStatus,
      });
      this.parentNotifications.set(key, filtered);
    }
  }

  private clearQueuedNotification(
    parentAgentId: string | null,
    agentId: string
  ): void {
    const key = this.parentKey(parentAgentId);
    const queue = this.parentNotifications.get(key);
    if (!queue || queue.length === 0) return;
    this.parentNotifications.set(
      key,
      queue.filter((item) => item.agentReference !== agentId)
    );
  }

  private ensureWorkerLoop(record: ManagedSubAgentRecord): void {
    if (record.workerLoopActive || record.closed || this.disposed) {
      return;
    }
    record.workerLoopActive = true;

    void (async () => {
      try {
        while (
          !record.closed &&
          !this.disposed &&
          !this.rootAbortSignal.aborted
        ) {
          const nextInput = record.pendingInputs.shift();
          if (!nextInput) {
            break;
          }

          record.interruptRequested = false;
          const turnController = new AbortController();
          record.turnAbortController = turnController;

          const onRootAbort = () => turnController.abort();
          this.rootAbortSignal.addEventListener("abort", onRootAbort, {
            once: true,
          });

          this.updateStatus(record, "running", false);

          try {
            const isFirstTurn = !record.hasCompletedFirstTurn;
            const outcome = await this.runSubAgentTurn({
              attribution: {
                agentId: record.agentId,
                agentNickname: record.nickname,
                depth: record.depth,
              },
              messages: record.messages,
              initialTaskPrompt: record.initialTaskPrompt,
              isFirstTurn,
              hasForkedContext: record.hasForkedContext,
              promptInput: nextInput.message,
              reasoning: record.reasoning,
              abortSignal: turnController.signal,
              onRecordUsage: (usage) =>
                this.onRecordUsage(usage, {
                  agentId: record.agentId,
                  nickname: record.nickname,
                }),
            });

            if (
              record.closed ||
              this.disposed ||
              this.rootAbortSignal.aborted
            ) {
              break;
            }

            if (turnController.signal.aborted && record.interruptRequested) {
              this.updateStatus(record, "interrupted", false);
              continue;
            }

            record.messages = outcome.messages;
            record.hasCompletedFirstTurn = true;
            record.stepsDone += outcome.stepsDone;

            if (record.pendingInputs.length > 0) {
              continue;
            }

            const truncatedFinal = outcome.finalText
              ? truncateText(
                  outcome.finalText,
                  tokensPolicy(MAX_SUBAGENT_RESULT_TOKENS)
                )
              : null;

            this.updateStatus(record, { completed: truncatedFinal }, true);
          } catch (err) {
            if (
              record.closed ||
              this.disposed ||
              this.rootAbortSignal.aborted
            ) {
              break;
            }
            if (turnController.signal.aborted && record.interruptRequested) {
              this.updateStatus(record, "interrupted", false);
              continue;
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            this.updateStatus(record, { errored: errMsg }, true);
          } finally {
            this.rootAbortSignal.removeEventListener("abort", onRootAbort);
            if (record.turnAbortController === turnController) {
              record.turnAbortController = null;
            }
          }
        }
      } finally {
        record.workerLoopActive = false;
        if (
          record.pendingInputs.length > 0 &&
          !record.closed &&
          !this.disposed &&
          !this.rootAbortSignal.aborted
        ) {
          this.ensureWorkerLoop(record);
        }
      }
    })();
  }

  public async spawnAgent(
    params: SpawnSubAgentParams
  ): Promise<SpawnSubAgentResult> {
    const prompt = params.message.trim();
    if (!prompt) {
      throw new RespondToModelError("Empty message can't be sent to an agent");
    }

    const childDepth = params.callerDepth + 1;
    if (childDepth > this.maxDepth) {
      throw new RespondToModelError(
        "Agent depth limit reached. Solve the task yourself."
      );
    }

    this.reserveSpawnSlot();

    const agentId = crypto.randomUUID();
    const nickname = this.allocateNickname();
    const reasoning = params.reasoningEffort
      ? resolveReasoningOption(params.reasoningEffort)
      : this.defaultReasoning;

    const hasForkedContext = Boolean(params.forkContext);
    const forkedMessages = hasForkedContext
      ? sanitizeForkedParentHistory(params.parentMessagesSnapshot)
      : [];

    const record: ManagedSubAgentRecord = {
      agentId,
      nickname,
      depth: childDepth,
      parentAgentId: params.callerAgentId,
      reasoning,
      status: "pending_init",
      closed: false,
      slotReserved: true,
      hasForkedContext,
      messages: forkedMessages,
      initialTaskPrompt: prompt,
      hasCompletedFirstTurn: false,
      pendingInputs: [
        {
          submissionId: crypto.randomUUID(),
          message: prompt,
        },
      ],
      turnAbortController: null,
      interruptRequested: false,
      workerLoopActive: false,
      stepsDone: 0,
      startedAtMs: Date.now(),
      statusListeners: new Set(),
    };

    this.agents.set(agentId, record);

    await appendTaskEvent(this.taskId, {
      type: "subagent_spawned",
      agentId,
      parentAgentId: params.callerAgentId ?? undefined,
      nickname,
      depth: childDepth,
      forkContext: hasForkedContext,
      promptPreview: prompt.slice(0, 1200),
    });

    this.ensureWorkerLoop(record);

    return {
      agent_id: agentId,
      nickname,
    };
  }

  public async sendInput(
    params: SendSubAgentInputParams
  ): Promise<SendSubAgentInputResult> {
    const prompt = params.message.trim();
    if (!prompt) {
      throw new RespondToModelError("Empty message can't be sent to an agent");
    }

    const record = this.resolveRecord(params.target);
    if (!record) {
      throw new RespondToModelError(`agent with id ${params.target} not found`);
    }
    if (record.closed || record.status === "shutdown") {
      throw new RespondToModelError(
        `agent with id ${record.agentId} is closed`
      );
    }

    const submissionId = crypto.randomUUID();
    if (params.interrupt) {
      record.pendingInputs = [{ submissionId, message: prompt }];
      if (record.turnAbortController) {
        record.interruptRequested = true;
        record.turnAbortController.abort();
      }
    } else {
      record.pendingInputs.push({ submissionId, message: prompt });
    }

    this.clearQueuedNotification(params.callerAgentId, record.agentId);
    this.ensureWorkerLoop(record);

    return { submission_id: submissionId };
  }

  public async waitAgents(
    params: WaitSubAgentsParams
  ): Promise<WaitSubAgentsResult> {
    if (!params.targets || params.targets.length === 0) {
      throw new RespondToModelError("agent ids must be non-empty");
    }

    const rawTimeout = params.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    if (rawTimeout <= 0) {
      throw new RespondToModelError("timeout_ms must be greater than zero");
    }
    const timeoutMs = Math.min(
      MAX_WAIT_TIMEOUT_MS,
      Math.max(MIN_WAIT_TIMEOUT_MS, Math.round(rawTimeout))
    );

    const resolvedTargets: Array<{
      key: string;
      record: ManagedSubAgentRecord | undefined;
    }> = params.targets.map((raw) => {
      const rec = this.resolveRecord(raw);
      return {
        key: rec ? rec.agentId : raw.trim(),
        record: rec,
      };
    });

    const collectFinalStatuses = (): Record<string, AgentStatus> => {
      const out: Record<string, AgentStatus> = {};
      for (const item of resolvedTargets) {
        if (!item.record) {
          out[item.key] = "not_found";
          continue;
        }
        if (isFinalAgentStatus(item.record.status)) {
          out[item.key] = item.record.status;
          this.clearQueuedNotification(
            params.callerAgentId,
            item.record.agentId
          );
        }
      }
      return out;
    };

    const initialFinal = collectFinalStatuses();
    if (Object.keys(initialFinal).length > 0) {
      return {
        status: initialFinal,
        timed_out: false,
      };
    }

    const liveRecords = resolvedTargets
      .map((t) => t.record)
      .filter((rec): rec is ManagedSubAgentRecord => Boolean(rec));

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanups: Array<() => void> = [];

      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        for (const fn of cleanups) fn();
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      };

      const timer = setTimeout(() => finish(), timeoutMs);
      timer.unref?.();
      cleanups.push(() => clearTimeout(timer));

      const onAbort = () =>
        finish(params.abortSignal.reason ?? new Error("wait_agent aborted"));
      if (params.abortSignal.aborted) {
        finish(params.abortSignal.reason ?? new Error("wait_agent aborted"));
        return;
      }
      params.abortSignal.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() =>
        params.abortSignal.removeEventListener("abort", onAbort)
      );

      for (const rec of liveRecords) {
        if (isFinalAgentStatus(rec.status)) {
          finish();
          return;
        }
        const listener = (st: AgentStatus) => {
          if (isFinalAgentStatus(st)) {
            finish();
          }
        };
        rec.statusListeners.add(listener);
        cleanups.push(() => rec.statusListeners.delete(listener));
      }
    });

    const finalStatuses = collectFinalStatuses();
    return {
      status: finalStatuses,
      timed_out: Object.keys(finalStatuses).length === 0,
    };
  }

  public async closeAgent(
    callerAgentId: string | null,
    target: string
  ): Promise<CloseSubAgentResult> {
    const record = this.resolveRecord(target);
    if (!record) {
      throw new RespondToModelError(`agent with id ${target} not found`);
    }

    const previousStatus = record.status;
    if (!record.closed) {
      record.closed = true;
      record.pendingInputs = [];
      if (record.turnAbortController) {
        record.turnAbortController.abort();
      }
      this.releaseSpawnedThread(record);
      this.clearQueuedNotification(callerAgentId, record.agentId);
      this.updateStatus(record, "shutdown", false);
    }

    return {
      previous_status: previousStatus,
    };
  }

  public async resumeAgent(
    callerAgentId: string | null,
    callerDepth: number,
    id: string
  ): Promise<ResumeSubAgentResult> {
    const childDepth = callerDepth + 1;
    if (childDepth > this.maxDepth) {
      throw new RespondToModelError(
        "Agent depth limit reached. Solve the task yourself."
      );
    }

    const record = this.resolveRecord(id);
    if (!record) {
      throw new RespondToModelError(`agent with id ${id} not found`);
    }

    if (record.closed) {
      this.reserveSpawnSlot();
      record.slotReserved = true;
      record.closed = false;
      const restoredStatus: AgentStatus = record.hasCompletedFirstTurn
        ? { completed: null }
        : "pending_init";
      this.clearQueuedNotification(callerAgentId, record.agentId);
      this.updateStatus(record, restoredStatus, false);
    }

    return {
      status: record.status,
    };
  }

  public listSnapshots(): SubAgentSummarySnapshot[] {
    return Array.from(this.agents.values()).map((rec) => ({
      agentId: rec.agentId,
      nickname: rec.nickname,
      depth: rec.depth,
      status: rec.status,
      closed: rec.closed,
      stepsDone: rec.stepsDone,
    }));
  }

  public drainParentNotifications(
    parentAgentId: string | null
  ): SubagentNotificationRecord[] {
    const key = this.parentKey(parentAgentId);
    const queued = this.parentNotifications.get(key);
    if (!queued || queued.length === 0) {
      return [];
    }
    this.parentNotifications.delete(key);
    return queued;
  }

  public disposeAll(): void {
    this.disposed = true;
    for (const rec of this.agents.values()) {
      rec.closed = true;
      rec.pendingInputs = [];
      if (rec.turnAbortController) {
        rec.turnAbortController.abort();
        rec.turnAbortController = null;
      }
      this.releaseSpawnedThread(rec);
    }
    this.parentNotifications.clear();
  }
}
