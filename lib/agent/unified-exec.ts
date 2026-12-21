import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";

import {
  prepareSandboxedCommand,
  type SandboxEnforcementMode,
} from "@/lib/agent/sandbox";
import {
  approxTokenCount,
  HeadTailBuffer,
  renderCapturedStream,
  resolveExecMaxTokens,
  tokensPolicy,
  UNIFIED_EXEC_OUTPUT_MAX_BYTES,
  withSerializationAllowance,
  type CapturedStream,
  type TruncationPolicy,
} from "@/lib/agent/truncation";
import { resolveSafeWorkspacePath } from "@/lib/storage/workspace";

/**
 * Codex-aligned Unified Exec Process Manager (`exec_command` + `write_stdin`).
 *
 * Ports:
 * - `codex-rs/core/src/unified_exec/process_manager.rs`
 * - `codex-rs/core/src/tools/handlers/shell_spec.rs`
 * - `codex-rs/core/src/tools/context.rs` (`ExecCommandToolOutput`)
 */

export const MAX_UNIFIED_EXEC_PROCESSES = 16;
export const DEFAULT_EXEC_YIELD_TIME_MS = 10_000;
export const MIN_EXEC_YIELD_TIME_MS = 250;
export const MAX_EXEC_YIELD_TIME_MS = 30_000;
export const DEFAULT_WRITE_STDIN_YIELD_MS = 1_000;
export const DEFAULT_POLL_STDIN_YIELD_MS = 5_000;
const INTERRUPT_CHAR = "\x03";

export interface UnifiedExecOutput {
  chunkId: string;
  wallTimeSeconds: number;
  exitCode?: number;
  sessionId?: number;
  originalTokenCount?: number;
  rawOutput: CapturedStream;
  modelText: string;
  logText: string;
  sandboxMode: SandboxEnforcementMode;
}

interface ManagedProcessEntry {
  sessionId: number;
  cmd: string;
  workdir: string;
  sandboxMode: SandboxEnforcementMode;
  child: ChildProcess;
  startedAt: number;
  exited: boolean;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  pendingBuffer: HeadTailBuffer;
  waiters: Set<() => void>;
  lastUsedAt: number;
}

function generateChunkId(): string {
  return crypto.randomBytes(3).toString("hex");
}

export function clampYieldTimeMs(
  requested: number | undefined,
  defaultMs: number
): number {
  if (typeof requested !== "number" || !Number.isFinite(requested)) {
    return defaultMs;
  }
  return Math.min(
    MAX_EXEC_YIELD_TIME_MS,
    Math.max(MIN_EXEC_YIELD_TIME_MS, Math.floor(requested))
  );
}

function resolveShellBinary(requestedShell?: string): string {
  if (requestedShell && requestedShell.trim()) {
    return requestedShell.trim();
  }
  if (fsSync.existsSync("/bin/bash")) {
    return "/bin/bash";
  }
  return "/bin/sh";
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (typeof pid === "number" && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fallback to direct child signal if not group leader.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Already exited.
  }
}

/**
 * Formats `ExecCommandToolOutput` matching `codex-rs/core/src/tools/context.rs` lines 619-670.
 */
export function formatUnifiedExecOutput(params: {
  chunkId: string;
  wallTimeMs: number;
  captured: CapturedStream;
  maxOutputTokens?: number;
  sessionId?: number;
  exitCode?: number;
  sandboxMode: SandboxEnforcementMode;
}): UnifiedExecOutput {
  const wallTimeSeconds = Math.max(0, params.wallTimeMs) / 1000;
  const maxTokens = resolveExecMaxTokens(params.maxOutputTokens);
  const basePolicy: TruncationPolicy = tokensPolicy(maxTokens);
  const rawTokens = approxTokenCount(params.captured.text);
  const wasTruncated =
    params.captured.omittedBytes > 0 || rawTokens > maxTokens;
  const originalTokenCount = wasTruncated ? rawTokens : undefined;

  const headerLines: string[] = [];
  if (params.chunkId) {
    headerLines.push(`Chunk ID: ${params.chunkId}`);
  }
  headerLines.push(`Wall time: ${wallTimeSeconds.toFixed(4)} seconds`);
  if (typeof params.exitCode === "number") {
    headerLines.push(`Process exited with code ${params.exitCode}`);
  }
  if (typeof params.sessionId === "number") {
    headerLines.push(`Process running with session ID ${params.sessionId}`);
  }
  if (typeof originalTokenCount === "number") {
    headerLines.push(`Original token count: ${originalTokenCount}`);
  }
  headerLines.push("Output:");
  const header = headerLines.join("\n");

  // Reserve serialization budget for header so history never double-truncates.
  const totalBudgetBytes =
    withSerializationAllowance(basePolicy).kind === "tokens"
      ? resolveExecMaxTokens(params.maxOutputTokens) * 4 * 1.2
      : maxTokens * 4;
  const outputBudgetTokens = Math.max(
    32,
    Math.floor(
      Math.max(128, totalBudgetBytes - Buffer.byteLength(header, "utf-8") - 1) /
        4
    )
  );
  const effectivePolicy = tokensPolicy(
    Math.min(maxTokens, outputBudgetTokens)
  );

  const renderedForModel = renderCapturedStream(
    params.captured,
    effectivePolicy,
    originalTokenCount
  );
  const renderedForLog = renderCapturedStream(
    params.captured,
    tokensPolicy(Math.max(maxTokens, 15_000)),
    originalTokenCount
  );

  return {
    chunkId: params.chunkId,
    wallTimeSeconds,
    exitCode: params.exitCode,
    sessionId: params.sessionId,
    originalTokenCount,
    rawOutput: params.captured,
    modelText: `${header}\n${renderedForModel}`,
    logText: `${header}\n${renderedForLog}`,
    sandboxMode: params.sandboxMode,
  };
}

