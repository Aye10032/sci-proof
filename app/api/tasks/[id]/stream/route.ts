import { NextResponse } from "next/server";

import { subscribeTaskEvents } from "@/lib/storage/event-bus";
import type { AgentEvent } from "@/lib/storage/types";
import {
  deleteTask,
  isTaskExpired,
  readTaskEvents,
  readTaskMeta,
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

  const url = new URL(request.url);
  const rawAfter = Number.parseInt(url.searchParams.get("afterSeq") || "0", 10);
  const afterSeq = Number.isFinite(rawAfter) && rawAfter >= 0 ? rawAfter : 0;

  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      let lastSentSeq = afterSeq;
      let unsubscribe: (() => void) | null = null;
      let keepAliveTimer: ReturnType<typeof setInterval> | null = null;

      const closeStream = () => {
        if (closed) return;
        closed = true;
        if (keepAliveTimer) {
          clearInterval(keepAliveTimer);
          keepAliveTimer = null;
        }
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
        try {
          controller.close();
        } catch {
          // Stream may already be closed.
        }
      };

      const sendEvent = (event: AgentEvent) => {
        if (closed || event.seq <= lastSentSeq) return;
        lastSentSeq = event.seq;
        const frame = `id: ${event.seq}\nevent: message\ndata: ${JSON.stringify(
          event
        )}\n\n`;
        try {
          controller.enqueue(encoder.encode(frame));
        } catch {
          closeStream();
          return;
        }

        if (
          event.type === "status" &&
          (event.status === "completed" ||
            event.status === "failed" ||
            event.status === "cancelled")
        ) {
          closeStream();
        }
      };

      request.signal.addEventListener("abort", closeStream, { once: true });

      const backlog = await readTaskEvents(id, afterSeq);
      for (const ev of backlog) {
        sendEvent(ev);
      }

      const latestMeta = await readTaskMeta(id);
      if (
        !latestMeta ||
        latestMeta.status === "completed" ||
        latestMeta.status === "failed" ||
        latestMeta.status === "cancelled"
      ) {
        closeStream();
        return;
      }

      unsubscribe = subscribeTaskEvents(id, sendEvent);

      keepAliveTimer = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(": keepalive\n\n"));
        } catch {
          closeStream();
        }
      }, 15_000);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
