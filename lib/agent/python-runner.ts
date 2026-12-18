import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

import { getPythonBin, getPythonTimeoutMs } from "@/lib/config/env";

const MAX_STREAM_CHARS = 20_000;

export interface RunPythonOptions {
  taskDir: string;
  code: string;
  scriptName?: string;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
}

export interface RunPythonResult {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  savedScript: string;
}

function sanitizeScriptName(raw?: string): string {
  const cleaned = (raw || "script")
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .replace(/_+/g, "_")
    .slice(0, 48);
  return cleaned || "script";
}

function capOutput(text: string, limit = MAX_STREAM_CHARS): string {
  if (text.length <= limit) return text;
  const headLen = Math.floor(limit * 0.65);
  const tailLen = limit - headLen;
  const omitted = text.length - limit;
  return `${text.slice(0, headLen)}\n\n...[已截断中间 ${omitted} 字符]...\n\n${text.slice(
    text.length - tailLen
  )}`;
}

export async function runPythonInWorkspace(
  options: RunPythonOptions
): Promise<RunPythonResult> {
  const workDir = path.join(options.taskDir, "work");
  await fs.mkdir(workDir, { recursive: true });

  const fileName = `${Date.now()}_${sanitizeScriptName(options.scriptName)}.py`;
  const scriptAbsPath = path.join(workDir, fileName);
  const savedScript = `work/${fileName}`;

  await fs.writeFile(scriptAbsPath, options.code, "utf-8");

  const pythonBin = getPythonBin();
  const timeoutMs = options.timeoutMs ?? getPythonTimeoutMs();

  const isolatedEnv: NodeJS.ProcessEnv = {
    NODE_ENV: process.env.NODE_ENV ?? "production",
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: workDir,
    TMPDIR: workDir,
    TEMP: workDir,
    TMP: workDir,
    MPLBACKEND: "Agg",
    MPLCONFIGDIR: workDir,
    PYTHONIOENCODING: "utf-8",
    PYTHONUNBUFFERED: "1",
    WORKSPACE_DIR: options.taskDir,
  };

  if (process.env.LANG) {
    isolatedEnv.LANG = process.env.LANG;
  }

  const startedAt = Date.now();

  return new Promise<RunPythonResult>((resolve) => {
    const child = spawn(pythonBin, [scriptAbsPath], {
      cwd: options.taskDir,
      env: isolatedEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const killChild = () => {
      if (child.killed) return;
      try {
        child.kill("SIGTERM");
        setTimeout(() => {
          if (!child.killed) {
            child.kill("SIGKILL");
          }
        }, 1500).unref?.();
      } catch {
        // Ignore kill failures on already-exited processes.
      }
    };

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);

    const onAbort = () => {
      killChild();
    };
    if (options.abortSignal) {
      if (options.abortSignal.aborted) {
        onAbort();
      } else {
        options.abortSignal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.stdout?.setEncoding("utf-8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < MAX_STREAM_CHARS * 2) {
        stdout += chunk;
      }
    });

    child.stderr?.setEncoding("utf-8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < MAX_STREAM_CHARS * 2) {
        stderr += chunk;
      }
    });

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      options.abortSignal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout: capOutput(stdout),
        stderr: capOutput(stderr),
        savedScript,
      });
    };

    child.on("error", (err) => {
      stderr += `\n[Python Runner Error] ${err.message}`;
      finish(1);
    });

    child.on("close", (code) => {
      finish(code);
    });
  });
}