export class UnifiedExecProcessManager {
  private readonly taskDir: string;
  private readonly sessions = new Map<number, ManagedProcessEntry>();
  private nextSessionId = 101;
  private disposed = false;

  constructor(taskDir: string) {
    this.taskDir = taskDir;
  }

  get activeSessionCount(): number {
    return this.sessions.size;
  }

  listActiveSessions(): Array<{
    sessionId: number;
    cmd: string;
    workdir: string;
    runningSeconds: number;
  }> {
    const now = Date.now();
    return Array.from(this.sessions.values())
      .filter((s) => !s.exited)
      .map((s) => ({
        sessionId: s.sessionId,
        cmd: s.cmd,
        workdir: s.workdir,
        runningSeconds: Math.round((now - s.startedAt) / 1000),
      }));
  }

  private resolveWorkdir(requestedWorkdir?: string): string {
    if (!requestedWorkdir || !requestedWorkdir.trim() || requestedWorkdir.trim() === ".") {
      return this.taskDir;
    }
    const trimmed = requestedWorkdir.trim();
    if (trimmed === this.taskDir) {
      return this.taskDir;
    }
    return resolveSafeWorkspacePath(this.taskDir, trimmed);
  }

  private pruneExitedOrOldestIfAtCapacity(): void {
    for (const [id, entry] of this.sessions.entries()) {
      if (entry.exited && entry.pendingBuffer.totalBytes === 0) {
        this.sessions.delete(id);
      }
    }
    if (this.sessions.size < MAX_UNIFIED_EXEC_PROCESSES) {
      return;
    }
    let oldestId: number | null = null;
    let oldestTime = Infinity;
    for (const [id, entry] of this.sessions.entries()) {
      if (entry.lastUsedAt < oldestTime) {
        oldestTime = entry.lastUsedAt;
        oldestId = id;
      }
    }
    if (oldestId !== null) {
      const victim = this.sessions.get(oldestId);
      if (victim && !victim.exited) {
        this.terminateEntry(victim);
      }
      this.sessions.delete(oldestId);
    }
  }

  private terminateEntry(entry: ManagedProcessEntry): void {
    if (entry.exited) return;
    killProcessGroup(entry.child, "SIGTERM");
    setTimeout(() => {
      if (!entry.exited) {
        killProcessGroup(entry.child, "SIGKILL");
      }
    }, 1200).unref?.();
  }

