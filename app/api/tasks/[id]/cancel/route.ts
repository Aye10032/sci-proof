import { NextResponse } from "next/server";

import { cancelTask } from "@/lib/agent/scheduler";
import { validateTaskId } from "@/lib/storage/workspace";

export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  if (!validateTaskId(id)) {
    return NextResponse.json({ error: "无效的任务 ID" }, { status: 400 });
  }

  const result = await cancelTask(id);
  if (!result.ok) {
    if (result.status === "not_found") {
      return NextResponse.json(
        { error: "任务不存在或已被清理" },
        { status: 404 }
      );
    }
    return NextResponse.json(
      { error: "该任务已结束，无法取消", meta: result.meta },
      { status: 409 }
    );
  }

  return NextResponse.json({ cancelled: true, meta: result.meta });
}
