# Gemini Apps 附件与产物传输

本模块供已通过身份、权限和原生功能检查的独立 BrowserSkill 会话使用。调用方必须先通过页面层身份校验，提供该会话实际创建的 tabId 和可信功能代码中的 CSS 选择器，并在后续生成动作前继续核对身份及额度。

## 接口

- 同步 `createTransfer({ scope, session, tabId, client, call })`，其中 client 与 call 沿用会话的 MCP 客户端和调用封装。
- `await upload(selector, assets, signal)` 将 `readAsset` 已授权返回的文件名、MIME 和 Buffer 暂存到系统用户临时目录，通过原生文件输入上传。成功返回 undefined。最多十项，合计 32 MiB。MIME 与扩展名须匹配允许清单，并通过基本内容签名或 UTF-8 校验。Office 容器签名校验不构成内部格式完整性检验。
- `await download(selector, signal)` 通过唯一、可见、明确标注下载的原生按钮请求单次浏览器下载，返回 Buffer。仅接收私有临时目录中指定的唯一普通文件，拒绝空文件、链接、多项结果及超过 32 MiB 的文件。大小限制在 BrowserSkill 保存后、应用读入前执行，当前 MCP 接口没有下载字节上限选项。调用功能仍需校验产物格式及业务归属。

## 安全边界

每次传输使用绑定的 scope、session、tabId，先 observe/sync，检查主文档的 Gemini Apps 路径和唯一目标，再把同一上下文、观察 ID 和控件事实传给 BrowserSkill。文件输入允许隐藏，需为空、可用，满足 multiple 与 accept 限制。下载仅允许明确下载标签的可见 button，拒绝链接及表单按钮。应用不会请求下载 URL 或接受本地文件路径。临时目录使用系统用户临时目录、随机新目录名，上传文件排他创建，下载不覆盖，完成或失败均清理。Windows 依赖系统用户临时目录的访问控制。没有原生控制、权限拒绝、对话框、超时或未知效果时失败；原传输实例禁止重放未知动作。调用方应关闭隔离会话并核对远端结果，避免重复提交。MCP 错误可能发生在浏览器操作已生效之后，取消也可能由 BrowserSkill 异步完成。

## 实现依据与验证

本机 `bsk upload --help`、`bsk download --help` 与 `bsk mcp` 的 listTools 清单核实了 bsk_interact.upload/download 的参数（selector、files、mode、out、overwrite、timeout_ms）及 context、observation、expect、scope、session、tab_id。上传下载采用该原生机制，MCP 调用有独立超时，使用现有 session.js 的同步和错误类型。规格选型中的开源参考用于功能边界理解，本实现没有移植外部项目源码或浏览器私有协议。

离线运行 `node --test test/pool-transfer.test.js`。覆盖临时落盘与清理、路径和 MIME 拒绝、选择器唯一性、错误站点/路径/tab、下载输出限制、取消和权限拒绝及未知效果防重。真实 Gemini 文件控件、下载按钮标签、MCP 实际动作结果结构、下载与上传最终网页状态尚未实测，现有 BrowserSkill 权限问题需要先按正式授权流程解决。实际能力通过验收并配置 verified 后方可使用。
