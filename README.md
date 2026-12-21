# SciProof · 科研论文数据诚信与投稿审查平台

SciProof 是一个面向科研人员的投稿前自查工具。上传论文稿件、原始实验数据、插图或压缩包后，系统会自动对文本、数据与图像进行交叉核查，排查统计错误、公式异常、数据不一致及图像复用等潜在风险，并生成可离线查看的交互式审查报告。

## 主要功能

- **数据与统计重算**：结合论文内容与原始实验表格，自动核对数值、公式与统计结果，发现计算偏差或数据矛盾。
- **图像风险排查**：对稿件与附件中的插图进行比对分析，辅助识别疑似重复使用或异常处理的图像。
- **自定义审查重点**：提交任务时可补充期刊规范或重点核查要求，并实时查看审查进度。
- **可离线查看的审查报告**：生成内嵌核查依据与可视化对比图表的单文件 HTML 报告，支持下载归档或直接打印为 PDF。
- **灵活的模型与数据管理**：支持配置本地模型（Ollama / vLLM / SGLang / LM Studio）或在线大模型并在页面一键切换；任务数据默认保留 10 天后自动清理，也可随时手动销毁。

## 支持的文件格式

- **论文稿件**：`.docx`、`.doc`、`.txt`、`.md`、`.rtf`
- **原始数据**：`.xlsx`、`.xls`、`.csv`、`.tsv`
- **插图与演示文稿**：`.png`、`.jpg`、`.jpeg`、`.webp`、`.tif`、`.tiff`、`.bmp`、`.pptx`、`.ppt`
- **压缩包**：`.zip`

## 快速开始

### 1. 安装依赖

```bash
pnpm install
./scripts/setup-python.sh
```

> Linux 环境下建议额外安装 `bubblewrap`、`ripgrep`、`libreoffice` 及中文字体，以获得完整的隔离运行、旧版 `.doc`/`.ppt` 解析与中文图表显示支持：
> ```bash
> # Ubuntu / Debian
> sudo apt update && sudo apt install -y bubblewrap ripgrep libreoffice fonts-noto-cjk
>
> # Arch Linux / Manjaro
> sudo pacman -S --needed bubblewrap ripgrep libreoffice-fresh noto-fonts-cjk
>
> # RHEL / Rocky / AlmaLinux / Fedora
> sudo dnf install -y bubblewrap ripgrep libreoffice google-noto-sans-cjk-ttc-fonts
> ```

### 2. 配置模型

```bash
cp .env.example .env.local
```

编辑 `.env.local`，填写本地模型（`LOCAL_MODEL_*`）或在线模型（`ONLINE_MODEL_*`）的接口地址、模型名称与密钥。

### 3. 启动服务

```bash
pnpm dev
```

浏览器访问 `http://localhost:3000` 即可使用。
