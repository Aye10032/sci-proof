import { spawnSync } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { getPythonBin } from "@/lib/config/env";

/**
 * Sandbox enforcement level modeled after `codex-rs/linux-sandbox`:
 * - `bwrap-isolated`: Bubblewrap mount isolation (`/` and `input/` read-only, `work/` writable) + `--unshare-net`
 * - `bwrap-fs-only`: Bubblewrap mount isolation without network namespace unsharing (when host blocks unprivileged netns)
 * - `fs-readonly-lock`: Fallback chmod read-only lock on `input/` & `guidelines.txt` + sanitized env
 */
export type SandboxEnforcementMode =
  | "bwrap-isolated"
  | "bwrap-fs-only"
  | "fs-readonly-lock";

export interface SandboxCapabilities {
  mode: SandboxEnforcementMode;
  bwrapPath: string | null;
  networkIsolated: boolean;
  hasRipgrep: boolean;
  hasSoffice: boolean;
  pythonBin: string;
}

const UNIFIED_EXEC_BASE_ENV: Readonly<Record<string, string>> = {
  NO_COLOR: "1",
  TERM: "dumb",
  LANG: "C.UTF-8",
  LC_CTYPE: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  COLORTERM: "",
  PAGER: "cat",
  GIT_PAGER: "cat",
  GH_PAGER: "cat",
  CODEX_CI: "1",
  PYTHONIOENCODING: "utf-8",
  PYTHONUNBUFFERED: "1",
  MPLBACKEND: "Agg",
};

const LINUX_READONLY_SYSTEM_ROOTS = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/etc",
  "/opt",
  "/nix",
  "/run/current-system",
] as const;

let cachedCapabilities: SandboxCapabilities | null = null;

function findExecutableInPath(binaryName: string): string | null {
  const rawPath = process.env.PATH || "/usr/local/bin:/usr/bin:/bin";
  for (const dir of rawPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binaryName);
    try {
      fsSync.accessSync(candidate, fsSync.constants.X_OK);
      return candidate;
    } catch {
      // Continue scanning PATH.
    }
  }
  return null;
}

function testBwrapInvocation(bwrapPath: string, unshareNet: boolean): boolean {
  const args: string[] = [];
  for (const sysRoot of LINUX_READONLY_SYSTEM_ROOTS) {
    if (fsSync.existsSync(/*turbopackIgnore: true*/ sysRoot)) {
      args.push("--ro-bind", sysRoot, sysRoot);
    }
  }
  args.push("--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp");
  if (unshareNet) {
    args.push("--unshare-net");
  }
  args.push("--die-with-parent", "--", "/bin/sh", "-c", "true");

  try {
    const res = spawnSync(bwrapPath, args, {
      stdio: "ignore",
      timeout: 3000,
    });
    return res.status === 0;
  } catch {
    return false;
  }
}

export function detectSandboxCapabilities(): SandboxCapabilities {
  if (cachedCapabilities) {
    return cachedCapabilities;
  }

  const pythonBin = getPythonBin();
  const hasRipgrep = findExecutableInPath("rg") !== null;
  const hasSoffice = findExecutableInPath("soffice") !== null;

  const sandboxPref = (process.env.SANDBOX_MODE || "auto").trim().toLowerCase();
  const bwrapPath =
    process.platform === "linux" && sandboxPref !== "disabled"
      ? findExecutableInPath("bwrap")
      : null;

  let mode: SandboxEnforcementMode = "fs-readonly-lock";
  let networkIsolated = false;

  if (bwrapPath) {
    if (testBwrapInvocation(bwrapPath, true)) {
      mode = "bwrap-isolated";
      networkIsolated = true;
    } else if (testBwrapInvocation(bwrapPath, false)) {
      mode = "bwrap-fs-only";
      networkIsolated = false;
    }
  }

  cachedCapabilities = {
    mode,
    bwrapPath: mode.startsWith("bwrap") ? bwrapPath : null,
    networkIsolated,
    hasRipgrep,
    hasSoffice,
    pythonBin,
  };
  return cachedCapabilities;
}

function isPathCovered(target: string, roots: readonly string[]): boolean {
  const normalizedTarget = path.resolve(target);
  return roots.some((root) => {
    const normalizedRoot = path.resolve(root);
    return (
      normalizedTarget === normalizedRoot ||
      normalizedTarget.startsWith(normalizedRoot + path.sep)
    );
  });
}

function isSafeReadOnlyMountPrefix(candidate: string, taskDir: string): boolean {
  const resolved = path.resolve(candidate);
  const homeDir = path.resolve(os.homedir());
  const homeParent = path.dirname(homeDir);
  const resolvedTaskDir = path.resolve(taskDir);

  if (resolved === path.parse(resolved).root) return false;
  if (resolved === homeDir) return false;
  if (homeDir !== path.parse(homeDir).root && resolved === homeParent) {
    return false;
  }
  if (isPathCovered(resolvedTaskDir, [resolved])) return false;
  return true;
}

