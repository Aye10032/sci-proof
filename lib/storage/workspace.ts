import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";

import { unlockWorkspaceForDeletion } from "@/lib/agent/sandbox";
import {
  getDataDir,
  getMaxUploadBytes,
  getRetentionDays,
  type ModelProfileId,
  type ThinkingLevel,
} from "@/lib/config/env";
import { abortRunningTask, publishTaskEvent } from "@/lib/storage/event-bus";
import {
  deriveTitleFromUploadNames,
  resolveTaskDisplayTitle,
} from "@/lib/storage/task-title";
import type {
  AgentEvent,
  AgentEventPayload,
  FileCategory,
  TaskMeta,
  UploadedFileInfo,
} from "@/lib/storage/types";

const TASK_ID_RE = /^[a-zA-Z0-9_-]{8,32}$/;
const MAX_ZIP_ENTRIES = 200;

const globalForSeq = globalThis as typeof globalThis & {
  __sciproofEventLocks?: Map<string, Promise<void>>;
};

function getEventLocks(): Map<string, Promise<void>> {
  if (!globalForSeq.__sciproofEventLocks) {
    globalForSeq.__sciproofEventLocks = new Map();
  }
  return globalForSeq.__sciproofEventLocks;
}

export function validateTaskId(id: string): boolean {
  return TASK_ID_RE.test(id);
}

export function getTasksRootDir(): string {
  return path.join(getDataDir(), "tasks");
}

export function getTaskDir(id: string): string {
  if (!validateTaskId(id)) {
    throw new Error("Invalid task id");
  }
  return path.join(getTasksRootDir(), id);
}

export function resolveSafeWorkspacePath(
  taskDir: string,
  relativePath: string
): string {
  if (!relativePath || relativePath.includes("\0")) {
    throw new Error("Invalid workspace path");
  }
  const normalized = relativePath.replace(/\\/g, "/");
  if (path.posix.isAbsolute(normalized) || path.isAbsolute(relativePath)) {
    throw new Error("Absolute paths are not allowed");
  }
  const rootResolved = path.resolve(taskDir);
  const targetResolved = path.resolve(rootResolved, normalized);
  if (
    targetResolved !== rootResolved &&
    !targetResolved.startsWith(rootResolved + path.sep)
  ) {
    throw new Error(`Path escapes workspace: ${relativePath}`);
  }
  return targetResolved;
}

export function categorizeFilename(filename: string): FileCategory {
  const ext = path.extname(filename).toLowerCase();
  if ([".docx", ".doc", ".txt", ".md", ".rtf"].includes(ext)) {
    return "manuscript";
  }
  if ([".xlsx", ".xls", ".csv", ".tsv"].includes(ext)) {
    return "data";
  }
  if ([".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff", ".bmp"].includes(ext)) {
    return "figure";
  }
  if ([".pptx", ".ppt"].includes(ext)) {
    return "presentation";
  }
  return "other";
}

