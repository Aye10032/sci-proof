# SciProof · 科研论文数据诚信与投稿审查平台

SciProof 是一个基于 **Next.js 16 + Vercel AI SDK v7 + Codex 架构智能体运行时 + Bubblewrap (`bwrap`) 隔离沙箱** 的全栈科研论文审查网站。科研人员可在发表前将论文稿件、原始实验数据、插图或压缩包一并上传，由无人值守智能体通过持久 Python 会话、精确代码重算与原生多模态视觉对照排查数据造假、重复使用、公式篡改、统计异常与图像复用风险，并生成内嵌可视化验证图表的独立交互式 HTML 审查报告。

## 核心架构与特性（全面对齐 OpenAI Codex 机制）

- **Codex 同款工具原语与并行调度（`ToolRouter` + `AsyncRwLock`）**：
  - **`exec_command` + `write_stdin`（Unified Exec 统一执行与持久会话）**：支持一次性命令（`rg` 高速检索、`soffice` 文档无头转换、Python 脚本执行）与常驻交互式 Python REPL 会话（`session_id` 后台保持已加载的大型 Excel/DataFrame，连续执行多步统计重算）。
  - **`apply_patch`（增量补丁编辑）**：支持 `*** Begin Patch` 上下文模糊匹配（4 级渐进容错匹配），用于在 `work/` 下增量构建与局部修补脚本及 `work/report-data.json`。
  - **`view_image`（原生多模态上下文注入）**：将工作区插图（含 `.tif`/`.tiff`/`.bmp` 自动归一化转换）直接注入主智能体对话历史进行视觉交叉核验；若所用模型不支持视觉输入，自动无感降级为 Python 定量图像分析。
  - **`update_plan`（动态任务步骤清单）**：智能体根据论文材料动态规划与勾选审查步骤，前端通过 SSE 实时追踪。
  - **`publish_report`（编译器级 Schema 校验与独立图表内嵌）**：对 `work/report-data.json` 执行严格 Zod Schema 校验（不合规字段直接退回模型自愈修补），并将 `matplotlib` / `Pillow` 生成的重算对比图与取证标注图以 Base64 内嵌进单文件 `report.html`，离线下载即可完整查看与打印导出 PDF。
- **Codex 原生多智能体按需并行协作（`spawn_agent` / `send_input` / `wait_agent` / `resume_agent` / `close_agent`）**：
  - 严格对齐 `codex-rs` 默认多智能体机制（无额外自定义角色，子智能体直接继承父线程相同的系统指令、工作区目录与沙箱工具，自动分配 `agent_names.txt` 昵称，默认 `AGENT_MAX_DEPTH=1`、`AGENT_MAX_THREADS=6`），支持 `fork_context` 历史分叉与 `<subagent_notification>` 异步完成回传。
  - **自主判断、绝不强制**：对于简单或紧耦合任务直接在主线程本地完成；当遇到多个可并行的独立核查子任务时，智能体可按需并行 `spawn_agent`，前端执行轨迹支持折叠查看各子智能体的实时思考与工具输出。
- **双层对称头尾截断与 Checkpoint Compaction**：
  - 子进程输出经 `HeadTailBuffer`（1 MiB 对称 50%/50% 头尾环形缓冲）采集防内存溢出，再按模型 Token 预算执行 UTF-8 安全居中截断。
  - 上下文接近模型窗口阈值（`CONTEXT_COMPACT_THRESHOLD`，默认 `0.75`）或遭遇窗口溢出时，自动触发 Codex Memento 风格检查点交接压缩，重注入最新 `<environment_context>`（含 `work/` 已有产物与当前计划进度），并具备压缩溢出逐条剥离自愈能力。
- **Linux `bwrap` 安全沙箱与自动回退**：
  - 在 Linux 部署环境下默认启用 Bubblewrap (`bwrap`) 内核级命名空间隔离：`--unshare-net` 阻断外网连接防止未发表数据外泄，`input/` 与 `guidelines.txt` 强制只读挂载，仅 `work/` 允许写入，且全面剔除宿主机敏感环境变量。
  - 当运行于受限容器（未开启非特权 User Namespace）或未安装 `bwrap` 的环境时，自动降级为文件系统只读证据权限锁 + 纯净环境变量隔离。
- **双模型切换与 10 天自动销毁**：
  - 支持在 `.env.local` 配置本地模型（Ollama / vLLM / SGLang / LM Studio）与在线大模型，网页端一键切换模型与 Thinking Level；任务数据默认保留 10 天后自动彻底清理，也可随时手动立即销毁。

## 支持文件格式

- **论文稿件**：`.docx`、`.doc`（自动通过 LibreOffice `soffice` 转换）、`.txt`、`.md`、`.rtf`
- **原始数据**：`.xlsx`（同时解析公式与缓存值）、`.xls`、`.csv`、`.tsv`
- **插图与演示文稿**：`.png`、`.jpg`、`.jpeg`、`.webp`、`.tif`、`.tiff`、`.bmp`、`.pptx`、`.ppt`
- **打包上传**：`.zip`

## 系统依赖安装（推荐）

建议在 Linux 服务器或开发机上安装以下系统工具以获得完整的沙箱隔离、高速检索、旧版 Office（`.doc`/`.ppt`）转换及 `matplotlib` 中文图表渲染支持：

- **`bubblewrap` (`bwrap`)**：提供与 Codex `linux-sandbox` 一致的断网与只读挂载沙箱
- **`ripgrep` (`rg`)**：提供极速文本与文件检索
- **`libreoffice` (`soffice`)**：支持 `.doc -> .docx` 与 `.ppt -> .pptx` 无头转换
- **中文字体（如 `noto-fonts-cjk`）**：确保生成的内嵌验证对比图中文标签清晰无乱码

各主流发行版安装命令：

```bash
# Ubuntu / Debian
sudo apt update && sudo apt install -y bubblewrap ripgrep libreoffice fonts-noto-cjk

# Arch Linux / Manjaro
sudo pacman -S --needed bubblewrap ripgrep libreoffice-fresh noto-fonts-cjk

# RHEL / Rocky / AlmaLinux / Fedora
sudo dnf install -y bubblewrap ripgrep libreoffice google-noto-sans-cjk-ttc-fonts
```

> 说明：若运行环境（如无特权 Docker 容器）未安装或不支持 `bwrap`，系统启动时会自动探测并平滑回退至只读文件权限锁沙箱模式，无需手动修改代码。

## 快速启动

1. **安装 Node 依赖**：
   ```bash
   pnpm install
   ```

2. **初始化 Python 科学计算沙箱环境（`.venv`）**：
   ```bash
   ./scripts/setup-python.sh
   ```

3. **配置环境变量**：
   ```bash
   cp .env.example .env.local
   ```
   编辑 `.env.local`，填写 `LOCAL_MODEL_*` 和/或 `ONLINE_MODEL_*` 的接口地址、模型名称与密钥。

4. **启动开发或生产服务**：
   ```bash
   pnpm dev
   ```
   访问 `http://localhost:3000`。
