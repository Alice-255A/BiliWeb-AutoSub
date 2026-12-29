# BiliWeb-AutoSub

Chrome Manifest V3 插件：在 Bilibili 网页端视频中实现**纯本地语音识别生成字幕**、**语种自动检测与本地离线翻译**，并无缝复用 Bilibili 播放器原生字幕按钮 UI。

## 核心特性

1. **纯本地语音识别（无云端 ASR 依赖）**
   - 在持久化 Offscreen Document + 独立 Web Worker 中通过 `@huggingface/transformers` v4 本地运行多语种 Whisper ONNX 模型（优先 WebGPU 显卡加速，自动回退 WASM）。
   - ONNX Runtime Web WASM/JSEP 二进制文件随扩展本地打包于 `dist/ort/`，满足 MV3 CSP。
   - 支持首次从 `hf-mirror.com` / `huggingface.co` 缓存到本地浏览器存储，或通过设置页**直接导入本地模型文件夹到 OPFS** 实现完全断网运行。
2. **自动检测语言并本地翻译为浏览器默认语言**
   - 基于 Whisper 编码器输出单步语言 Token 识别 + 文本脚本校验 + 滑动窗口稳定性过滤，准确识别视频 spoken language。
   - 当识别语言与浏览器默认语言（`chrome.i18n.getUILanguage()`）不同时，自动触发两级纯本地翻译：
     - **一级引擎（优先）**：Chrome 内置离线 `Translator` API（端侧低延迟、零额外模型显存占用）。
     - **二级引擎（自动回退）**：本地 `Xenova/nllb-200-distilled-600M` 量化 ONNX 模型（支持全版本 Chrome 与冷门语种）。
3. **手动选择目标语言 & 手动关闭自动翻译**
   - 在 Bilibili 播放器字幕面板及插件 Popup / 设置页中均可随时切换目标语言（默认 `跟随浏览器` 或手动指定 19 种常用语言），也可一键关闭自动翻译并即时恢复仅显示原文。
4. **复用 Bilibili 原生字幕按钮 UI 并完全兼容原生字幕**
   - 当视频存在原生字幕按钮（`.bpx-player-ctrl-subtitle`）时，直接保留全部原生字幕轨道与关闭按钮，在原菜单内无侵入挂载 `本地 AI 字幕` 功能区。
   - 当视频无官方字幕导致 B 站隐藏或移除字幕按钮时，自动显露原按钮或在控制栏相同位置补全原生风格字幕按钮；SPA 切页到有原生字幕的视频时自动无感迁移回原生菜单。
   - 选择任意 B 站原生字幕轨道时自动暂停本地字幕覆盖层，避免双字幕重叠；开启本地字幕时可自动关闭当前激活的原生轨道，随时可一键切回原生字幕。
5. **双路低延迟音频采集**
   - **主路径（MSE fMP4 预缓冲）**：在 MAIN 世界透明拦截 `audio/*` `SourceBuffer`，解析 `mdhd`/`tfdt`/`trun` 精确媒体时间戳，利用 B 站预加载缓冲实现近零延迟、支持静音/倍速/进度条拖拽的字幕生成。
   - **回退路径（实时流捕获）**：当视频未使用独立 MSE 音频流时自动回退至 `video.captureStream()` + `AudioWorklet`（16 kHz 单声道 + 能量 VAD）。

## 安装与构建

环境要求：Node.js >= 20、Chrome 桌面版（推荐 Chrome 138+ 以启用内置离线 `Translator` API 及 WebGPU）。

```bash
npm install
npm run verify
```

加载到 Chrome：
1. 打开 `chrome://extensions`
2. 开启右上角 **开发者模式**
3. 点击 **加载已解压的扩展程序**，选择项目下的 `dist/` 目录
4. 打开任意 Bilibili 视频页（`/video/BV...`、`/bangumi/play/...`、`/list/...`、`/cheese/play/...`），悬停或点击播放器右下角 **字幕** 按钮即可使用。

## 开发命令

- `npm run typecheck`：TypeScript 严格类型检查
- `npm test`：运行 Vitest 单元测试与构建产物完整性测试
- `npm run build`：生成图标并构建生产版 MV3 `dist/`
- `npm run verify`：依次执行 `typecheck`、`build` 与 `test`
