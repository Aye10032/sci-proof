import { Suspense } from "react";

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
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-8 sm:px-6">
      <Skeleton className="h-10 w-full rounded-2xl" />
      <Skeleton className="h-32 w-full rounded-2xl" />
      <Skeleton className="h-96 w-full rounded-2xl" />
    </div>
  );
}

export default function TaskPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  return (
    <Suspense fallback={<TaskMonitorFallback />}>
      <TaskMonitorLoader params={params} />
    </Suspense>
  );
}
