import {
  createSummaryMessage,
  extractSummary,
  generateText,
  mapToolResults,
  splitMessages,
  validateModelMessages,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
} from "ai";

import { isContextWindowExceededError } from "@/lib/agent/retry";
import { approxTokenCount } from "@/lib/agent/truncation";

/**
 * Codex Memento-style Context Checkpoint Compaction.
 *
 * Ports:
 * - `codex-rs/core/src/compact.rs` (`run_compact_task_inner_impl`, overflow item-removal retry, context reinjection)
 * - `codex-rs/core/src/state/auto_compact_window.rs` (`AutoCompactWindow`)
 * - `codex-rs/prompts/templates/compact/prompt.md` & `summary_prefix.md`
 */

const MAX_OLDER_TOOL_OUTPUT_CHARS = 1800;

/**
 * Adapted directly from `codex-rs/prompts/templates/compact/summary_prefix.md`.
 */
export const CODEX_SUMMARY_PREFIX =
  "Another language model started to solve this scientific data audit task and produced a checkpoint summary of its verified findings and workspace state. You retain full access to all files, scripts, plots, and partial report JSON already written under `work/` in the workspace. Use this checkpoint to build directly on the completed work and avoid re-running redundant file parsing or calculations. Here is the handoff summary:";

/**
 * Adapted directly from `codex-rs/prompts/templates/compact/prompt.md` with scientific audit precision constraints.
 */
const CODEX_SUMMARIZATION_PROMPT = `You are performing a CONTEXT CHECKPOINT COMPACTION. Create a high-density handoff summary (in Simplified Chinese) for the next LLM step that will resume this scientific paper data audit.

Include accurately (NEVER invent or alter any numbers):
1. **Current Progress & Active Plan**: Which files in \`input/\` and \`guidelines.txt\` have been parsed, and which steps of \`update_plan\` are completed vs pending.
2. **Verified Data Matrix Facts**: Exact manuscript claims vs Python recomputed values (sample size n, Mean, SD/SEM, test statistics, p-values, formulas) along with exact file/Sheet/row-col coordinates.
3. **Discovered Issues & Image Forensics**: Confirmed discrepancies, duplicated blocks, formula overrides, perceptual hash matches, or \`view_image\` visual findings with exact evidence.
4. **Workspace \`work/\` Artifacts**: Exact paths of scripts, intermediate JSONs, generated \`work/plots/*.png\` figures, and whether \`work/report-data.json\` has been drafted or published via \`publish_report\`.
5. **Clear Next Steps**: What specific checks or report publication steps remain to finish the task.

Be concise, structured, and focused on seamless continuation without duplicating completed work.`;

export class AutoCompactWindowTracker {
  private windowNum = 0;
  private prefillTokens: { kind: "server" | "estimated"; tokens: number } | null =
    null;

  get windowNumber(): number {
    return this.windowNum;
  }

  get prefillInputTokens(): number | null {
    return this.prefillTokens?.tokens ?? null;
  }

  recordServerObservedUsage(inputTokens: number): void {
    if (inputTokens <= 0) return;
    if (this.prefillTokens?.kind !== "server") {
      this.prefillTokens = { kind: "server", tokens: inputTokens };
    }
  }

  recordEstimatedPrefill(tokens: number): void {
    if (tokens <= 0 || this.prefillTokens?.kind === "server") return;
    this.prefillTokens = { kind: "estimated", tokens };
  }

  advanceWindow(newEstimatedPrefill: number): number {
    this.windowNum += 1;
    this.prefillTokens = {
      kind: "estimated",
      tokens: Math.max(0, newEstimatedPrefill),
    };
    return this.windowNum;
  }
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  // Combine UTF-8 byte-based Codex estimate (4 bytes/token) with CJK char awareness.
  const byteEstimate = approxTokenCount(text);
  const charEstimate = Math.ceil(text.length / 2.8);
  return Math.max(byteEstimate, charEstimate);
}

