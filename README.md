# SciProof · 科研论文数据诚信与投稿审查平台

SciProof 是一个基于 **Next.js 16 + Vercel AI SDK v7 + 隔离 Python Code Interpreter 工作区** 的全栈论文审查网站。科研人员可在发表前将论文稿件、原始实验数据、插图或压缩包一并上传，由 AI Agent 编写并执行 Python 代码进行真实数据重算与交叉核验，排查数据造假、重复使用、公式覆盖、统计异常与图像复用风险，并生成可下载的独立交互式 HTML 审查报告。

## 核心特性

- **双模型环境变量配置（OpenAI 兼容协议）**：
  - 在 `.env.local` 中配置**本地模型**（Ollama / vLLM / LM Studio / SGLang 等）与**在线大模型**的 Base URL、API Key 与模型名称。
  - 网页端支持一键切换模型，并可动态调节 **Thinking Level**（关闭 / 低 / 中 / 高 / 默认）。
- **Code Interpreter 工作区 Agent**：
  - 上传文件（支持多文件直传与 `.zip` 压缩包自动安全解压）存放于独立隔离任务目录。
  - Agent 通过 `run_python` 沙箱调用 `pandas`、`numpy`、`scipy`、`openpyxl`、`xlrd`、`python-docx`、`python-pptx`、`Pillow`、`imagehash`、`matplotlib` 等库完成解析、统计重算与图像感知哈希比对，并结合多模态 `inspect_image` 工具核对插图内容。
- **可选期刊投稿规范审查**：
  - 在工作台文本框粘贴目标期刊的 Author Guidelines 后，Agent 将在数据核查结束后追加一轮针对字数、结构、格式、参考文献与伦理声明的逐项检查。
- **临时存储与 10 天自动清理**：
  - 免登录、生成独立任务链接，通过 SSE 实时展示 Agent 思考、代码执行与报告结果；数据默认保留 10 天后自动销毁，也可随时手动立即删除。

## 支持文件格式

- **论文稿件**：`.docx`、`.doc`（自动通过 LibreOffice `soffice` 转换）、`.txt`、`.md`、`.rtf`
- **原始数据**：`.xlsx`（同时解析公式与缓存值）、`.xls`、`.csv`、`.tsv`
- **插图与演示文稿**：`.png`、`.jpg`、`.jpeg`、`.webp`、`.tif`、`.tiff`、`.bmp`、`.pptx`、`.ppt`
- **打包上传**：`.zip`

## 快速启动

1. **安装 Node 依赖**：
   ```bash
   pnpm install
   ```

2. **初始化 Python 沙箱环境（`.venv`）**：
   ```bash
   ./scripts/setup-python.sh
   ```

3. **配置环境变量**：
   ```bash
   cp .env.example .env.local
   ```
   编辑 `.env.local`，填写 `LOCAL_MODEL_*` 和/或 `ONLINE_MODEL_*` 的实际接口地址、模型名称与密钥。

4. **启动开发或生产服务**：
   ```bash
   pnpm dev
   ```
   访问 `http://localhost:3000`。
