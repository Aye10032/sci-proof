import fs from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";

import {
  deleteTask,
  getTaskDir,
  isTaskExpired,
  readTaskMeta,
  resolveSafeWorkspacePath,
  validateTaskId,
} from "@/lib/storage/workspace";

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
};

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  if (!validateTaskId(id)) {
    return NextResponse.json({ error: "无效的任务 ID" }, { status: 400 });
  }

  const meta = await readTaskMeta(id);
  if (!meta) {
    return NextResponse.json(
      { error: "任务不存在或已被清理" },
      { status: 404 }
    );
  }

  if (isTaskExpired(meta)) {
    await deleteTask(id);
    return NextResponse.json(
      { error: "该任务已超过保留期限并被自动删除" },
      { status: 410 }
    );
  }

  const url = new URL(request.url);
  const relPath = (url.searchParams.get("path") || "").trim();
  if (!relPath) {
    return NextResponse.json({ error: "缺少图像路径参数" }, { status: 400 });
  }

  const taskDir = getTaskDir(id);
  let absPath: string;
  try {
    absPath = resolveSafeWorkspacePath(taskDir, relPath);
  } catch {
    return NextResponse.json({ error: "非法的图像路径" }, { status: 400 });
  }

  const normalizedRel = path.relative(taskDir, absPath).replace(/\\/g, "/");
  if (
    !normalizedRel.startsWith("input/") &&
    !normalizedRel.startsWith("work/")
  ) {
    return NextResponse.json({ error: "仅允许访问 input/ 或 work/ 下的图像" }, { status: 403 });
  }

  const ext = path.extname(absPath).toLowerCase();
  const mime = IMAGE_MIME_BY_EXT[ext];
  if (!mime) {
    return NextResponse.json({ error: "不支持直接预览的图像扩展名" }, { status: 415 });
  }

  try {
    const stat = await fs.stat(absPath);
    if (!stat.isFile() || stat.size > 15 * 1024 * 1024) {
      return NextResponse.json({ error: "图像不存在或体积过大" }, { status: 404 });
    }
    const bytes = await fs.readFile(absPath);
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Type": mime,
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return NextResponse.json({ error: "无法读取图像文件" }, { status: 404 });
  }
}
