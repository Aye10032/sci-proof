import { NextResponse } from "next/server";

import {
  deleteTask,
  isTaskExpired,
  readTaskMeta,
  readTaskReportHtml,
  validateTaskId,
} from "@/lib/storage/workspace";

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

  const html = await readTaskReportHtml(id);
  if (!html) {
    return NextResponse.json(
      { error: "报告尚未生成，请稍候" },
      { status: 404 }
    );
  }

  const url = new URL(request.url);
  const isDownload = url.searchParams.get("download") === "1";

  const headers: Record<string, string> = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  };

  if (isDownload) {
    headers["Content-Disposition"] =
      `attachment; filename="sciproof-report-${id}.html"`;
  }

  return new Response(html, { headers });
}