function estimateMessageContentTokens(
  content: ModelMessage["content"]
): number {
  if (typeof content === "string") {
    return estimateTextTokens(content);
  }
  if (!Array.isArray(content)) {
    return 0;
  }
  let total = 0;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const rec = part as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") {
      total += estimateTextTokens(rec.text);
    } else if (rec.type === "reasoning" && typeof rec.text === "string") {
      total += estimateTextTokens(rec.text);
    } else if (rec.type === "image" || rec.type === "file") {
      total += 1100;
    } else {
      try {
        total += estimateTextTokens(JSON.stringify(rec));
      } catch {
        total += 128;
      }
    }
  }
  return total;
}

export function estimateMessagesTokens(
  messages: readonly ModelMessage[],
  instructionsText = ""
): number {
  let tokens = estimateTextTokens(instructionsText);
  for (const msg of messages) {
    tokens += 8 + estimateMessageContentTokens(msg.content);
  }
  return tokens;
}

function compactMiddlePreview(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  const head = Math.floor(maxChars * 0.5);
  const tail = maxChars - head;
  return `${raw.slice(0, head)}\n…[${
    raw.length - maxChars
  } chars trimmed from older tool output; workspace files under work/ remain intact]…\n${raw.slice(
    raw.length - tail
  )}`;
}

/**
 * Trims oversized tool outputs in older exchanges (> 2 exchanges behind the head)
 * and strips inline binary image blobs from older user image-attachment messages
 * before compaction summarization.
 */
export function trimOlderToolOutputs<M extends ModelMessage = ModelMessage>(
  messages: readonly M[]
): M[] {
  return mapToolResults(messages, ({ output, exchangesFromEnd }) => {
    if (exchangesFromEnd < 2) {
      return undefined;
    }
    if (
      output.type === "text" &&
      output.value.length > MAX_OLDER_TOOL_OUTPUT_CHARS
    ) {
      return {
        type: "text",
        value: compactMiddlePreview(output.value, MAX_OLDER_TOOL_OUTPUT_CHARS),
      };
    }
    if (output.type === "json") {
      let serialized = "";
      try {
        serialized = JSON.stringify(output.value);
      } catch {
        return undefined;
      }
      if (serialized.length > MAX_OLDER_TOOL_OUTPUT_CHARS) {
        return {
          type: "text",
          value: compactMiddlePreview(serialized, MAX_OLDER_TOOL_OUTPUT_CHARS),
        };
      }
    }
    return undefined;
  });
}

/**
 * Replaces binary image `file`/`image` parts in older history being sent to the
 * summarization prompt with lightweight text placeholders so binary payloads
 * don't blow up the compactor's context window.
 */
function stripBinaryMediaForCompactor(
  messages: readonly ModelMessage[]
): ModelMessage[] {
  return messages.map((msg) => {
    if (msg.role !== "user" || !Array.isArray(msg.content)) {
      return msg;
    }
    let changed = false;
    const nextParts = msg.content.map((part) => {
      if (part.type === "image") {
        changed = true;
        return {
          type: "text" as const,
          text: "[Previously viewed workspace image omitted during compaction]",
        };
      }
      if (
        part.type === "file" &&
        typeof part.mediaType === "string" &&
        part.mediaType.startsWith("image")
      ) {
        changed = true;
        return {
          type: "text" as const,
          text: `[Previously viewed workspace image (${
            part.filename ?? part.mediaType
          }) omitted during compaction]`,
        };
      }
      return part;
    });
    return changed ? { ...msg, content: nextParts } : msg;
  });
}

export interface CompactMessagesParams {
  messages: readonly ModelMessage[];
  model: LanguageModel;
  contextWindow: number;
  thresholdRatio: number;
  keepRecentExchanges: number;
  lastReportedInputTokens?: number;
  instructionsText?: string;
  pinnedInitialUserPrompt?: string;
  freshEnvironmentContextXml?: string;
  windowTracker?: AutoCompactWindowTracker;
  abortSignal?: AbortSignal;
  onRecordUsage?: (usage: LanguageModelUsage) => void;
}

export type CompactMessagesResult =
  | {
      compacted: false;
      messages: readonly ModelMessage[];
      currentTokens: number;
      estimated: boolean;
    }
  | {
      compacted: true;
      messages: ModelMessage[];
      beforeTokens: number;
      afterTokensEstimate: number;
      compactedMessages: number;
      keptMessages: number;
      windowNumber: number;
      summaryPreview: string;
    };

