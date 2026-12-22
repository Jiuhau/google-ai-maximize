# 本地素材管理

仅受信任的本机操作者使用以下命令。从已登记账号导入本地文件，并获得随机生成的不透明 `ref`，供 `inputRefs` 使用。单个文件最多 20 MiB。只有明确支持素材的操作才能用，一般不能传本机路径、网址或大段 Base64；例外是直连账号的[文件分析](direct-find.md#文件分析)，可以直接填本机绝对路径。

```sh
node src/assets-cli.js import <accountId> <file>
node src/assets-cli.js import-task <accountId> <taskId> <filename>
```

命令返回 JSON，其中包括 ref、filename、mimeType、sizeBytes。第二种入口仅接受已成功的 Gemini 任务、任务结果记录中唯一匹配的文件名、账号登记身份与持久化 owners 一致的产物。任务数据库只读，产物会复制进素材库。普通导入禁止从服务数据目录直接导入，以免绕开任务归属核验。

共用接口 `importAsset(home, accountId, file)`、`importTaskAsset(home, accountId, taskId, filename)`、`readAsset(home, accountId, ref)` 均为异步。读取返回 filename、mimeType、bytes（Buffer）。网关需将已绑定账号注入 readAsset，不接受调用者提供的任意路径。

## 本地校验

- GAM_HOME 默认值与服务一致。资产保存在 assets 下按登记账号 ID 与身份摘要分区，不含源路径。引用含随机值并绑定整个文件及元数据的 SHA-256 摘要，已有引用对应的数据被修改即拒绝。
- 单文件上限 20 MiB，拒绝空文件、账号不匹配、文件名穿越、符号链接、目录联接、硬链接、Windows 设备名及数据流文件名。数据目录和登记文件应由受信任的 Windows 用户控制。Node 可移植文件接口不能防住同一操作系统用户蓄意并发替换父目录或重写全部服务数据库的行为。
- 支持 PNG/JPEG/GIF/WebP、UTF-8 TXT/Markdown/CSV/TSV、普通无宏 DOCX/XLSX/PPTX、PDF、WAV/MP3、含视频轨的 MP4/MOV 及纯音频 M4A。Office 检查 ZIP 目录、压缩大小、CRC、路径和指定格式的内容类型，拒绝宏、嵌入可执行内容、加密 ZIP、旧式 Office OLE 及超限展开。文件格式检查为保守的本地筛查，完整解码、恶意内容检测及实际远端附件限制需另行验证。
- 参考两份 Gemini 规格及选型中的附件与产物要求，复用现有账号登记、任务目录及 owners 绑定。已选 MIT 项目侧重远端媒体文件解析、附件交互及生成结果，未发现本轮本地素材归属校验的直接复用项。本模块独立实现，未移植第三方代码。
- 离线验证 `node --test test/pool-assets.test.js`。无实际网页调用、媒体上传或 Gemini 原生功能验收。网关注册、资源 URI 下载授权、远端支持格式与大小验证由集成层完成。
