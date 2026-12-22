import path from "node:path";
import {
  streamText,
  tokenUsage,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  type ToolResultPart,
} from "ai";

import {
  AutoCompactWindowTracker,
  compactMessagesIfNeeded,
  estimateMessagesTokens,
} from "@/lib/agent/compaction";
import type { TurnDiffTracker } from "@/lib/agent/diff-tracker";
import {
  MultiAgentManager,
  type SubAgentTurnRunnerInput,
} from "@/lib/agent/multi-agent/manager";
import {
  formatSubagentNotificationXml,
  type IMultiAgentController,
  type SubAgentAttribution,
} from "@/lib/agent/multi-agent/types";
import { AsyncRwLock } from "@/lib/agent/parallel";
import { buildInitialPrompt, buildSystemPrompt } from "@/lib/agent/prompts";
import type { ReasoningOption } from "@/lib/agent/provider";
import {
  computeStreamRetryDecision,
  isContextWindowExceededError,
  isReasoningUnsupportedError,
  isVisionUnsupportedError,
  MAX_SAMPLING_RETRIES,
  sleepWithAbort,
} from "@/lib/agent/retry";
import type {
  IncomingToolCall,
  MultimodalImageAttachment,
} from "@/lib/agent/router";
import { createCodexToolRouter } from "@/lib/agent/tools";
import type { UnifiedExecProcessManager } from "@/lib/agent/unified-exec";
import { renderEnvironmentContextXml } from "@/lib/agent/world-state";
import {
  getAgentMaxDepth,
  getAgentMaxSteps,
  getAgentMaxThreads,
  getContextCompactThreshold,
  getContextKeepRecentExchanges,
  getSubAgentMaxSteps,
} from "@/lib/config/env";
import type { SubAgentEventAttribution, TaskMeta } from "@/lib/storage/types";
import {
  appendTaskEvent,
  readTaskMeta,
  updateTaskMeta,
} from "@/lib/storage/workspace";

/**
 * Codex-aligned Explicit Turn & Sampling Loop (`codex-rs/core/src/session/turn.rs`).
 *
 * Powers both the root orchestrator thread and spawned background Swarm sub-agents with:
 * - Real-time throttled `reasoning_delta` and `assistant_text_delta` streaming
 * - `AsyncRwLock`-synchronized parallel/exclusive tool dispatch (`ToolRouter`)
 * - Optional autonomous Multi-Agent Swarm collaboration (`spawn_agent`, `wait_agent`, `send_input`, `close_agent`, `resume_agent`, `list_agents`)
 * - Asynchronous `<subagent_notification>` context delivery
 * - Direct multimodal `view_image` attachment injection with automatic text-only fallback
 * - Exponential backoff retry (`429` / `5xx` / transient socket drops) & reasoning auto-downgrade
 * - Mid-turn & overflow-triggered Checkpoint Compaction with `<environment_context>` reinjection
 * - Step-budget reminders & missing-report completion guard (root thread)
 */

const STREAM_DELTA_FLUSH_INTERVAL_MS = 280;

function summarizeLogValue(value: unknown, maxLen = 8000): unknown {
  if (typeof value === "string") {
    return value.length > maxLen
      ? `${value.slice(0, maxLen)}\n…[truncated ${value.length - maxLen} chars]`
      : value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 80).map((item) => summarizeLogValue(item, 2000));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = summarizeLogValue(
        v,
        k === "output" || k === "patch" || k === "diff" ? 16_000 : 4_000
      );
    }
    return out;
  }
  return value;
}

function stripTrailingVisionMessages(messages: ModelMessage[]): ModelMessage[] {
  const cleaned: ModelMessage[] = [];
  for (const msg of messages) {
    if (
      msg.role === "user" &&
      Array.isArray(msg.content) &&
      msg.content.some((p) => p.type === "file" || p.type === "image")
    ) {
      continue;
    }
    if (msg.role === "tool" && Array.isArray(msg.content)) {
      const updatedToolParts = msg.content.map((part) => {
        if (part.type === "tool-result" && part.toolName === "view_image") {
          return {
            ...part,
            output: {
              type: "error-text" as const,
              value:
                "view_image is not supported by this model endpoint; please use Python (`Pillow`, `imagehash`, `numpy`) via `exec_command` for quantitative image analysis.",
            },
          };
        }
        return part;
      });
      cleaned.push({ ...msg, content: updatedToolParts });
      continue;
    }
    cleaned.push(msg);
  }
  return cleaned;
}

