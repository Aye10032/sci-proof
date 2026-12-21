import { Suspense } from "react";
import { connection } from "next/server";

import { AuditWorkbench } from "@/components/audit-workbench";
import { Skeleton } from "@/components/ui/skeleton";
import { getQueueSummary } from "@/lib/agent/scheduler";
import { getPublicAppConfig } from "@/lib/config/env";

async function DynamicWorkbench() {
  await connection();
  const config = getPublicAppConfig();
  const initialQueue = getQueueSummary();
  return <AuditWorkbench config={config} initialQueue={initialQueue} />;
}

function WorkbenchFallback() {
  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-8 sm:px-6">
      <div className="flex flex-col gap-2">
        <Skeleton className="h-8 w-80" />
        <Skeleton className="h-4 w-full max-w-2xl" />
      </div>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <Skeleton className="h-96 rounded-2xl lg:col-span-7" />
        <Skeleton className="h-96 rounded-2xl lg:col-span-5" />
      </div>
    </div>
  );
}

export default function HomePage() {
  return (
    <Suspense fallback={<WorkbenchFallback />}>
      <DynamicWorkbench />
    </Suspense>
  );
}
