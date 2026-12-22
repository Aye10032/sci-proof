import { NextResponse } from "next/server";

import {
  getTaskQueuePosition,
  prepareTaskForDeletion,
} from "@/lib/agent/scheduler";
import {
  deleteTask,
  isTaskExpired,
  readTaskEvents,
  readTaskMeta,
  validateTaskId,
} from "@/lib/storage/workspace";

export async function HEAD(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  if (!validateTaskId(id)) {
    return new NextResponse(null, { status: 400 });
  }

  const meta = await readTaskMeta(id);
  if (!meta) {
    return new NextResponse(null, { status: 404 });
  }

  if (isTaskExpired(meta)) {
    await deleteTask(id);
    return new NextResponse(null, { status: 410 });
  }

  return new NextResponse(null, { status: 200 });
}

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

  const liveQueue =
    meta.status === "queued" ? getTaskQueuePosition(id) : null;
  const enrichedMeta = liveQueue
    ? {
        ...meta,
        queuePosition: liveQueue.position,
        queueAhead: liveQueue.ahead,
        stageMessage: liveQueue.message,
      }
    : meta;

  const events = await readTaskEvents(id);
  return NextResponse.json({ meta: enrichedMeta, events });
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  if (!validateTaskId(id)) {
    return NextResponse.json({ error: "无效的任务 ID" }, { status: 400 });
  }

  await prepareTaskForDeletion(id);
  const deleted = await deleteTask(id);
  if (!deleted) {
    return NextResponse.json(
      { error: "任务不存在或已被清理" },
      { status: 404 }
    );
  }

  return NextResponse.json({ deleted: true });
}
