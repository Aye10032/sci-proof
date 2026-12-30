import type { Metadata } from "next";
import { Geist, Geist_Mono, Noto_Sans } from "next/font/google";
import Link from "next/link";
import { FlaskConicalIcon } from "lucide-react";

import { buttonVariants } from "@/components/ui/button";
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
      <body className="flex min-h-full flex-col bg-background text-foreground sm:has-data-[slot=task-detail-page]:h-dvh sm:has-data-[slot=task-detail-page]:overflow-hidden sm:[&:has([data-slot=task-detail-page])>footer]:hidden sm:[&:has([data-slot=task-detail-page])>header>div]:max-w-[1480px]">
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

              <a
                href="https://github.com/Aye10032/sci-proof"
                target="_blank"
                rel="noopener noreferrer"
                aria-label="在 GitHub 上查看 SciProof 源码"
                className={cn(
                  buttonVariants({ variant: "ghost", size: "sm" }),
                  "text-muted-foreground hover:text-foreground"
                )}
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="currentColor"
                  aria-hidden="true"
                  data-icon="inline-start"
                  className="size-4"
                >
                  <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z" />
                </svg>
                <span>GitHub</span>
              </a>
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
