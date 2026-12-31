# 安全与隐私

Google AI Maximize 仅供个人在自己的 Windows 或 macOS 电脑上使用。只给可信的本机客户端接入权限。

## 登录与数据

- 通过 `gmax login` 在专用 Chrome 中登录。密码和验证码只填在 Google 页面。直连账号使用独立的浏览器配置，凭据由当前 Windows 用户的 DPAPI 加密保存，macOS 上用存在登录钥匙串里的密钥加密保存。
- 项目不收集遥测数据，也不向项目服务器上传凭证或 Cookie。访问 Google 服务时会使用登录态，Google 会收到请求内容和你选择提交的文件，网页可能保留对话。
- 账号绑定、连接令牌、任务记录、素材和成品保存在仓库外。请保护整个数据目录和浏览器配置，避免共享或提交。详见[数据目录](README.md#数据目录)和[登录与会话](docs/direct-sdk.md)。

## 私密报告漏洞

请使用 GitHub Private Vulnerability Reporting。打开[仓库安全页](https://github.com/Jiuhau/google-ai-maximize/security)，在 **Advisories** 中选择 **Report a vulnerability**。如果入口暂不可用，请先联系维护者确认私密渠道，暂缓公开漏洞细节。

请写明受影响的版本或提交号、影响范围和最小复现步骤，使用模拟数据。公开 Issue、PR 和私密报告都请去掉 Cookie、令牌、密码、密钥、账号邮箱、账号标识、会话编号和私人路径。切勿附带完整会话日志、连接文件或浏览器配置。
