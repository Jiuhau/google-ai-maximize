# Direct Gemini Apps quota

Developer note from the initial implementation (2026-12-21). The service has since read real subscription quotas with this adapter; `.\direct-check.cmd --check` shows them.

## Interface and scope

`await observe_usage(client)` accepts the application's own authenticated, running `gemini_webapi.GeminiClient` (including subclasses) and returns both Apps compute windows, in 5-hour then weekly order. `remainingPercent` is calculated from the server's fraction used. `resetAt`, when supplied, is UTC ISO 8601. The explicit overage AI credits preference is inverted into `paidFallbackDisabled`; absent or non-boolean values remain `null`. Timestamps are epoch milliseconds, with a 15-second validity period. There is no local usage estimate or cache fallback. The caller must confirm its own session during normal SDK authentication and keep it open during observation. An unavailable session, rejected request, unsupported version, or incomplete/malformed response raises `UsageUnavailable` with a fixed message.

## Evidence and implementation choice (2026-12-21)

- Gemini-API 2.1.1 (`gemini-webapi`, AGPL-3.0) was inspected from the locally cached published package. `GeminiClient._fetch_usage_info()` already uses `GRPC.GET_USAGE_INFO` (`jSf9Qc`), an empty payload, and `/usage`. Its implementation identifies metric types 1 and 2 as the 5-hour and weekly compute pools, type 3 as AI credits, the metric's second field as the used fraction, and the response's third field as the overage AI credits preference. Its `usage_info` property is a stored snapshot without observation time.
- CodexBar PR #4535 (merged October 16, 2026; repository MIT) establishes the separate Gemini Apps web quota source; commit `85f2b44` specifically corrects the interpretation of `percentageUsed` as a fraction. The Apps windows differ from Gemini CLI quota. See https://github.com/steipete/CodexBar/pull/4535/files.
- SelectorsHub Gemini Usage Meter documents the Apps compute windows and used-percentage semantics, including separate per-feature limits for some accounts. It documents another RPC for the in-chat meter. No license grant was visible in the repository, so its code is not reused. See https://github.com/SelectorsHub/Gemini-Usage-Meter.
- The current package's transport decorator retries API errors after closing the session and may initialize again. For this read-only operation, the adapter checks SDK account availability and live-session state explicitly, calls only the existing SDK batch transport's undecorated single-attempt function, disables close-on-error and redirects, and uses the SDK response frame decoder. The adapter implements its own narrow response projection and handles rejected/missing data with a fixed error. This avoids adding login, generation, cookie handling, new RPC discovery, or retries. It relies on private SDK interfaces, so it is version-pinned and must be reviewed before an SDK upgrade.

The project contains independently written adapter and synthetic test data, with Gemini-API left as a separately installed dependency under its original AGPL license. This work is for local personal use; no upstream source is bundled, and distribution licensing would require separate review.

## Verification

From the repository root, run `uv run --offline --no-project --python 3.13 --with gemini-webapi==2.1.1 python -B -m unittest direct.test_quota -v`. The tests construct the actual SDK client without initialization and replace only its HTTP transport with fixed, synthetic response samples. They exercise real SDK request serialization and response framing, quota direction, optional reset and preference, failure and session guards, and redacted exceptions. No account files or real authentication are used. The current Google server response and real user's quota remain to be verified during authorized application acceptance.

## MCP 额度、估算和消费统计

HTTP 工具名用点号，stdio 把点号换成下划线。三个查询都不会提交生成、改变账号偏好、开启额外付费或代替发送前校验。

- `quota.status` 沿用 `readAt` 和 `pools`，新增 `insights[池名]`。按 `accountId` 对照原账号行。池内有单位、来源和下一步，账号行说明当前是否有可用额度、限制原因及距恢复还有几秒。倒计时按返回时间计算，键包括 `5h`、`week`、`credits`、`quota`、`pause`、`pictures`，未知的时间省略。倒计时到零后请重新查询。账号可用不保证每项功能都能用。AI Studio、AI Mode 只知道本机限制，无法给出实时数字。原有额度读取可能使用缓存或刷新会话，指定 `noBrowser: true` 只用已有会话。首次没有账号时，告诉助手“登录 Google 账号”，只在 Google 页面输入密码和验证码。
- `quota.estimate` 默认在本机按计价参数估算。例如 `{"tool":"flow.video","durationSeconds":5,"resolution":"720p","count":2,"maxCredits":25}` 预计 30 点，超过本次假设的 25 点上限。模型、档位、时长、分辨率和段数可能影响结果。Veo Lite 未给档位时返回区间。Flow 改片未给原片时长时须等正式报价。音乐编辑按已有样本估算。窗口制任务没有固定单价。Notebook 指定账号时，例如 `{"tool":"notebook.studio","operation":"slides","accountId":"demo"}`，会用该账号已有会话只读查询一次，不启动浏览器。研究用 `researchStart` 和 `mode`（`fast` 或 `deep`）。也可直接查看 `quota.status` 中 Notebook 账号的 `estimates`。仅显示本次查询 20 秒内的有效单项预估，重复、缺失、旧缓存和不明项省略。百分比是 Google 预估，适用窗口未明确，`sufficient` 为服务返回的额度判断，提交前仍要复核两窗余量。`estimate: null` 表示没有可靠单值，`requiresQuote` 指明是否需以实际报价为准。本工具不索取报价，也不验证登录和使用资格。
- `quota.usage` 只读本机保留的任务。默认今天，可用 `{"period":"week","groupBy":["pool","tool","operation"]}` 查本周一以来各功能，或用 `{"period":"custom","from":"2026-01-01","to":"2026-02-01","accountId":"demo","pool":"flow"}` 查指定账号一月记录。日期按本机零点，时间戳须带时区，按任务创建时间包含起点、不含终点。可按 `accountId`（本机名或 ID）、`pool`、`tool`、`operation` 筛选，分组维度为 `account`、`pool`、`tool` 和 `operation`，默认四项一起分组。

`totals` 和 `groups` 都给出任务总数及成功数。每个请求只算原任务一次，换号尝试不另计，按最终绑定账号归组。另分未开始、排队或执行中、免额度操作、有流水、缺少流水五类。已完成但未结清、结果不明、只有窗口或余额变化都无法据此认定单次扣费。`actual.flowCredits` 只加总 Flow 对话小票，`actual.musicTokens` 只加总已结清的音乐对话用量，`musicCredits` 是同一笔用量按 12 token 折 1 音乐积分换算的显示值。两池分开，缺少凭据返回 null，明确的零点小票保留 0。报价、前后余额差和预估均不计入实扣。没有历史任务时无法还原其他客户端或网站上的消费。

AI Studio 和 Notebook 不做定时登录探测。首次使用时，缺少探测历史只表示尚未核验。AI Studio 仍需检查条款、权限及未选付费密钥。Notebook 可使用当前账号刚读到的有效单项预估。实际检查错误、登录失效和授权限制仍需处理，不会自动重新登录。旧登录告警须有相同账号绑定、相同池且时间更晚的成功证据才能撤下，仅有配置记录不算通过检查。
