import { NextResponse } from "next/server";

import { getPublicAppConfig } from "@/lib/config/env";
import { cleanupExpiredTasks } from "@/lib/storage/cleanup";

export async function GET() {
  void cleanupExpiredTasks().catch(() => {});
  return NextResponse.json(getPublicAppConfig());
}
