import { Suspense } from "react";

import { TaskDetailLayoutSync } from "@/components/task-detail-layout-sync";
import { TaskMonitor } from "@/components/task-monitor";
import { Skeleton } from "@/components/ui/skeleton";

async function TaskMonitorLoader({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <TaskMonitor taskId={id} />;
}

function TaskMonitorFallback() {
  return (
    <div
      data-slot="task-detail-page"
      className="mx-auto flex min-h-0 w-full max-w-[1480px] flex-1 flex-col gap-4 px-4 py-4 sm:overflow-hidden sm:px-6"
    >
      <Skeleton className="h-9 w-full shrink-0 rounded-2xl" />
      <Skeleton className="h-36 w-full shrink-0 rounded-2xl" />
      <Skeleton className="min-h-80 w-full flex-1 rounded-2xl sm:min-h-0" />
    </div>
  );
}

export default function TaskPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return (
    <>
      <TaskDetailLayoutSync />
      <Suspense fallback={<TaskMonitorFallback />}>
        <TaskMonitorLoader params={params} />
      </Suspense>
    </>
  );
}
