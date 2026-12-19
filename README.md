# SpeechSync

完全离线运行的跨平台桌面端**语音同步提词 + 演讲时间轴分析软件**（支持 Windows / macOS / Linux）。

## 核心功能

- **上传讲稿 & 实时逐字跟随**：支持 `.txt` / `.md` 讲稿，本地运行 `Zipformer` 中英双语流式模型，演讲时实时逐字高亮、自动居中滚动，支持口癖容错、跳读重定位与手动点击校准。
- **录后离线高精度精修**：停录后自动使用 `Silero VAD + SenseVoice` 离线重算时间轴，精准区分漏读、重复朗读与停顿。
- **任意划词查时间 & 一键试听**：在复盘界面用鼠标拖选任意字句或点击段落，立即显示起止时间、耗时、占比与语速（支持墙钟/有效发声两种口径），并可一键精准回放该段原声，支持导出 Markdown / CSV 报告。

## 直接下载使用（普通用户）

前往本仓库的 **Releases** 页面下载对应系统安装包（已内置离线模型，下载双击即可使用，无需配置环境）：
- **Windows**：`SpeechSync-*-win-x64-setup.exe`（安装版）或 `SpeechSync-*-win-x64-portable.exe`（绿色版）
- **macOS**：`SpeechSync-*-mac-arm64.dmg`（Apple Silicon）或 `SpeechSync-*-mac-x64.dmg`（Intel）
- **Linux**：`SpeechSync-*-linux-x64.AppImage`

## 本地开发与构建

```bash
npm install
npm run download-models
npm run dev
```

运行测试与探针：
```bash
npm test
npm run probe
```
