# 更新日志

本文件采用 [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) 格式。首次整理时将主干已有能力列入未发布条目。各项验证情况见[功能覆盖表](docs/coverage.md)。

## [Unreleased]

### Added

- macOS 支持：`./install.sh` 安装和更新，launchd 自启，`gmax` 命令，Claude Code、Codex 和 Cursor 的 MCP 登记，凭据用登录钥匙串里的密钥加密。可用 Gemini、Notebook 和 Flow Music，AI Studio、AI Mode 和 Flow 仍只在 Windows 上可用。真实账号尚未在 macOS 验收，见 [macOS 说明](docs/macos.md)。
- Windows 安装器支持服务自启、MCP 客户端登记和 `gmax` 命令行。内置使用指南、本机回显和连接诊断。
- 支持专用 Chrome 登录、多账号选择、工具和额度池开关、额度查询及本机用量记录。
- Gemini 支持对话、搜索、文件分析、深度调研、画布、学习材料和多媒体生成。多步任务和计划提醒需本人授权。
- AI Studio 支持文本、图片、视频、语音、音乐和转写。AI Mode 支持带来源的搜索和已有对话取回。
- Flow Music 支持生成、改编、延长、局部替换和分轨。Flow 支持图片和视频生成、视频编辑、延长和放大，付费操作可设置点数上限。
- Notebook 支持笔记本和来源管理、带引用问答，以及报告、幻灯片、音视频概览等学习材料生成。
- 支持跨会话检索任务、预览和导出成品、未决任务只读续取，以及经本人批准的组合工作流。