function readPyvenvHomeDir(venvRoot: string): string | null {
  const cfgPath = path.join(venvRoot, "pyvenv.cfg");
  let content: string;
  try {
    content = fsSync.readFileSync(cfgPath, "utf-8");
  } catch {
    return null;
  }
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*home\s*=\s*(.+?)\s*$/.exec(line);
    if (!match) continue;
    const rawHome = match[1].trim();
    if (!path.isAbsolute(rawHome)) return null;
    const resolved = path.resolve(rawHome);
    if (fsSync.existsSync(/*turbopackIgnore: true*/ resolved)) {
      return resolved;
    }
    return null;
  }
  return null;
}

function addSafeBinPrefix(
  candidates: Set<string>,
  binDir: string,
  taskDir: string
): void {
  const prefix = path.resolve(binDir, "..");
  if (isSafeReadOnlyMountPrefix(prefix, taskDir)) {
    candidates.add(prefix);
  } else if (isSafeReadOnlyMountPrefix(binDir, taskDir)) {
    candidates.add(path.resolve(binDir));
  }
}

export function collectPythonReadOnlyMounts(
  pythonBin: string,
  taskDir: string,
  alreadyMountedRoots: readonly string[]
): string[] {
  if (!path.isAbsolute(pythonBin)) {
    return [];
  }

  const candidates = new Set<string>();
  const venvRoot = path.resolve(path.dirname(pythonBin), "..");
  if (fsSync.existsSync(/*turbopackIgnore: true*/ venvRoot)) {
    candidates.add(venvRoot);
  }

  try {
    const realPythonBin = fsSync.realpathSync(/*turbopackIgnore: true*/ pythonBin);
    addSafeBinPrefix(candidates, path.dirname(realPythonBin), taskDir);
  } catch {
    // Ignore unresolved symlink targets gracefully.
  }

  const pyvenvHome = readPyvenvHomeDir(venvRoot);
  if (pyvenvHome) {
    addSafeBinPrefix(candidates, pyvenvHome, taskDir);
    try {
      const realHome = fsSync.realpathSync(/*turbopackIgnore: true*/ pyvenvHome);
      if (realHome !== pyvenvHome) {
        addSafeBinPrefix(candidates, realHome, taskDir);
      }
    } catch {
      // Ignore unresolved realpath gracefully.
    }
  }

  const sorted = Array.from(candidates)
    .filter(
      (dir) =>
        fsSync.existsSync(/*turbopackIgnore: true*/ dir) &&
        isSafeReadOnlyMountPrefix(dir, taskDir)
    )
    .sort((a, b) => a.length - b.length);

  const selected: string[] = [];
  for (const dir of sorted) {
    if (
      !isPathCovered(dir, alreadyMountedRoots) &&
      !isPathCovered(dir, selected)
    ) {
      selected.push(dir);
    }
  }
  return selected;
}

/**
 * Builds a clean, sanitized environment dictionary matching Codex's
 * `UNIFIED_EXEC_ENV` + isolated Python workspace paths, completely stripping
 * server API keys and secrets.
 */
export function buildSanitizedExecEnv(taskDir: string): NodeJS.ProcessEnv {
  const workDir = path.join(taskDir, "work");
  const tmpDir = path.join(workDir, ".tmp");
  const mplDir = path.join(workDir, ".mplconfig");

  const pythonBin = getPythonBin();
  const pythonDir = path.isAbsolute(pythonBin)
    ? path.dirname(pythonBin)
    : null;
  const venvRoot =
    pythonDir && fsSync.existsSync(path.join(path.resolve(pythonDir, ".."), "pyvenv.cfg"))
      ? path.resolve(pythonDir, "..")
      : null;
  const basePath = process.env.PATH || "/usr/local/bin:/usr/bin:/bin";
  const mergedPath = pythonDir
    ? `${pythonDir}${path.delimiter}${basePath}`
    : basePath;

  const env: NodeJS.ProcessEnv = {
    NODE_ENV: process.env.NODE_ENV ?? "production",
    ...UNIFIED_EXEC_BASE_ENV,
    PATH: mergedPath,
    ...(venvRoot ? { VIRTUAL_ENV: venvRoot } : {}),
    HOME: workDir,
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    MPLCONFIGDIR: mplDir,
    WORKSPACE_DIR: taskDir,
  };

  return env;
}

export interface WrappedSandboxCommand {
  executable: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  mode: SandboxEnforcementMode;
}

/**
 * Wraps a shell command invocation in Bubblewrap (`bwrap`) when supported,
 * mounting system roots and `<taskDir>/input` read-only while mounting
 * `<taskDir>/work` read-write and isolating network access.
 */
