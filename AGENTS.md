# AGENTS.md

本文件规定在本仓库（`BiliWeb-AutoSub`）中进行开发、验证、提交与推送时必须遵守的工程约束。

---

## 核心铁律（每轮必须执行）

1. **每轮改动必须提交并推送至远程仓库**
   - 凡是对仓库产生有效改动，在完成构建与测试验证后，**必须**执行 `git add`、`git commit` 并将最新提交推送至远端 `origin/main`（`https://github.com/Alice-255A/BiliWeb-AutoSub`）。
   - **推送前必须设置本地代理环境变量**（PowerShell 每次命令为独立会话，必须在同一条命令中先设置代理再执行 `git push` 或 `gh` 命令）：
     ```powershell
     $env:HTTP_PROXY="http://127.0.0.1:33336"; $env:HTTPS_PROXY="http://127.0.0.1:33336"
     ```
     标准推送示例：
     ```powershell
     $env:HTTP_PROXY="http://127.0.0.1:33336"; $env:HTTPS_PROXY="http://127.0.0.1:33336"; git push origin main
     ```
   - 仓库归属与提交身份固定为 GitHub 账户 `Alice-255A`：
     - `user.name`: `Alice-255A`
     - `user.email`: `364071699+Alice-255A@users.noreply.github.com`
   - 提交前必须检查 `git status` 与 `git diff --stat`，严禁将 `node_modules/`、`dist/`、临时文件或敏感配置提交进仓库；提交信息须清晰概括本次改动范围。

2. **每轮改动必须完成本地验证与构建同步**
   - 修改源码、静态资源或构建脚本后，必须运行完整验证命令：
     ```powershell
     npm run verify
     ```
     该命令依次执行 TypeScript 类型检查（`typecheck`）、MV3 生产构建（`build`）与 Vitest 单元测试及产物完整性校验（`test`）。
   - 要求类型检查零报错、构建无异常、全部测试用例通过，且本地 `dist/` 产物与当前源码保持一致（`dist/` 已被 `.gitignore` 忽略，仅用于本地 Chrome 加载与验证）。

---

## 子智能体使用规范

- **允许使用子智能体（Subagents）**：在本仓库开发、排查与验证过程中，允许按需创建、委派和并行调度子智能体协作完成任务（如跨模块源码调研、独立子功能实现、代码审查、测试编写或浏览器交互验证）。
- **明确边界与防冲突**：委派任务时须在提示词中写清目标、负责的文件/模块范围与验收标准；涉及并行修改文件时应划分清晰的文件所有权或使用隔离工作区，避免多个子智能体同时写入同一文件。
- **主智能体统一收口**：所有子智能体产出的改动须由主智能体审阅与整合，并统一由主智能体执行最终的 `npm run verify` 校验、`git commit` 以及带代理的 `git push origin main`，子智能体不得绕过验证直接推送远端。

---

## 项目结构与开发规范

### 目录结构
- `src/audio/`：fMP4 音频流解析（`fmp4-parser.ts`）与重采样 / VAD（`resampler-vad.ts`）。
- `src/background/`：MV3 Service Worker 后台协调逻辑。
- `src/content/`：MAIN 世界 MSE 拦截脚本（`main-hook.ts`）、Bilibili 播放器监听、原生字幕菜单无侵入适配、字幕时间轴存储与覆盖层渲染。
- `src/offscreen/`：持久化 Offscreen Document、音频解码与本地翻译调度（Chrome 内置 `Translator` API / NLLB 回退）。
- `src/workers/`：Whisper ASR 与 NLLB 翻译独立 Web Worker。
- `src/worklet/`：实时音频流捕获 `AudioWorklet`。
- `src/popup/` 与 `src/options/`：扩展弹窗与设置页（含 OPFS 本地模型导入）。
- `src/shared/`：类型定义、语言映射、配置读写与 OPFS 模型工具。
- `public/`：MV3 `manifest.json` 与扩展图标。
- `scripts/`：图标生成（`generate-icons.mjs`）与 Vite MV3 构建脚本（`build.mjs`）。
- `tests/`：Vitest 单元测试及 `dist/` MV3 产物完整性检查（`build-integrity.test.ts`）。

### 常用命令
- `npm run typecheck`：TypeScript 严格类型检查
- `npm run build`：生成图标并构建生产版 MV3 `dist/`（包含本地 ONNX Runtime Web WASM 资产）
- `npm test`：运行 Vitest 全部测试
- `npm run verify`：依次执行 `typecheck`、`build` 与 `test`

### 每轮标准交付检查清单
1. 运行 `npm run verify`，确认类型检查、MV3 构建与全部测试通过。
2. 检查 `git status` 与 `git diff --stat`，确认无冗余文件、无误提交产物。
3. 执行 `git add` 与 `git commit`。
4. 设置代理并推送至远端：
   ```powershell
   $env:HTTP_PROXY="http://127.0.0.1:33336"; $env:HTTPS_PROXY="http://127.0.0.1:33336"; git push origin main
   ```
5. 确认推送成功且工作区干净。
