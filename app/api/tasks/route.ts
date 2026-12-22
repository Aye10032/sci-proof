import { NextResponse } from "next/server";

import { enqueueTask, getQueueSummary } from "@/lib/agent/scheduler";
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
  readTaskMeta,
  type UploadedInputFile,
} from "@/lib/storage/workspace";

export async function GET() {
  return NextResponse.json(getQueueSummary());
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
    const latestMeta = (await readTaskMeta(meta.id)) ?? meta;

    return NextResponse.json(
      { taskId: meta.id, meta: latestMeta, queue },
      { status: 201 }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "创建审查任务失败";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
