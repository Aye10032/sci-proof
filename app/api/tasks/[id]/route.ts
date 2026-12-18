import { NextResponse } from "next/server";

import {
  deleteTask,
  isTaskExpired,
  readTaskEvents,
  readTaskMeta,
  validateTaskId,
} from "@/lib/storage/workspace";

export async function GET(
  _request: Request,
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

  const events = await readTaskEvents(id);
  return NextResponse.json({ meta, events });
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  if (!validateTaskId(id)) {
    return NextResponse.json({ error: "无效的任务 ID" }, { status: 400 });
  }

  const deleted = await deleteTask(id);
  if (!deleted) {
    return NextResponse.json(
      { error: "任务不存在或已被清理" },
      { status: 404 }
    );
  }

  return NextResponse.json({ deleted: true });
}
