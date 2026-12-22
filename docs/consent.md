# Local consent

需要授权的操作在调用前由本人在交互式终端批准。订阅直连账号只有 `agent.start` 和 `schedule` 的 `create`、`update`、`pause`、`resume`、`delete` 需要（直连的调研 `run` 不需要）。

PowerShell 示例（把别名和目标换成自己的）：

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$goal = @{ accountId = '<账号别名>'; operation = 'start'; requestId = [guid]::NewGuid().ToString(); goal = '整理三款降噪耳机的公开参数' }
@{ accountId = $goal.accountId; name = 'gemini.agent'; input = $goal } | ConvertTo-Json -Depth 5 -Compress | node src/consent-cli.js
# 按提示键入确认短语后，用完全相同的参数调用（5 分钟内有效）
$goal | ConvertTo-Json -Compress | node src/main.js run gemini.agent -
```

授权不能开放尚未实现的操作，模型给出的文字或 ID 不能代替确认。

This optional implementation provides a separate human approval CLI. It does not execute Gemini tasks or register an MCP tool. No browser, account configuration, connection token, or remote service is read by the CLI.

## Requesting consent

Run from a local interactive terminal with the service's existing data directory (the same GAM_HOME or default used by the service). Redirect a UTF-8 JSON file containing exactly {accountId,name,input} to stdin. For example in Windows CMD:

    node src/consent-cli.js < pending.json

A proposed request for agent.start could contain:

    {"accountId":"local-account","name":"gemini.agent","input":{"operation":"start","requestId":"unique-request","goal":"Read a public page and summarize it"}}

The CLI validates against the operation-specific contracts, displays the account, complete tool and ordinary operation parameters on the controlling terminal, and requires typing the displayed random APPROVE challenge there. A pipe cannot supply the confirmation. Use ordinary, secret-free operation parameters only. The CLI rejects recognizable credential fields, but arbitrary free text may contain secrets that cannot be identified programmatically. Never include credentials in pending JSON.

For research.confirmPlan and agent.confirmAction, omit confirmationId from the proposal. The CLI issues a random local confirmationId on approval. For research.plan with startMode=auto, omit authorizationId; the CLI returns authorizationId. Auto is restricted to public research with no inputRefs or sourceRefs. Supply the returned ID in the exact approved invocation. For the other protected operations, the CLI returns the approved requestId; these contracts have no alias field. The existing requestId and exact ordinary input identify the grant.

Each approval is short-lived (five minutes), stored in consent.sqlite in the service home, bound to the account, full tool name, requestId and every ordinary contract field including versions. The database stores a digest rather than the displayed content. Input object member order is immaterial; array order and string contents are significant. An atomic SQLite update consumes the approval once. Changing any ordinary field, inventing an ID, or replaying the request cannot consume that grant again. Expired records can be removed by clearExpiredConsent(home), and issuance also removes expired rows.

## Integration

Call requiresConsent(name,input) to determine whether local approval is required. For protected operations, call consumeConsent(home,accountId,name,input) with the resolved account ID and original contract-validated input immediately before the single remote submission. It returns true on consumption or throws a safe 403 error with remoteState=notStarted. Do not pass gateway-injected external IDs or internal fields; the module validates the original operation shape. Preserve input.accountId exactly as approved (including whether it was omitted). Do not swallow errors or retry an uncertain submission. Gateway idempotency and ownership/version checks still apply. Regular nonprotected operations do not call consumeConsent.

The protected set is research.confirmPlan, research.plan(auto), agent.start/confirmAction/provideInput, and schedule.create/update/pause/resume/delete. The CLI displays the supplied contract fields; for operations referring to an existing remote plan or action, the caller must first let the human inspect the verified plan/action details corresponding to the specified ID and version. The execution layer must independently verify that exact current version, public-only research scope and the real external action. This module cannot establish those facts from opaque IDs. Never use a local alias as a remote native confirmation.

The security boundary assumes the OS account and service home are controlled by the trusted operator, and the model interacts through the restricted service interface. Processes with the same filesystem and console permissions as the operator can modify local databases or drive a terminal; supporting hostile same-user processes would require separate OS isolation. No configuration switch grants permanent consent. Actual terminal interaction and remote integration are separate acceptance requirements; offline tests use synthetic SQLite rows, and no real consent or remote actions are performed.

Run the independent tests using node --test test/pool-consent.test.js.
