import type { Metadata } from "next";
import { Geist, Geist_Mono, Noto_Sans } from "next/font/google";
import Link from "next/link";
import { FlaskConicalIcon, ShieldCheckIcon } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { TooltipProvider } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import "./globals.css";

const notoSans = Noto_Sans({
  subsets: ["latin"],
  variable: "--font-sans",
});

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "SciProof · 科研论文数据核查与投稿审查平台",
  description:
    "基于全栈 AI Code Interpreter 工作区的论文与原始数据交叉核验、学术不端风险排查与期刊投稿规范审查工具。",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="zh-CN"
      className={cn(
        "h-full sm:has-data-[slot=task-detail-page]:h-dvh sm:has-data-[slot=task-detail-page]:overflow-hidden",
        "antialiased",
        geistSans.variable,
        geistMono.variable,
        "font-sans",
        notoSans.variable
      )}
    >
      <body className="flex min-h-full flex-col bg-background text-foreground sm:has-data-[slot=task-detail-page]:h-dvh sm:has-data-[slot=task-detail-page]:overflow-hidden sm:[&:has([data-slot=task-detail-page])>footer]:hidden">
        <TooltipProvider>
          <header className="sticky top-0 z-40 shrink-0 border-b bg-background/95 backdrop-blur">
            <div className="mx-auto flex h-14 w-full max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
              <Link
                href="/"
                className="flex items-center gap-2.5 text-foreground no-underline"
              >
                <span className="flex size-8 items-center justify-center rounded-xl bg-primary text-primary-foreground">
                  <FlaskConicalIcon className="size-4" />
                </span>
                <span className="flex items-baseline gap-2">
                  <span className="text-base font-semibold tracking-tight">
                    SciProof
                  </span>
                  <span className="hidden text-xs text-muted-foreground sm:inline">
                    科研论文数据诚信与投稿审查工作台
                  </span>
                </span>
              </Link>
              <div className="flex items-center gap-2">
                <Badge variant="secondary">
                  <ShieldCheckIcon data-icon="inline-start" />
                  Code Interpreter Agent
                </Badge>
              </div>
            </div>
          </header>

          <main className="flex min-h-0 flex-1 flex-col">{children}</main>

          <footer className="shrink-0 border-t bg-muted/30">
            <div className="mx-auto flex w-full max-w-6xl flex-col items-start justify-between gap-2 px-4 py-4 text-xs text-muted-foreground sm:flex-row sm:items-center sm:px-6">
              <span>
                SciProof · 支持本地与在线双模型（OpenAI 兼容接口）及隔离 Python 沙箱重算
              </span>
              <span>上传文件与审查报告不做永久存储，到期后自动销毁</span>
            </div>
          </footer>
        </TooltipProvider>
      </body>
    </html>
  );
}
