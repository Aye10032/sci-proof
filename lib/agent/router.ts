import { tool, type ToolSet } from "ai";
import type { z } from "zod";

import {
  AbortLockError,
  AsyncRwLock,
  FatalToolError,
  RespondToModelError,
} from "@/lib/agent/parallel";

/**
 * Codex-aligned `ToolRegistry` & `ToolRouter` (`codex-rs/core/src/tools/router.rs`).
 *
 * Separates:
 * - `modelOutput`: bounded text returned in `ToolResultPart` for model context
 * - `logOutput`: richer metadata/preview persisted to `events.jsonl` for UI trace
 * - `imageAttachments`: optional multimodal image buffers queued by `view_image`
 */

export interface MultimodalImageAttachment {
  path: string;
  mediaType: string;
  data: Buffer;
  width?: number;
  height?: number;
}

export interface CoreToolResult {
  modelText: string;
  logOutput: unknown;
  success?: boolean;
  imageAttachment?: MultimodalImageAttachment;
}

export interface CoreToolInvocationContext {
  step: number;
  toolCallId: string;
  abortSignal: AbortSignal;
}

export interface CoreToolSpec<TSchema extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  inputSchema: TSchema;
  supportsParallel: boolean;
  execute: (
    args: z.infer<TSchema>,
    ctx: CoreToolInvocationContext
  ) => Promise<CoreToolResult>;
}

export function defineCoreTool<TSchema extends z.ZodType>(
  spec: CoreToolSpec<TSchema>
): CoreToolSpec<TSchema> {
  return spec;
}

export interface IncomingToolCall {
  toolCallId: string;
  toolName: string;
  input: unknown;
}

export interface DispatchedToolOutcome {
  toolCallId: string;
  toolName: string;
  durationMs: number;
  success: boolean;
  modelText: string;
  logOutput: unknown;
  imageAttachment?: MultimodalImageAttachment;
}

export class ToolRouter {
  private readonly registry = new Map<string, CoreToolSpec>();
  private readonly rwLock = new AsyncRwLock();

  register<TSchema extends z.ZodType>(spec: CoreToolSpec<TSchema>): void {
    if (this.registry.has(spec.name)) {
      throw new Error(`Tool collision detected: ${spec.name}`);
    }
    this.registry.set(spec.name, spec as unknown as CoreToolSpec);
  }

  hasTool(name: string): boolean {
    return this.registry.has(name);
  }

  /**
   * Builds AI SDK `ToolSet` declarations WITHOUT `execute` functions so
   * `streamText` performs a single sampling step and yields all tool calls
   * to our `AsyncRwLock`-synchronized `dispatchToolBatch`.
   */
  toAiSdkToolDeclarations(): ToolSet {
    const out: ToolSet = {};
    for (const [name, entry] of this.registry.entries()) {
      out[name] = tool({
        description: entry.description,
        inputSchema: entry.inputSchema,
      });
    }
    return out;
  }

  async dispatchToolBatch(params: {
    calls: readonly IncomingToolCall[];
    step: number;
    abortSignal: AbortSignal;
    onToolStart?: (call: IncomingToolCall) => Promise<void>;
    onToolEnd?: (outcome: DispatchedToolOutcome) => Promise<void>;
  }): Promise<DispatchedToolOutcome[]> {
    const tasks = params.calls.map((call) =>
      this.dispatchSingleCall({
        call,
        step: params.step,
        abortSignal: params.abortSignal,
        onToolStart: params.onToolStart,
        onToolEnd: params.onToolEnd,
      })
    );
    return Promise.all(tasks);
  }

  private async dispatchSingleCall(params: {
    call: IncomingToolCall;
    step: number;
    abortSignal: AbortSignal;
    onToolStart?: (call: IncomingToolCall) => Promise<void>;
    onToolEnd?: (outcome: DispatchedToolOutcome) => Promise<void>;
  }): Promise<DispatchedToolOutcome> {
    const { call, step, abortSignal } = params;
    const spec = this.registry.get(call.toolName);

    if (!spec) {
      const msg = `unsupported call: unknown tool '${call.toolName}'. Available tools: ${Array.from(
        this.registry.keys()
      ).join(", ")}`;
      const outcome: DispatchedToolOutcome = {
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        durationMs: 0,
        success: false,
        modelText: msg,
        logOutput: { error: msg },
      };
      await params.onToolStart?.(call);
      await params.onToolEnd?.(outcome);
      return outcome;
    }

    let releaseLock: (() => void) | null = null;
    const wallStartedAt = Date.now();

    try {
      releaseLock = spec.supportsParallel
        ? await this.rwLock.acquireRead(abortSignal)
        : await this.rwLock.acquireWrite(abortSignal);
    } catch (err) {
      if (err instanceof AbortLockError || abortSignal.aborted) {
        const outcome: DispatchedToolOutcome = {
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          durationMs: 0,
          success: false,
          modelText: "aborted before dispatch",
          logOutput: { error: "aborted before dispatch" },
        };
        await params.onToolStart?.(call);
        await params.onToolEnd?.(outcome);
        return outcome;
      }
      throw err;
    }

    const execStartedAt = Date.now();
    await params.onToolStart?.(call);

    try {
      const parsed = spec.inputSchema.safeParse(call.input);
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
          .join("; ");
        throw new RespondToModelError(
          `failed to parse function arguments for '${call.toolName}': ${issues}`
        );
      }

      const res = await spec.execute(parsed.data, {
        step,
        toolCallId: call.toolCallId,
        abortSignal,
      });

      const durationMs = Math.max(0, Date.now() - execStartedAt);
      const outcome: DispatchedToolOutcome = {
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        durationMs,
        success: res.success ?? true,
        modelText: res.modelText,
        logOutput: res.logOutput,
        imageAttachment: res.imageAttachment,
      };
      await params.onToolEnd?.(outcome);
      return outcome;
    } catch (err) {
      if (err instanceof FatalToolError) {
        throw err;
      }

      const durationMs = Math.max(0, Date.now() - execStartedAt);
      if (abortSignal.aborted) {
        const secs = Math.max(0.1, (Date.now() - wallStartedAt) / 1000).toFixed(
          1
        );
        const abortedMsg =
          call.toolName === "exec_command"
            ? `Wall time: ${secs} seconds\naborted by user`
            : `aborted by user after ${secs}s`;
        const outcome: DispatchedToolOutcome = {
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          durationMs,
          success: false,
          modelText: abortedMsg,
          logOutput: { error: abortedMsg },
        };
        await params.onToolEnd?.(outcome);
        return outcome;
      }

      const msg =
        err instanceof RespondToModelError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);

      const outcome: DispatchedToolOutcome = {
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        durationMs,
        success: false,
        modelText: msg,
        logOutput: { error: msg },
      };
      await params.onToolEnd?.(outcome);
      return outcome;
    } finally {
      releaseLock?.();
    }
  }
}
