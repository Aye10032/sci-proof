"use client";

import * as React from "react";

export function TaskDetailLayoutSync() {
  React.useLayoutEffect(() => {
    document.documentElement.dataset.taskDetailPage = "true";
    return () => {
      delete document.documentElement.dataset.taskDetailPage;
    };
  }, []);
  return null;
}