interface SingleSamplingOutcome {
  responseMessages: ModelMessage[];
  toolCalls: IncomingToolCall[];
  usage: LanguageModelUsage | undefined;
  stepText: string;
}

interface InternalSubAgentLoopContext {
  attribution: SubAgentAttribution;
  initialMessages: ModelMessage[];
  initialTaskPrompt: string;
  isFirstTurn: boolean;
  hasForkedContext: boolean;
  promptInput: string;
  sharedPatchLock: AsyncRwLock;
  sharedVisionState: { supported: boolean };
  multiAgentController: IMultiAgentController;
  onRecordGlobalUsage: (usage: LanguageModelUsage) => Promise<void> | void;
}

export interface RunCodexTurnLoopParams {
  taskId: string;
  taskDir: string;
  meta: TaskMeta;
  model: LanguageModel;
  reasoning: ReasoningOption;
  execManager: UnifiedExecProcessManager;
  diffTracker: TurnDiffTracker;
  abortSignal: AbortSignal;
  maxDepth?: number;
  maxThreads?: number;
  /** Internal context supplied when running a spawned child sub-agent turn. */
  subagentContext?: InternalSubAgentLoopContext;
}

export interface RunCodexTurnLoopResult {
  reportPublished: boolean;
  finalText: string;
  stepsDone: number;
  messages: ModelMessage[];
}

