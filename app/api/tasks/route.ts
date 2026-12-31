import { NextResponse } from "next/server";

import {
  enqueueTask,
  getQueueSummary,
  getTaskQueuePosition,
  isTaskActive,
} from "@/lib/agent/scheduler";
import {
  getAgentMaxDepth,
  getMaxUploadBytes,
  getMaxUploadMb,
  getModelProfileConfig,
  normalizeThinkingLevel,
  type ModelProfileId,
} from "@/lib/config/env";
import { cleanupExpiredTasks } from "@/lib/storage/cleanup";
import {
  createTaskWorkspace,
  deleteTask,
  isTaskExpired,
  readTaskMeta,
  validateTaskId,
  type UploadedInputFile,
} from "@/lib/storage/workspace";
import type { TaskStatus } from "@/lib/storage/types";

interface TaskListStatusItem {
  status: TaskStatus;
  title?: string;
  queuePosition?: number;
  reportReady: boolean;
}

const MAX_STATUS_QUERY_IDS = 20;

export async function GET(request: Request) {
  const summary = getQueueSummary();
  const url = new URL(request.url);
  const rawIds = url.searchParams.get("ids");
  if (!rawIds) {
    return NextResponse.json(summary);
  }

  const ids = Array.from(
    new Set(
      rawIds
        .split(",")
        .map((id) => id.trim())
        .filter((id) => id.length > 0 && validateTaskId(id))
    )
  ).slice(0, MAX_STATUS_QUERY_IDS);

  if (ids.length === 0) {
    return NextResponse.json({ ...summary, tasks: {} });
  }

  const tasks: Record<string, TaskListStatusItem | null> = {};
  await Promise.all(
    ids.map(async (id) => {
      const meta = await readTaskMeta(id);
      if (!meta) {
        tasks[id] = null;
        return;
      }
      if (isTaskExpired(meta)) {
        await deleteTask(id);
        tasks[id] = null;
        return;
      }
      const status: TaskStatus =
        isTaskActive(id) && meta.status === "queued" ? "running" : meta.status;
      const queuePosition =
        status === "queued" ? getTaskQueuePosition(id)?.position : undefined;
      tasks[id] = {
        status,
        title: meta.title,
        ...(queuePosition !== undefined ? { queuePosition } : {}),
        reportReady: meta.reportReady,
      };
    })
  );

  return NextResponse.json({ ...summary, tasks });
}

export async function POST(request: Request) {
  void cleanupExpiredTasks().catch(() => {});

  try {
    const formData = await request.formData();

    const rawProfile = formData.get("modelProfile");
    const modelProfile: ModelProfileId =
      rawProfile === "local" || rawProfile === "online" ? rawProfile : "online";

    const modelConfig = getModelProfileConfig(modelProfile);
    if (!modelConfig.configured) {
      return NextResponse.json(
        {
          error: `所选模型“${modelConfig.label}”尚未在环境变量中配置完整，请先配置 ${
            modelProfile === "local" ? "LOCAL_MODEL_*" : "ONLINE_MODEL_*"
          }。`,
        },
        { status: 400 }
      );
    }

    const thinkingLevel = normalizeThinkingLevel(
      formData.get("thinkingLevel"),
      modelConfig.defaultThinking
    );

    const rawFastMode = formData.get("fastMode");
    const fastMode =
      getAgentMaxDepth() > 0 && (rawFastMode === "true" || rawFastMode === "1");

    const rawGuidelines = formData.get("journalGuidelines");
    const journalGuidelines =
      typeof rawGuidelines === "string" ? rawGuidelines : "";

    const rawFiles = formData.getAll("files");
    const fileItems = rawFiles.filter(
      (entry): entry is File =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as File).arrayBuffer === "function" &&
        (entry as File).size >= 0
    );

    if (fileItems.length === 0) {
      return NextResponse.json(
        { error: "请至少上传一个论文、数据或插图文件（也支持 .zip 压缩包）。" },
        { status: 400 }
      );
    }

    const maxBytes = getMaxUploadBytes();
    const totalUploadBytes = fileItems.reduce((sum, f) => sum + f.size, 0);
    if (totalUploadBytes > maxBytes) {
      return NextResponse.json(
        {
          error: `上传总体积超过上限（最大 ${getMaxUploadMb()} MB）。`,
        },
        { status: 413 }
      );
    }

    const uploaded: UploadedInputFile[] = await Promise.all(
      fileItems.map(async (file) => ({
        name: file.name || "upload",
        buffer: Buffer.from(await file.arrayBuffer()),
      }))
    );

    const meta = await createTaskWorkspace({
      files: uploaded,
      journalGuidelines,
      modelProfile,
      modelLabel: modelConfig.label,
      modelName: modelConfig.modelName,
      thinkingLevel,
      fastMode,
      contextWindow: modelConfig.contextWindow,
    });

    const queue = await enqueueTask(meta.id);
    const storedMeta = (await readTaskMeta(meta.id)) ?? meta;
    const latestMeta = {
      ...storedMeta,
      status: queue.startedImmediately ? ("running" as const) : storedMeta.status,
      queuePosition: queue.startedImmediately ? undefined : queue.position,
    };

    return NextResponse.json(
      { taskId: meta.id, meta: latestMeta, queue },
      { status: 201 }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "创建审查任务失败";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