export async function prepareSandboxedCommand(params: {
  taskDir: string;
  workdir: string;
  shellBin: string;
  shellArgs: string[];
}): Promise<WrappedSandboxCommand> {
  const workDir = path.join(params.taskDir, "work");
  const tmpDir = path.join(workDir, ".tmp");
  const mplDir = path.join(workDir, ".mplconfig");
  await fs.mkdir(tmpDir, { recursive: true });
  await fs.mkdir(mplDir, { recursive: true });
  const mplRcPath = path.join(mplDir, "matplotlibrc");
  if (!fsSync.existsSync(mplRcPath)) {
    await fs
      .writeFile(
        mplRcPath,
        [
          "backend: Agg",
          "font.family: sans-serif",
          "font.sans-serif: Noto Sans CJK SC, Noto Sans SC, Source Han Sans SC, WenQuanYi Micro Hei, WenQuanYi Zen Hei, SimHei, Microsoft YaHei, DejaVu Sans",
          "axes.unicode_minus: False",
          "figure.dpi: 150",
          "savefig.dpi: 160",
          "savefig.bbox: tight",
        ].join("\n") + "\n",
        "utf-8"
      )
      .catch(() => {});
  }

  const caps = detectSandboxCapabilities();
  const cleanEnv = buildSanitizedExecEnv(params.taskDir);

  if (!caps.bwrapPath || caps.mode === "fs-readonly-lock") {
    return {
      executable: params.shellBin,
      args: params.shellArgs,
      cwd: params.workdir,
      env: cleanEnv,
      mode: "fs-readonly-lock",
    };
  }

  const bwrapArgs: string[] = [];
  const mountedRoots: string[] = [];

  for (const sysRoot of LINUX_READONLY_SYSTEM_ROOTS) {
    if (fsSync.existsSync(/*turbopackIgnore: true*/ sysRoot)) {
      bwrapArgs.push("--ro-bind", sysRoot, sysRoot);
      mountedRoots.push(sysRoot);
    }
  }

  bwrapArgs.push("--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp");

  // Bind-mount the project `.venv` and the underlying standalone Python installation prefix
  // (e.g. `uv`-managed CPython under `~/.local/share/uv/python/...`) read-only so `.venv/bin/python`
  // is never a dangling symlink inside `bwrap`.
  for (const roMount of collectPythonReadOnlyMounts(
    caps.pythonBin,
    params.taskDir,
    mountedRoots
  )) {
    bwrapArgs.push("--ro-bind", roMount, roMount);
  }

  // Mount the entire task directory read-only first (protecting `input/`, `guidelines.txt`, `meta.json`, `events.jsonl`),
  // then layer `work/` as the sole writable root on top — identical to Codex `linux-sandbox/src/bwrap.rs`.
  const resolvedTaskDir = path.resolve(params.taskDir);
  const resolvedWorkDir = path.resolve(workDir);
  bwrapArgs.push("--ro-bind", resolvedTaskDir, resolvedTaskDir);
  bwrapArgs.push("--bind", resolvedWorkDir, resolvedWorkDir);
  // Also bind `/tmp` to `work/.tmp` so tools hardcoded to `/tmp` (such as LibreOffice `soffice`) have ample space and clean up automatically.
  bwrapArgs.push("--bind", path.resolve(tmpDir), "/tmp");

  if (caps.mode === "bwrap-isolated") {
    bwrapArgs.push("--unshare-net");
  }

  bwrapArgs.push("--die-with-parent", "--chdir", path.resolve(params.workdir));
  bwrapArgs.push("--clearenv");
  for (const [k, v] of Object.entries(cleanEnv)) {
    if (typeof v === "string") {
      bwrapArgs.push("--setenv", k, v);
    }
  }

  bwrapArgs.push("--", params.shellBin, ...params.shellArgs);

  return {
    executable: caps.bwrapPath,
    args: bwrapArgs,
    cwd: params.workdir,
    env: cleanEnv,
    mode: caps.mode,
  };
}

async function chmodRecursive(
  targetPath: string,
  fileMode: number,
  dirMode: number,
  dirsBottomUp = false
): Promise<void> {
  let stat: fsSync.Stats;
  try {
    stat = await fs.lstat(targetPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) return;

  if (stat.isDirectory()) {
    if (!dirsBottomUp) {
      await fs.chmod(targetPath, dirMode).catch(() => {});
    }
    const entries = await fs.readdir(targetPath).catch(() => []);
    for (const name of entries) {
      await chmodRecursive(
        path.join(targetPath, name),
        fileMode,
        dirMode,
        dirsBottomUp
      );
    }
    if (dirsBottomUp) {
      await fs.chmod(targetPath, dirMode).catch(() => {});
    }
  } else if (stat.isFile()) {
    await fs.chmod(targetPath, fileMode).catch(() => {});
  }
}

/**
 * Defense-in-depth filesystem lock: marks `input/` and `guidelines.txt` read-only
 * so even fallback non-bwrap execution cannot accidentally overwrite uploaded evidence.
 */
export async function lockWorkspaceEvidenceReadOnly(
  taskDir: string
): Promise<void> {
  const inputDir = path.join(taskDir, "input");
  const guidelinesPath = path.join(taskDir, "guidelines.txt");
  await chmodRecursive(inputDir, 0o444, 0o555, true);
  await fs.chmod(guidelinesPath, 0o444).catch(() => {});
}

/**
 * Restores write permissions on `taskDir` prior to task deletion / retention cleanup.
 */
export async function unlockWorkspaceForDeletion(
  taskDir: string
): Promise<void> {
  await chmodRecursive(taskDir, 0o644, 0o755, false);
}