export async function runCodexTurnLoop(
  params: RunCodexTurnLoopParams
): Promise<RunCodexTurnLoopResult> {
  const subCtx = params.subagentContext;
  const isSubAgent = Boolean(subCtx);

  const maxSteps = isSubAgent ? getSubAgentMaxSteps() : getAgentMaxSteps();
  const effectiveMaxDepth = params.maxDepth ?? getAgentMaxDepth();
  const callerDepth = subCtx ? subCtx.attribution.depth : 0;
  const callerAgentId = subCtx ? subCtx.attribution.agentId : null;
  const multiAgentEnabled =
    effectiveMaxDepth > 0 && callerDepth + 1 <= effectiveMaxDepth;
  const compactThreshold = getContextCompactThreshold();
  const keepRecentExchanges = getContextKeepRecentExchanges();

  const patchLock = subCtx?.sharedPatchLock ?? new AsyncRwLock();
  const visionState = subCtx?.sharedVisionState ?? { supported: true };
  const globalUsageTracker = tokenUsage();
  const localUsageTracker = tokenUsage();

  const recordUsage = async (
    u: LanguageModelUsage,
    stepNum: number,
    label?: string
  ) => {
    localUsageTracker.record(u, { stepNumber: stepNum, label });
    if (subCtx) {
      await subCtx.onRecordGlobalUsage(u);
    } else {
      globalUsageTracker.record(u, { stepNumber: stepNum, label });
    }
  };

  let ownsMultiAgentManager = false;
  let multiAgentController: IMultiAgentController;

  if (subCtx) {
    multiAgentController = subCtx.multiAgentController;
  } else {
    ownsMultiAgentManager = true;
    const manager = new MultiAgentManager({
      taskId: params.taskId,
      defaultReasoning: params.reasoning,
      rootAbortSignal: params.abortSignal,
      maxDepth: effectiveMaxDepth,
      maxThreads: params.maxThreads ?? getAgentMaxThreads(),
      onRecordUsage: async (u, childMeta) => {
        globalUsageTracker.record(u, {
          label: `subagent:${childMeta.nickname}`,
        });
        await updateTaskMeta(params.taskId, {
          totalTokens: globalUsageTracker.totals.totalTokens,
        });
      },
      runSubAgentTurn: async (childInput: SubAgentTurnRunnerInput) => {
        const childRes = await runCodexTurnLoop({
          taskId: params.taskId,
          taskDir: params.taskDir,
          meta: params.meta,
          model: params.model,
          reasoning: childInput.reasoning,
          execManager: params.execManager,
          diffTracker: params.diffTracker,
          abortSignal: childInput.abortSignal,
          maxDepth: effectiveMaxDepth,
          subagentContext: {
            attribution: childInput.attribution,
            initialMessages: childInput.messages,
            initialTaskPrompt: childInput.initialTaskPrompt,
            isFirstTurn: childInput.isFirstTurn,
            hasForkedContext: childInput.hasForkedContext,
            promptInput: childInput.promptInput,
            sharedPatchLock: patchLock,
            sharedVisionState: visionState,
            multiAgentController: manager,
            onRecordGlobalUsage: childInput.onRecordUsage,
          },
        });
        return {
          messages: childRes.messages,
          finalText: childRes.finalText,
          stepsDone: childRes.stepsDone,
        };
      },
    });
    multiAgentController = manager;
  }

  const subagentEventMeta: SubAgentEventAttribution = subCtx
    ? {
        agentId: subCtx.attribution.agentId,
        agentNickname: subCtx.attribution.agentNickname,
      }
    : {};

  let reportPublished = false;
  let activeReasoning: ReasoningOption = params.reasoning;
  let stepsDone = 0;
  let finalText = "";
  let lastReportedInputTokens: number | undefined;
  let compactionCount = params.meta.compactionCount ?? 0;
  let finalizeNudgeCount = 0;
  let budgetReminderInjected = false;

  const windowTracker = new AutoCompactWindowTracker();
  let messages: ModelMessage[] = [];

  try {
    const router = createCodexToolRouter({
      taskId: params.taskId,
      taskDir: params.taskDir,
      execManager: params.execManager,
      diffTracker: params.diffTracker,
      patchLock,
      hasJournalGuidelines: params.meta.hasJournalGuidelines,
      isVisionSupported: () => visionState.supported,
      onReportPublished: () => {
        reportPublished = true;
      },
      subagent: subCtx?.attribution,
      multiAgent: multiAgentEnabled
        ? {
            controller: multiAgentController,
            callerAgentId,
            callerDepth,
            getParentMessages: () => messages,
          }
        : undefined,
    });

    const toolDeclarations = router.toAiSdkToolDeclarations();
    // Match `build_agent_spawn_config` in `codex-rs/core/src/agent/child_config.rs`:
    // children inherit parent base instructions (omitting root-only plan/report sections per `without_update_plan_instructions`).
    const systemInstructions = buildSystemPrompt(params.meta, {
      isSubAgent,
      enableMultiAgent: multiAgentEnabled,
    });

    const initialEnvXml = await renderEnvironmentContextXml({
      taskDir: params.taskDir,
      meta: params.meta,
      execManager: params.execManager,
      subagents:
        !isSubAgent && effectiveMaxDepth > 0
          ? multiAgentController.listSnapshots()
          : undefined,
    });

    let pinnedInitialUserPrompt: string;

    if (subCtx) {
      pinnedInitialUserPrompt = `${initialEnvXml}\n\n${subCtx.initialTaskPrompt}`;
      if (subCtx.isFirstTurn && !subCtx.hasForkedContext) {
        messages = [
          {
            role: "user",
            content: `${initialEnvXml}\n\n${subCtx.promptInput}`,
          },
        ];
      } else {
        messages = [
          ...subCtx.initialMessages,
          {
            role: "user",
            content: subCtx.promptInput,
          },
        ];
      }
    } else {
      pinnedInitialUserPrompt = buildInitialPrompt(params.meta, initialEnvXml);
      messages = [
        {
          role: "user",
          content: pinnedInitialUserPrompt,
        },
      ];
    }

    const drainSubagentNotificationsIntoContext = () => {
      const notifications =
        multiAgentController.drainParentNotifications(callerAgentId);
      if (notifications.length === 0) return;
      messages.push({
        role: "user",
        content: notifications.map(formatSubagentNotificationXml).join("\n"),
      });
    };

    const runCompactionPass = async (
      stepNum: number,
      overrideThreshold?: number
    ): Promise<boolean> => {
      const latestMeta = (await readTaskMeta(params.taskId)) ?? params.meta;
      const freshEnvXml = await renderEnvironmentContextXml({
        taskDir: params.taskDir,
        meta: latestMeta,
        execManager: params.execManager,
        subagents:
          !isSubAgent && effectiveMaxDepth > 0
            ? multiAgentController.listSnapshots()
            : undefined,
      });

      const compactResult = await compactMessagesIfNeeded({
        messages,
        model: params.model,
        contextWindow: params.meta.contextWindow,
        thresholdRatio: overrideThreshold ?? compactThreshold,
        keepRecentExchanges: overrideThreshold
          ? Math.min(2, keepRecentExchanges)
          : keepRecentExchanges,
        lastReportedInputTokens: overrideThreshold
          ? params.meta.contextWindow
          : lastReportedInputTokens,
        instructionsText: systemInstructions,
        pinnedInitialUserPrompt,
        freshEnvironmentContextXml: freshEnvXml,
        windowTracker,
        abortSignal: params.abortSignal,
        onRecordUsage: (u) => {
          void recordUsage(u, stepNum, "compaction");
        },
      });

      if (!compactResult.compacted) {
        return false;
      }

      messages = compactResult.messages;
      lastReportedInputTokens = compactResult.afterTokensEstimate;

      if (!isSubAgent) {
        compactionCount += 1;
        await updateTaskMeta(params.taskId, {
          compactionCount,
          contextTokens: compactResult.afterTokensEstimate,
          contextEstimated: true,
          totalTokens: globalUsageTracker.totals.totalTokens,
        });
      }

      await appendTaskEvent(params.taskId, {
        type: "compaction",
        step: stepNum,
        beforeTokens: compactResult.beforeTokens,
        afterTokensEstimate: compactResult.afterTokensEstimate,
        contextWindow: params.meta.contextWindow,
        compactedMessages: compactResult.compactedMessages,
        keptMessages: compactResult.keptMessages,
        summaryPreview: compactResult.summaryPreview,
        ...subagentEventMeta,
      });

      return true;
    };

    const sampleSingleStep = async (
      stepNum: number
    ): Promise<SingleSamplingOutcome> => {
      let attempt = 0;
      let emergencyCompacted = false;

      while (true) {
        if (params.abortSignal.aborted) {
          throw new Error("Task aborted");
        }

        let reasoningFull = "";
        let reasoningPendingDelta = "";
        let textFull = "";
        let textPendingDelta = "";
        let reasoningCommitted = false;
        let textCommitted = false;

        let deltaTimer: ReturnType<typeof setInterval> | null = null;

        const flushPendingDeltas = async () => {
          if (reasoningPendingDelta) {
            const chunk = reasoningPendingDelta;
            reasoningPendingDelta = "";
            await appendTaskEvent(params.taskId, {
              type: "reasoning_delta",
              step: stepNum,
              delta: chunk,
              ...subagentEventMeta,
            });
          }
          if (textPendingDelta) {
            const chunk = textPendingDelta;
            textPendingDelta = "";
            await appendTaskEvent(params.taskId, {
              type: "assistant_text_delta",
              step: stepNum,
              delta: chunk,
              ...subagentEventMeta,
            });
          }
        };

        const commitReasoning = async () => {
          if (reasoningCommitted) return;
          await flushPendingDeltas();
          const trimmed = reasoningFull.trim();
          if (trimmed) {
            reasoningCommitted = true;
            await appendTaskEvent(params.taskId, {
              type: "reasoning",
              step: stepNum,
              text: trimmed,
              ...subagentEventMeta,
            });
          }
        };

        const commitText = async () => {
          if (textCommitted) return;
          await flushPendingDeltas();
          const trimmed = textFull.trim();
          if (trimmed) {
            textCommitted = true;
            await appendTaskEvent(params.taskId, {
              type: "assistant_text",
              step: stepNum,
              text: trimmed,
              ...subagentEventMeta,
            });
          }
        };

        try {
          const streamResult = streamText({
            model: params.model,
            instructions: systemInstructions,
            messages,
            tools: toolDeclarations,
            reasoning: activeReasoning,
            abortSignal: params.abortSignal,
          });

          deltaTimer = setInterval(() => {
            void flushPendingDeltas();
          }, STREAM_DELTA_FLUSH_INTERVAL_MS);
          deltaTimer.unref?.();

          for await (const part of streamResult.stream) {
            if (params.abortSignal.aborted) break;

            switch (part.type) {
              case "reasoning-delta": {
                reasoningFull += part.text;
                reasoningPendingDelta += part.text;
                break;
              }
              case "reasoning-end": {
                await commitReasoning();
                break;
              }
              case "text-delta": {
                textFull += part.text;
                textPendingDelta += part.text;
                break;
              }
              case "text-end": {
                await commitText();
                break;
              }
              case "error": {
                throw part.error instanceof Error
                  ? part.error
                  : new Error(String(part.error));
              }
              default:
                break;
            }
          }

          if (deltaTimer) {
            clearInterval(deltaTimer);
            deltaTimer = null;
          }

          await commitReasoning();
          await commitText();

          const [rawToolCalls, responseMessages, stepUsage] = await Promise.all([
            streamResult.toolCalls,
            streamResult.responseMessages,
            streamResult.usage,
          ]);

          const toolCalls: IncomingToolCall[] = rawToolCalls.map((tc) => ({
            toolCallId: tc.toolCallId,
            toolName: tc.toolName,
            input: tc.input,
          }));

          return {
            responseMessages: responseMessages as ModelMessage[],
            toolCalls,
            usage: stepUsage,
            stepText: textFull.trim(),
          };
        } catch (err) {
          if (deltaTimer) {
            clearInterval(deltaTimer);
            deltaTimer = null;
          }

          if (params.abortSignal.aborted) {
            throw err;
          }

          // 1. Automatic reasoning downgrade when endpoint rejects `reasoning` / `thinking` params.
          if (
            activeReasoning !== undefined &&
            isReasoningUnsupportedError(err)
          ) {
            activeReasoning = undefined;
            if (!isSubAgent) {
              await appendTaskEvent(params.taskId, {
                type: "status",
                status: "running",
                stage: "inspect",
                message:
                  "当前模型接口不支持显式 Thinking Level 参数，已自动切换为默认推理模式继续执行…",
              });
            }
            continue;
          }

          // 2. Automatic vision downgrade when a text-only endpoint rejects `image_url` messages.
          if (visionState.supported && isVisionUnsupportedError(err)) {
            visionState.supported = false;
            messages = stripTrailingVisionMessages(messages);
            if (!isSubAgent) {
              await appendTaskEvent(params.taskId, {
                type: "status",
                status: "running",
                stage: "figure_audit",
                message:
                  "当前模型接口不支持多模态图像输入，已自动切换为 Python 定量图像分析模式继续核查…",
              });
            }
            continue;
          }

          // 3. Emergency mid-step compaction if provider reports context window overflow.
          if (!emergencyCompacted && isContextWindowExceededError(err)) {
            emergencyCompacted = true;
            const compacted = await runCompactionPass(stepNum, 0.35);
            if (compacted) {
              continue;
            }
          }

          // 4. Codex exponential backoff retry for transient 429 / 5xx / network stream drops.
          attempt += 1;
          const decision = computeStreamRetryDecision(err, attempt);
          if (!decision.shouldRetry) {
            throw err;
          }

          await appendTaskEvent(params.taskId, {
            type: "retry",
            step: stepNum,
            attempt,
            maxAttempts: MAX_SAMPLING_RETRIES,
            delayMs: decision.delayMs,
            reason: decision.reason,
            ...subagentEventMeta,
          });

          await sleepWithAbort(decision.delayMs, params.abortSignal);
        }
      }
    };

    for (let step = 1; step <= maxSteps; step += 1) {
      if (params.abortSignal.aborted) break;

      drainSubagentNotificationsIntoContext();

      if (step > 1) {
        await runCompactionPass(step);
      }

      if (!isSubAgent) {
        if (
          Number.isFinite(maxSteps) &&
          !reportPublished &&
          !budgetReminderInjected &&
          maxSteps >= 8 &&
          step >= maxSteps - 3
        ) {
          budgetReminderInjected = true;
          messages.push({
            role: "user",
            content: `<turn_budget_notice>\n注意：当前审查剩余步数仅剩 ${
              maxSteps - step + 1
            } 步，且尚未调用 publish_report。请立即整合已完成的代码核查与子智能体结果，写入 work/report-data.json 并调用 publish_report 完成报告校验与发布。\n</turn_budget_notice>`,
          });
        }
      } else if (
        Number.isFinite(maxSteps) &&
        !budgetReminderInjected &&
        maxSteps >= 6 &&
        step >= maxSteps - 1
      ) {
        budgetReminderInjected = true;
        messages.push({
          role: "user",
          content:
            "<turn_budget_notice>\n注意：当前子智能体核查步数即将用尽。请立即停止发起新探查，基于已获得的定量核验结果直接输出结构化中文汇报回复主智能体。\n</turn_budget_notice>",
        });
      }

      await appendTaskEvent(params.taskId, {
        type: "step_start",
        step,
        ...subagentEventMeta,
      });

      const preparedEstimate = estimateMessagesTokens(
        messages,
        systemInstructions
      );

      const sampled = await sampleSingleStep(step);
      if (params.abortSignal.aborted) break;

      stepsDone = step;
      if (sampled.stepText) {
        finalText = sampled.stepText;
      }

      if (sampled.usage) {
        await recordUsage(sampled.usage, step);
      }
      const reportedInput = sampled.usage?.inputTokens ?? 0;
      const estimated = reportedInput <= 0;
      const displayInputTokens = estimated ? preparedEstimate : reportedInput;
      lastReportedInputTokens = estimated ? undefined : reportedInput;

      if (!isSubAgent) {
        await updateTaskMeta(params.taskId, {
          stepCount: stepsDone,
          contextTokens: displayInputTokens,
          contextEstimated: estimated,
          totalTokens: globalUsageTracker.totals.totalTokens,
          compactionCount,
        });

        await appendTaskEvent(params.taskId, {
          type: "context_usage",
          step: stepsDone,
          inputTokens: displayInputTokens,
          contextWindow: params.meta.contextWindow,
          totalTokens: globalUsageTracker.totals.totalTokens,
          estimated,
        });
      }

      if (sampled.responseMessages.length > 0) {
        messages.push(...sampled.responseMessages);
      }

      // No tool calls requested -> check completion condition.
      if (sampled.toolCalls.length === 0) {
        if (isSubAgent) {
          break;
        }
        if (reportPublished) {
          break;
        }
        if (finalizeNudgeCount < 2 && step < maxSteps) {
          finalizeNudgeCount += 1;
          messages.push({
            role: "user",
            content:
              "你尚未调用 `publish_report` 发布最终审查报告。请立即确保 `work/report-data.json` 已写入完整核查数据，并调用 `publish_report` 工具生成独立 HTML 报告。",
          });
          continue;
        }
        break;
      }

      // Dispatch all tool calls through our Codex `ToolRouter` (`AsyncRwLock` parallel / exclusive).
      const outcomes = await router.dispatchToolBatch({
        calls: sampled.toolCalls,
        step,
        abortSignal: params.abortSignal,
        onToolStart: async (call) => {
          await appendTaskEvent(params.taskId, {
            type: "tool_call",
            step,
            toolCallId: call.toolCallId,
            toolName: call.toolName,
            input: summarizeLogValue(call.input),
            ...subagentEventMeta,
          });
        },
        onToolEnd: async (outcome) => {
          await appendTaskEvent(params.taskId, {
            type: "tool_result",
            step,
            toolCallId: outcome.toolCallId,
            toolName: outcome.toolName,
            durationMs: outcome.durationMs,
            success: outcome.success,
            output: summarizeLogValue(outcome.logOutput),
            ...subagentEventMeta,
          });
        },
      });

      if (params.abortSignal.aborted) break;

      const toolResultParts: ToolResultPart[] = outcomes.map((o) => ({
        type: "tool-result",
        toolCallId: o.toolCallId,
        toolName: o.toolName,
        output: o.success
          ? { type: "text", value: o.modelText }
          : { type: "error-text", value: o.modelText },
      }));

      messages.push({
        role: "tool",
        content: toolResultParts,
      });

      // Inject multimodal image attachments requested by `view_image` in this batch.
      const attachments: MultimodalImageAttachment[] = outcomes
        .map((o) => o.imageAttachment)
        .filter((att): att is MultimodalImageAttachment => Boolean(att));

      if (attachments.length > 0 && visionState.supported) {
        messages.push({
          role: "user",
          content: attachments.flatMap((att) => [
            {
              type: "text" as const,
              text: `<viewed_image path="${att.path}"${
                att.width && att.height
                  ? ` dimensions="${att.width}x${att.height}"`
                  : ""
              } />`,
            },
            {
              type: "file" as const,
              mediaType: att.mediaType,
              filename: path.basename(att.path),
              data: {
                type: "data" as const,
                data: att.data,
              },
            },
          ]),
        });
      }
    }

    return {
      reportPublished,
      finalText,
      stepsDone,
      messages,
    };
  } finally {
    if (ownsMultiAgentManager) {
      multiAgentController.disposeAll();
    }
  }
}