  async execCommand(params: {
    cmd: string;
    workdir?: string;
    tty?: boolean;
    yieldTimeMs?: number;
    maxOutputTokens?: number;
    shell?: string;
    login?: boolean;
    abortSignal?: AbortSignal;
    onOutputDelta?: (deltaText: string) => void;
  }): Promise<UnifiedExecOutput> {
    if (this.disposed) {
      throw new Error("UnifiedExecProcessManager has been disposed");
    }

    const workdir = this.resolveWorkdir(params.workdir);
    const st = await fs.stat(workdir).catch(() => null);
    if (!st || !st.isDirectory()) {
      throw new Error(`Working directory does not exist: ${params.workdir ?? "."}`);
    }

    this.pruneExitedOrOldestIfAtCapacity();

    const shellBin = resolveShellBinary(params.shell);
    const shellFlag = params.login ? "-lc" : "-c";

    // When `tty: true` is requested (e.g. interactive Python REPL or tools expecting a pty),
    // allocate a real Linux PTY via Python's standard library `pty` module if `script` isn't used,
    // or run directly over pipes when `tty` is false/omitted.
    const shellQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
    const shellArgs = params.tty
      ? [
          shellFlag,
          `python3 -c 'import os, pty, sys; st = pty.spawn([sys.argv[1], sys.argv[2], sys.argv[3]]); sys.exit(os.waitstatus_to_exitcode(st))' ${shellQuote(
            shellBin
          )} ${shellQuote(shellFlag)} ${shellQuote(params.cmd)}`,
        ]
      : [shellFlag, params.cmd];

    const wrapped = await prepareSandboxedCommand({
      taskDir: this.taskDir,
      workdir,
      shellBin,
      shellArgs,
    });

    const sessionId = this.nextSessionId++;
    const startedAt = Date.now();
    const child = spawn(wrapped.executable, wrapped.args, {
      cwd: wrapped.cwd,
      env: wrapped.env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const entry: ManagedProcessEntry = {
      sessionId,
      cmd: params.cmd,
      workdir,
      sandboxMode: wrapped.mode,
      child,
      startedAt,
      exited: false,
      exitCode: null,
      exitSignal: null,
      pendingBuffer: new HeadTailBuffer(UNIFIED_EXEC_OUTPUT_MAX_BYTES),
      waiters: new Set(),
      lastUsedAt: startedAt,
    };

    const notifyWaiters = () => {
      for (const wake of entry.waiters) {
        wake();
      }
    };

    let deltaAccumulator = "";
    let deltaTimer: ReturnType<typeof setTimeout> | null = null;
    let emitDeltaRef: ((delta: string) => void) | undefined =
      params.onOutputDelta;

    const flushDelta = () => {
      if (deltaTimer) {
        clearTimeout(deltaTimer);
        deltaTimer = null;
      }
      if (!deltaAccumulator || !emitDeltaRef) {
        deltaAccumulator = "";
        return;
      }
      const chunk =
        deltaAccumulator.length > 4000
          ? `${deltaAccumulator.slice(0, 4000)}…`
          : deltaAccumulator;
      deltaAccumulator = "";
      try {
        emitDeltaRef(chunk);
      } catch {
        // Ignore streaming callback errors.
      }
    };

    const onStreamData = (chunk: Buffer) => {
      entry.pendingBuffer.pushChunk(chunk);
      if (emitDeltaRef) {
        deltaAccumulator += chunk.toString("utf-8");
        if (!deltaTimer) {
          deltaTimer = setTimeout(flushDelta, 250);
          deltaTimer.unref?.();
        }
      }
      notifyWaiters();
    };

    child.stdout?.on("data", onStreamData);
    child.stderr?.on("data", onStreamData);

    child.on("error", (err) => {
      entry.pendingBuffer.pushChunk(
        Buffer.from(`\n[exec_command spawn error]: ${err.message}\n`, "utf-8")
      );
      entry.exited = true;
      entry.exitCode = 127;
      flushDelta();
      notifyWaiters();
    });

    child.on("close", (code, signal) => {
      entry.exited = true;
      entry.exitCode =
        typeof code === "number"
          ? code
          : signal
            ? 128 + (signal === "SIGINT" ? 2 : signal === "SIGTERM" ? 15 : 9)
            : 0;
      entry.exitSignal = signal;
      flushDelta();
      notifyWaiters();
    });

    this.sessions.set(sessionId, entry);

    const yieldTimeMs = clampYieldTimeMs(
      params.yieldTimeMs,
      DEFAULT_EXEC_YIELD_TIME_MS
    );

    const result = await this.collectOutputWindow({
      entry,
      yieldTimeMs,
      maxOutputTokens: params.maxOutputTokens,
      abortSignal: params.abortSignal,
      killOnAbort: true,
    });

    flushDelta();
    emitDeltaRef = undefined;

    if (entry.exited) {
      this.sessions.delete(sessionId);
    }

    return result;
  }

  async writeStdin(params: {
    sessionId: number;
    chars?: string;
    yieldTimeMs?: number;
    maxOutputTokens?: number;
    abortSignal?: AbortSignal;
    onOutputDelta?: (deltaText: string) => void;
  }): Promise<UnifiedExecOutput> {
    const entry = this.sessions.get(params.sessionId);
    if (!entry) {
      throw new Error(
        `Unknown or already exited unified exec session_id: ${params.sessionId}`
      );
    }

    entry.lastUsedAt = Date.now();
    const chars = params.chars ?? "";

    if (!entry.exited && chars.length > 0) {
      if (chars.includes(INTERRUPT_CHAR)) {
        killProcessGroup(entry.child, "SIGINT");
        const remaining = chars.replaceAll(INTERRUPT_CHAR, "");
        if (remaining.length > 0 && entry.child.stdin?.writable) {
          entry.child.stdin.write(remaining, "utf-8");
        }
      } else if (entry.child.stdin?.writable) {
        entry.child.stdin.write(chars, "utf-8");
      }
    }

    let deltaBuffer = "";
    let deltaTimer: ReturnType<typeof setTimeout> | null = null;
    const flushDelta = () => {
      if (deltaTimer) {
        clearTimeout(deltaTimer);
        deltaTimer = null;
      }
      if (deltaBuffer && params.onOutputDelta) {
        const chunk =
          deltaBuffer.length > 4000
            ? `${deltaBuffer.slice(0, 4000)}…`
            : deltaBuffer;
        deltaBuffer = "";
        try {
          params.onOutputDelta(chunk);
        } catch {
          // Ignore callback errors.
        }
      } else {
        deltaBuffer = "";
      }
    };

    const onChunk = (buf: Buffer) => {
      if (!params.onOutputDelta) return;
      deltaBuffer += buf.toString("utf-8");
      if (!deltaTimer) {
        deltaTimer = setTimeout(flushDelta, 250);
        deltaTimer.unref?.();
      }
    };

    if (params.onOutputDelta) {
      entry.child.stdout?.on("data", onChunk);
      entry.child.stderr?.on("data", onChunk);
    }

    const defaultYield =
      chars.length > 0
        ? DEFAULT_WRITE_STDIN_YIELD_MS
        : DEFAULT_POLL_STDIN_YIELD_MS;
    const yieldTimeMs = clampYieldTimeMs(params.yieldTimeMs, defaultYield);

    try {
      const output = await this.collectOutputWindow({
        entry,
        yieldTimeMs,
        maxOutputTokens: params.maxOutputTokens,
        abortSignal: params.abortSignal,
        killOnAbort: false,
      });
      flushDelta();
      if (entry.exited) {
        this.sessions.delete(params.sessionId);
      }
      return output;
    } finally {
      if (params.onOutputDelta) {
        entry.child.stdout?.off("data", onChunk);
        entry.child.stderr?.off("data", onChunk);
      }
    }
  }

  private async collectOutputWindow(params: {
    entry: ManagedProcessEntry;
    yieldTimeMs: number;
    maxOutputTokens?: number;
    abortSignal?: AbortSignal;
    killOnAbort: boolean;
  }): Promise<UnifiedExecOutput> {
    const { entry, yieldTimeMs, abortSignal, killOnAbort } = params;
    const callStartedAt = Date.now();

    if (!entry.exited) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          entry.waiters.delete(onWake);
          abortSignal?.removeEventListener("abort", onAbort);
          resolve();
        };

        const onWake = () => {
          if (entry.exited) {
            // Brief 30ms drain grace so trailing stdout pipes flush cleanly on exit.
            setTimeout(finish, 30).unref?.();
          }
        };

        const onAbort = () => {
          if (killOnAbort) {
            this.terminateEntry(entry);
          }
          finish();
        };

        const timer = setTimeout(finish, yieldTimeMs);
        entry.waiters.add(onWake);

        if (abortSignal) {
          if (abortSignal.aborted) {
            onAbort();
            return;
          }
          abortSignal.addEventListener("abort", onAbort, { once: true });
        }

        if (entry.exited) {
          finish();
        }
      });
    }

    const wallTimeMs = Date.now() - callStartedAt;
    const captured = entry.pendingBuffer.snapshotCapturedStream();
    // Reset the delta buffer for the next `write_stdin` interaction window.
    entry.pendingBuffer = new HeadTailBuffer(UNIFIED_EXEC_OUTPUT_MAX_BYTES);

    if (abortSignal?.aborted) {
      const secs = Math.max(0.1, wallTimeMs / 1000).toFixed(1);
      const abortedText = `Wall time: ${secs} seconds\naborted by user`;
      return {
        chunkId: generateChunkId(),
        wallTimeSeconds: Number(secs),
        rawOutput: { text: abortedText, omittedBytes: 0 },
        modelText: abortedText,
        logText: abortedText,
        sandboxMode: entry.sandboxMode,
      };
    }

    return formatUnifiedExecOutput({
      chunkId: generateChunkId(),
      wallTimeMs,
      captured,
      maxOutputTokens: params.maxOutputTokens,
      sessionId: entry.exited ? undefined : entry.sessionId,
      exitCode: entry.exited ? (entry.exitCode ?? 0) : undefined,
      sandboxMode: entry.sandboxMode,
    });
  }

  disposeAll(): void {
    this.disposed = true;
    for (const entry of this.sessions.values()) {
      this.terminateEntry(entry);
    }
    this.sessions.clear();
  }
}
