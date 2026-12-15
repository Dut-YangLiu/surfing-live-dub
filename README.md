# Surfing 同声传译 · 网页视频双轨控音方案

专为电脑在线网站视频（YouTube、B站、Coursera、Udemy、Twitch、X、播客与任意网页播放器）打造的**开源免费实时同声传译工具**，无需安装虚拟声卡或第三方系统混音器，完整实现：

1. **实时同声传译**：Chrome 标签页无损音频采集 + VAD 智能分句 + 流式识别、翻译与语音播报，支持网页悬浮双语字幕（含全屏视频）与历史记录导出。
2. **真·双轨独立控音**：基于 Web Audio 独立增益图，原声道 `0%–100%`、译声道 `0%–200%` 增益（内置防削波限幅器）独立调节；支持**原声拉至 0% 彻底静音而不影响语音识别**，以及译声播报时**自动压低原声（Auto-Ducking）**。
3. **输出声道语言自由切换**：同传过程中随时热切换中文（简/繁）、英语、日语、韩语、法语、德语、西班牙语、俄语等。
4. **多音色选择与人声模仿**：
   * 默认内置 **Edge-TTS（完全免费、免 Key）**，支持多语种上百种微软高自然度男女音色，并可即时试听。
   * 内置 **参考音色库**：支持**一键采集当前网页视频说话人 8 秒无损原声**或上传本地 5–10 秒干声，对接 **硅基流动 CosyVoice2 / 本地开源 GPT-SoVITS / CosyVoice / Fish Speech / ElevenLabs** 实现指定人声音色模仿。

---

## 快速启动（2 步完成）

### 第 1 步：启动本地同传引擎
```bash
git clone https://github.com/Dut-YangLiu/surfing-live-dub.git
cd surfing-live-dub
./start.sh
# 或
npm install && npm start
```
启动后会监听 `http://127.0.0.1:18765`。

### 第 2 步：加载 Chrome 扩展
1. 在 Google Chrome 地址栏打开 `chrome://extensions/`
2. 开启右上角 **开发者模式**
3. 点击 **加载已解压的扩展程序**，选择本项目下的 `extension/` 目录
4. 建议将该扩展固定（Pin）到浏览器右上角工具栏。

### 开始使用
1. 打开任意外语视频网页（如 YouTube、Coursera、B站等）。
2. 点击浏览器右上角 **Surfing 同声传译** 图标，打开右侧控制台（不遮挡视频）。
3. 点击右上角 **开始同传**，即可开始实时双语字幕 + 双轨同声播报。

---

## 引擎选型建议（支持双模式一键切换）

### 模式 A：⚡ Google Gemini 4 Live 原生端到端同传（低延迟 + 原音色复刻推荐）
* 在侧边栏「引擎与热词」页填入 Google AI Studio API Key（Google AI Pro 会员每月赠送 \$10 赠金，约可看 4.5 小时）并点击 **测试连接**。
* 采用 `gemini-4-live-translate` 双向 WebSocket 连续流式传输：直接 Audio → Audio，**默认自动复刻视频原讲师音色与语调**，同时支持切换 Gemini 预设音色与自定义热词表；视频暂停 3.5 秒后自动停止发包，零浪费额度。

### 模式 B：🆓 免费三段式引擎（0 元开箱即用）

| 模块 | 默认 0 元免费方案（开箱即用） | 进阶极速 / 高相似度方案 |
| :--- | :--- | :--- |
| **语音识别 (ASR)** | 本地离线 `Xenova/whisper-base`（首次运行自动下载 ~75MB，国内可在「引擎与热词」填 `https://hf-mirror.com` 加速） | **Groq `whisper-large-v3-turbo`**（官网免费注册即有大量额度，延迟 < 300ms，几乎不占 CPU，强烈推荐） |
| **实时翻译 (MT)** | 免费免 Key 多语种翻译（支持术语热词表） | **DeepSeek / Groq / Gemini / 本地 Ollama**（口语更自然，完整支持专业术语热词） |
| **输出音色 (TTS)** | **Edge-TTS**（免费免 Key，300+ 微软高自然度多语种音色） | **硅基流动 CosyVoice2** / **本地 GPT-SoVITS / CosyVoice / Fish Speech** / **ElevenLabs**（上传或直接采集 8 秒视频原声模仿指定人声） |

---

## 项目结构

* `server/` — 本地 Node.js 同声传译引擎（ASR / 翻译 / Edge-TTS / 零样本音色克隆 / WebSocket 管线）
* `extension/` — Chrome Manifest V3 扩展（`tabCapture` + Offscreen 双轨 Web Audio 混音器 + 网页悬浮双语字幕 + 侧边栏控制台）
* `data/` — 自动生成的本地配置、模型缓存与参考音色库