function sanitizeSegment(segment: string): string {
  const cleaned = segment
    .replace(/[\x00-\x1f<>:"|?*]/g, "_")
    .replace(/^\.+$/, "_")
    .trim();
  return cleaned || "file";
}

function sanitizeRelativeEntryPath(rawPath: string): string {
  if (rawPath.includes("\0")) {
    throw new Error(`Invalid archive entry path: ${rawPath}`);
  }
  const posixPath = rawPath.replace(/\\/g, "/");
  if (posixPath.startsWith("/")) {
    throw new Error(`Absolute archive entry rejected: ${rawPath}`);
  }
  const parts = posixPath.split("/").filter((p) => p.length > 0 && p !== ".");
  if (parts.length === 0) {
    throw new Error(`Empty archive entry path: ${rawPath}`);
  }
  for (const part of parts) {
    if (part === "..") {
      throw new Error(`Zip-slip path traversal rejected: ${rawPath}`);
    }
  }
  return parts.map(sanitizeSegment).join("/");
}

function shouldSkipArchiveEntry(posixPath: string): boolean {
  const normalized = posixPath.replace(/\\/g, "/");
  const base = path.posix.basename(normalized);
  if (normalized.startsWith("__MACOSX/") || normalized.includes("/__MACOSX/")) {
    return true;
  }
  if (base === ".DS_Store" || base === "Thumbs.db") {
    return true;
  }
  return false;
}

async function ensureUniqueFilePath(
  baseDir: string,
  relPath: string
): Promise<{ absPath: string; relPath: string }> {
  const dir = path.posix.dirname(relPath);
  const ext = path.posix.extname(relPath);
  const stem = path.posix.basename(relPath, ext);

  let candidate = relPath;
  let counter = 1;
  while (true) {
    const abs = resolveSafeWorkspacePath(baseDir, candidate);
    try {
      await fs.access(abs);
      const nextName = `${stem}_${counter}${ext}`;
      candidate = dir === "." ? nextName : `${dir}/${nextName}`;
      counter += 1;
    } catch {
      return { absPath: abs, relPath: candidate };
    }
  }
}

export interface UploadedInputFile {
  name: string;
  buffer: Buffer;
}

export interface CreateTaskWorkspaceInput {
  files: UploadedInputFile[];
  journalGuidelines: string;
  modelProfile: ModelProfileId;
  modelLabel: string;
  modelName: string;
  thinkingLevel: ThinkingLevel;
  fastMode?: boolean;
  contextWindow: number;
}

export async function createTaskWorkspace(
  input: CreateTaskWorkspaceInput
): Promise<TaskMeta> {
  if (!input.files.length) {
    throw new Error("请至少上传一个文件");
  }

  const maxUploadBytes = getMaxUploadBytes();
  const maxExtractedBytes = maxUploadBytes * 3;

  const taskId = crypto.randomBytes(8).toString("hex");
  const taskDir = getTaskDir(taskId);
  const inputDir = path.join(taskDir, "input");
  const workDir = path.join(taskDir, "work");

  await fs.mkdir(inputDir, { recursive: true });
  await fs.mkdir(workDir, { recursive: true });

  const uploadedFiles: UploadedFileInfo[] = [];
  let totalExtractedBytes = 0;

  try {
    for (const file of input.files) {
      const safeName = sanitizeSegment(path.basename(file.name || "upload"));
      const ext = path.extname(safeName).toLowerCase();

      if (ext === ".zip") {
        const zipStem = sanitizeSegment(path.basename(safeName, ext)) || "archive";
        const zip = await JSZip.loadAsync(file.buffer);
        const entries = Object.values(zip.files).filter((entry) => !entry.dir);

        if (entries.length > MAX_ZIP_ENTRIES) {
          throw new Error(
            `压缩包 ${safeName} 包含超过 ${MAX_ZIP_ENTRIES} 个文件，请精简后再上传`
          );
        }

        for (const entry of entries) {
          const rawEntryName =
            (entry as JSZip.JSZipObject & { unsafeOriginalName?: string })
              .unsafeOriginalName ?? entry.name;
          if (shouldSkipArchiveEntry(rawEntryName)) {
            continue;
          }
          const safeEntryRel = sanitizeRelativeEntryPath(rawEntryName);
          const content = await entry.async("nodebuffer");
          totalExtractedBytes += content.byteLength;
          if (totalExtractedBytes > maxExtractedBytes) {
            throw new Error(
              `解压后文件总大小超过上限（${Math.round(maxExtractedBytes / 1024 / 1024)} MB）`
            );
          }

          if (uploadedFiles.length >= MAX_ZIP_ENTRIES) {
            throw new Error(`总文件数量超过上限（${MAX_ZIP_ENTRIES} 个）`);
          }

          const targetRel = `${zipStem}/${safeEntryRel}`;
          const unique = await ensureUniqueFilePath(inputDir, targetRel);
          await fs.mkdir(path.dirname(unique.absPath), { recursive: true });
          await fs.writeFile(unique.absPath, content);

          uploadedFiles.push({
            relativePath: `input/${unique.relPath}`,
            name: path.posix.basename(unique.relPath),
            size: content.byteLength,
            category: categorizeFilename(unique.relPath),
            fromZip: safeName,
          });
        }
      } else {
        totalExtractedBytes += file.buffer.byteLength;
        if (totalExtractedBytes > maxExtractedBytes) {
          throw new Error(
            `文件总大小超过上限（${Math.round(maxExtractedBytes / 1024 / 1024)} MB）`
          );
        }
        if (uploadedFiles.length >= MAX_ZIP_ENTRIES) {
          throw new Error(`总文件数量超过上限（${MAX_ZIP_ENTRIES} 个）`);
        }

        const unique = await ensureUniqueFilePath(inputDir, safeName);
        await fs.mkdir(path.dirname(unique.absPath), { recursive: true });
        await fs.writeFile(unique.absPath, file.buffer);

        uploadedFiles.push({
          relativePath: `input/${unique.relPath}`,
          name: path.posix.basename(unique.relPath),
          size: file.buffer.byteLength,
          category: categorizeFilename(unique.relPath),
        });
      }
    }

    if (uploadedFiles.length === 0) {
      throw new Error("压缩包或上传内容中没有可分析的有效文件");
    }

    const trimmedGuidelines = input.journalGuidelines.trim();
    const hasJournalGuidelines = trimmedGuidelines.length > 0;
    if (hasJournalGuidelines) {
      await fs.writeFile(
        path.join(taskDir, "guidelines.txt"),
        trimmedGuidelines,
        "utf-8"
      );
    }

    const nowMs = Date.now();
    const retentionDays = getRetentionDays();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(
      nowMs + retentionDays * 24 * 60 * 60 * 1000
    ).toISOString();

    const title =
      deriveTitleFromUploadNames(
        input.files.map((f) => sanitizeSegment(path.basename(f.name || "upload")))
      ) || taskId;

    const meta: TaskMeta = {
      id: taskId,
      title,
      status: "queued",
      stage: "init",
      stageMessage: "任务已创建，正在准备分析工作区…",
      createdAt,
      updatedAt: createdAt,
      expiresAt,
      modelProfile: input.modelProfile,
      modelLabel: input.modelLabel,
      modelName: input.modelName,
      thinkingLevel: input.thinkingLevel,
      fastMode: Boolean(input.fastMode),
      contextWindow: input.contextWindow,
      compactionCount: 0,
      hasJournalGuidelines,
      files: uploadedFiles,
      totalBytes: uploadedFiles.reduce((sum, f) => sum + f.size, 0),
      stepCount: 0,
      reportReady: false,
    };

    await writeJsonAtomic(path.join(taskDir, "meta.json"), meta);
    await fs.writeFile(path.join(taskDir, "events.jsonl"), "", "utf-8");

    return meta;
  } catch (err) {
    await fs.rm(taskDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const tmpPath = `${filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), "utf-8");
  await fs.rename(tmpPath, filePath);
}

export async function readTaskMeta(id: string): Promise<TaskMeta | null> {
  if (!validateTaskId(id)) return null;
  const metaPath = path.join(getTaskDir(id), "meta.json");
  try {
    const raw = await fs.readFile(metaPath, "utf-8");
    const parsed = JSON.parse(raw) as TaskMeta;
    if (!parsed.title?.trim()) {
      return {
        ...parsed,
        title: resolveTaskDisplayTitle(parsed),
      };
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function updateTaskMeta(
  id: string,
  patch: Partial<TaskMeta>
): Promise<TaskMeta | null> {
  const current = await readTaskMeta(id);
  if (!current) return null;
  const updated: TaskMeta = {
    ...current,
    ...patch,
    id: current.id,
    updatedAt: new Date().toISOString(),
  };
  await writeJsonAtomic(path.join(getTaskDir(id), "meta.json"), updated);
  return updated;
}

export function isTaskExpired(meta: Pick<TaskMeta, "expiresAt">): boolean {
  const exp = Date.parse(meta.expiresAt);
  if (!Number.isFinite(exp)) return false;
  return Date.now() > exp;
}

export async function appendTaskEvent(
  id: string,
  payload: AgentEventPayload
): Promise<AgentEvent> {
  const locks = getEventLocks();
  const prev = locks.get(id) ?? Promise.resolve();

  let emitted!: AgentEvent;
  const next = prev
    .catch(() => {})
    .then(async () => {
      const eventsPath = path.join(getTaskDir(id), "events.jsonl");
      let nextSeq = 1;
      try {
        const existing = await fs.readFile(eventsPath, "utf-8");
        const lines = existing.trimEnd().split("\n").filter(Boolean);
        if (lines.length > 0) {
          const last = JSON.parse(lines[lines.length - 1]) as { seq?: number };
          nextSeq = (last.seq ?? lines.length) + 1;
        }
      } catch {
        nextSeq = 1;
      }

      emitted = {
        ...payload,
        seq: nextSeq,
        ts: new Date().toISOString(),
      } as AgentEvent;

      await fs.appendFile(eventsPath, `${JSON.stringify(emitted)}\n`, "utf-8");
      publishTaskEvent(id, emitted);
    });

  locks.set(id, next);
  try {
    await next;
  } finally {
    if (locks.get(id) === next) {
      locks.delete(id);
    }
  }
  return emitted;
}

export async function readTaskEvents(
  id: string,
  afterSeq = 0
): Promise<AgentEvent[]> {
  if (!validateTaskId(id)) return [];
  const eventsPath = path.join(getTaskDir(id), "events.jsonl");
  try {
    const raw = await fs.readFile(eventsPath, "utf-8");
    const events: AgentEvent[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as AgentEvent;
        if (parsed.seq > afterSeq) {
          events.push(parsed);
        }
      } catch {
        // Ignore partially written line if any.
      }
    }
    return events;
  } catch {
    return [];
  }
}

export async function readTaskGuidelines(id: string): Promise<string | null> {
  if (!validateTaskId(id)) return null;
  try {
    return await fs.readFile(
      path.join(getTaskDir(id), "guidelines.txt"),
      "utf-8"
    );
  } catch {
    return null;
  }
}

export async function readTaskReportHtml(id: string): Promise<string | null> {
  if (!validateTaskId(id)) return null;
  try {
    return await fs.readFile(path.join(getTaskDir(id), "report.html"), "utf-8");
  } catch {
    return null;
  }
}

export async function deleteTask(id: string): Promise<boolean> {
  if (!validateTaskId(id)) return false;
  abortRunningTask(id);
  const taskDir = getTaskDir(id);
  try {
    await fs.access(taskDir);
  } catch {
    return false;
  }
  await unlockWorkspaceForDeletion(taskDir).catch(() => {});
  await fs.rm(taskDir, { recursive: true, force: true });
  return true;
}