export async function compactMessagesIfNeeded(
  params: CompactMessagesParams
): Promise<CompactMessagesResult> {
  const instructionsText = params.instructionsText ?? "";
  const reportedTokens =
    typeof params.lastReportedInputTokens === "number" &&
    params.lastReportedInputTokens > 0
      ? params.lastReportedInputTokens
      : undefined;
  const currentTokens =
    reportedTokens ?? estimateMessagesTokens(params.messages, instructionsText);
  const estimated = reportedTokens === undefined;

  if (reportedTokens) {
    params.windowTracker?.recordServerObservedUsage(reportedTokens);
  } else {
    params.windowTracker?.recordEstimatedPrefill(currentTokens);
  }

  const triggerTokens = Math.floor(
    params.contextWindow * params.thresholdRatio
  );

  if (currentTokens < triggerTokens) {
    return {
      compacted: false,
      messages: params.messages,
      currentTokens,
      estimated,
    };
  }

  const trimmed = trimOlderToolOutputs(params.messages);
  const { system, custom, older, recent } = splitMessages({
    messages: trimmed,
    keepRecentExchanges: params.keepRecentExchanges,
    keepCurrentTurn: false,
  });

  if (older.length === 0) {
    const trimmedChanged = trimmed.some((m, i) => m !== params.messages[i]);
    if (trimmedChanged) {
      const checkedTrimmed = validateModelMessages({
        messages: trimmed,
        previousMessages: params.messages,
      });
      if (checkedTrimmed.valid) {
        const afterTokensEstimate = estimateMessagesTokens(
          checkedTrimmed.messages,
          instructionsText
        );
        if (afterTokensEstimate < currentTokens) {
          const winNum =
            params.windowTracker?.advanceWindow(afterTokensEstimate) ?? 1;
          return {
            compacted: true,
            messages: checkedTrimmed.messages,
            beforeTokens: currentTokens,
            afterTokensEstimate,
            compactedMessages: 0,
            keptMessages: checkedTrimmed.messages.length,
            windowNumber: winNum,
            summaryPreview:
              "已自动裁剪早期步骤中的超长工具输出（完整脚本、图表与报告草稿仍保留在工作区 work/ 目录）。",
          };
        }
      }
    }
    return {
      compacted: false,
      messages: params.messages,
      currentTokens,
      estimated,
    };
  }

  const { summary: previousSummary, messages: rawToSummarize } =
    extractSummary(older);
  let candidateToSummarize = stripBinaryMediaForCompactor(rawToSummarize);

  let summaryText = "";

  // Codex overflow self-healing loop (`codex-rs/core/src/compact.rs:385-394`):
  // If the compactor call itself hits `ContextWindowExceeded`, drop the oldest
  // items from the beginning and retry up to 4 times.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (candidateToSummarize.length === 0 && !previousSummary) {
      break;
    }
    try {
      const summaryResult = await generateText({
        model: params.model,
        abortSignal: params.abortSignal,
        instructions: CODEX_SUMMARIZATION_PROMPT,
        messages: [
          ...(previousSummary ? [previousSummary] : []),
          ...candidateToSummarize,
          {
            role: "user",
            content:
              "请执行 CONTEXT CHECKPOINT COMPACTION，输出高密度中文交接摘要，完整保留已核验指标数值、异常证据坐标、`work/` 下已有产物路径及剩余待办步骤。",
          },
        ],
      });
      params.onRecordUsage?.(summaryResult.usage);
      summaryText = summaryResult.text.trim();
      break;
    } catch (err) {
      if (params.abortSignal?.aborted) {
        throw err;
      }
      if (
        isContextWindowExceededError(err) &&
        candidateToSummarize.length > 1
      ) {
        // Drop oldest 25% (at least 1 item) and validate exchange boundaries before retrying.
        const dropCount = Math.max(
          1,
          Math.floor(candidateToSummarize.length * 0.25)
        );
        const sliced = candidateToSummarize.slice(dropCount);
        const repaired = splitMessages({
          messages: sliced,
          keepRecentExchanges: Math.max(1, sliced.length),
          keepCurrentTurn: false,
        });
        candidateToSummarize = [...repaired.older, ...repaired.recent];
        continue;
      }
      break;
    }
  }

  if (!summaryText) {
    const checkedTrimmed = validateModelMessages({
      messages: trimmed,
      previousMessages: params.messages,
    });
    if (
      checkedTrimmed.valid &&
      trimmed.some((m, i) => m !== params.messages[i])
    ) {
      const afterEst = estimateMessagesTokens(
        checkedTrimmed.messages,
        instructionsText
      );
      const winNum = params.windowTracker?.advanceWindow(afterEst) ?? 1;
      return {
        compacted: true,
        messages: checkedTrimmed.messages,
        beforeTokens: currentTokens,
        afterTokensEstimate: afterEst,
        compactedMessages: 0,
        keptMessages: checkedTrimmed.messages.length,
        windowNumber: winNum,
        summaryPreview:
          "摘要请求未返回结果，已回退为裁剪早期超长工具输出以释放上下文窗口。",
      };
    }
    return {
      compacted: false,
      messages: params.messages,
      currentTokens,
      estimated,
    };
  }

  // Re-inject refreshed `<environment_context>` + pinned goal + Codex `SUMMARY_PREFIX`,
  // matching `assemble_compaction_history` in `codex-rs/core/src/compact.rs`.
  const reinjectedBlockParts: string[] = [];
  if (params.freshEnvironmentContextXml) {
    reinjectedBlockParts.push(params.freshEnvironmentContextXml);
  }
  if (params.pinnedInitialUserPrompt) {
    const boundedGoal =
      params.pinnedInitialUserPrompt.length > 8000
        ? `${params.pinnedInitialUserPrompt.slice(0, 8000)}\n…[initial file listing truncated]…`
        : params.pinnedInitialUserPrompt;
    reinjectedBlockParts.push(`<pinned_task_goal>\n${boundedGoal}\n</pinned_task_goal>`);
  }
  reinjectedBlockParts.push(`${CODEX_SUMMARY_PREFIX}\n\n${summaryText}`);

  const summaryMessage = createSummaryMessage(reinjectedBlockParts.join("\n\n"));

  // Also strip stale binary images from `recent` except the very last exchange so multimodal
  // payloads don't accumulate indefinitely across compaction windows.
  const cleanedRecent =
    recent.length > 3
      ? [
          ...stripBinaryMediaForCompactor(recent.slice(0, -2)),
          ...recent.slice(-2),
        ]
      : recent;

  const candidateNext: ModelMessage[] = [
    ...system,
    ...custom,
    summaryMessage,
    ...cleanedRecent,
  ];

  const checked = validateModelMessages({
    messages: candidateNext,
    previousMessages: params.messages,
  });

  if (!checked.valid) {
    const fallbackTrimmed = validateModelMessages({
      messages: trimmed,
      previousMessages: params.messages,
    });
    if (
      fallbackTrimmed.valid &&
      trimmed.some((m, i) => m !== params.messages[i])
    ) {
      const afterEst = estimateMessagesTokens(
        fallbackTrimmed.messages,
        instructionsText
      );
      const winNum = params.windowTracker?.advanceWindow(afterEst) ?? 1;
      return {
        compacted: true,
        messages: fallbackTrimmed.messages,
        beforeTokens: currentTokens,
        afterTokensEstimate: afterEst,
        compactedMessages: 0,
        keptMessages: fallbackTrimmed.messages.length,
        windowNumber: winNum,
        summaryPreview:
          "已裁剪早期超长工具输出以压缩上下文（保持完整工具调用配对结构）。",
      };
    }
    return {
      compacted: false,
      messages: params.messages,
      currentTokens,
      estimated,
    };
  }

  const afterTokensEstimate = estimateMessagesTokens(
    checked.messages,
    instructionsText
  );
  const windowNumber =
    params.windowTracker?.advanceWindow(afterTokensEstimate) ?? 1;

  return {
    compacted: true,
    messages: checked.messages,
    beforeTokens: currentTokens,
    afterTokensEstimate,
    compactedMessages: older.length,
    keptMessages: cleanedRecent.length,
    windowNumber,
    summaryPreview: summaryText.slice(0, 900),
  };
}
