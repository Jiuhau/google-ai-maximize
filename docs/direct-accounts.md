# Dedicated Gemini SDK accounts

The local account pool supports the independent `gemini-webapi` transport. The account alias identifies the application's dedicated local login. Use letters, numbers, underscores or hyphens, up to 128 characters. Windows reserved device names are excluded.

Run these commands from the project root, using the intended local GAM_HOME. First, sign in through the dedicated browser using the SDK setup instructions. Keep credentials out of command arguments, the account JSON and Git.

    node src/accounts-cli.js direct-check alpha
    node src/accounts-cli.js direct-add alpha
    node src/accounts-cli.js check alpha
    node src/accounts-cli.js list

The first command performs a read-only SDK probe even before the alias is registered. A successful probe must include authenticated, fresh identity evidence. Registration stores the opaque binding in the same pool as existing browser accounts, with the account disabled and no accepted operations. Missing quota or an unknown paid fallback switch does not prevent registration. `LOGIN_REQUIRED` means the dedicated SDK login is missing or invalid. Run `.\login.cmd alpha` in a local interactive terminal. The service can stay running. Example for the default alias: 账号 personal 的 Google 登录失效了，请在本机终端运行 .\login.cmd personal 重新登录（会打开一个专用 Chrome 窗口）。

    node src/accounts-cli.js accept alpha gemini.chat new --record local-validation
    node src/accounts-cli.js accept alpha gemini.chat continue --record local-validation
    node src/accounts-cli.js enable alpha
    node src/accounts-cli.js disable alpha
    node src/accounts-cli.js revoke alpha gemini.chat new

For initial personal verification, stop the local service and run `node direct/verify.mjs alpha` in a trusted interactive terminal after configuring its dedicated SDK login. This command checks both windows and explicit disabled paid fallback, asks for one explicit confirmation, and performs at most two fixed synthetic chat turns. It records fresh read-only quota evidence before each send and after each reply, with timestamps, both remaining windows, reset times when supplied, billing state, and response-match flags. Failed attempts preserve available evidence. A decrease is an observation only; independent debit is unproven. Unchanged, reset or failed samples cannot establish a debit. A depleted first-round window stops the second turn. A prior attempted verification blocks repetition for the binding. It never registers or enables the account. Acceptance requires a real independent validation record, explicit confirmation, and fresh eligibility before and after confirmation. Account management commands outside the personal verification do not generate messages. Stop the service before account management commands that require the shared exclusive home lock.

Chat new/continue, research run/followUp/status/get (see [deep research](direct-research.md)), search and analyze/followUp (see [search and analysis](direct-find.md)), image, canvas and slides (see [direct media](direct-media.md)), music and video (see [direct music and video](direct-av.md)), learning (see [learning](direct-learning.md)) and podcast, schedule and agent (see [direct tasks](direct-tasks.md)) are implemented for this transport. Each operation is accepted separately, for example `accept alpha gemini.search search --record <reference>`. Research status/get and canvas/slides get remain available with an exhausted quota because they submit nothing. Automated generation requires a matching bound identity, explicit operation acceptance, an enabled account, fresh positive five-hour and weekly quota evidence, a supported model and explicit evidence that paid fallback is disabled. Missing quota is unknown; a paid fallback switch is reported separately from the balance. If SDK quota is unavailable, the account remains registered and can be probed without consumption. There is no automatic generation in that state.

Creating a scheduled task needs Google Tasks connected to Gemini on that account. `node src/accounts-cli.js tasks-connect alpha` guides the owner through that optional consent in the dedicated browser and verifies it without sending anything to Gemini (see [first-use preparation](accounts.md#首次使用前的准备)). `node src/accounts-cli.js tasks-reset alpha` forgets a recorded `TASKS_NOT_CONNECTED`; the service may keep running.

An expired session is re-read headlessly from the account's own dedicated browser profile, before any request is sent. An account qualifies when its profile holds the registration that interactive login created (`browser.json`) or its vault says it signed in that way. Accounts configured with hand-entered credentials and no profile report `LOGIN_REQUIRED` instead. Close that account's dedicated browser windows, or the refresh reports the account as busy. If the profile session is itself signed out or belongs to another identity, the account stays at `LOGIN_REQUIRED` until the next interactive login.

A saved session is a copy. The browser keeps rotating its short-lived cookies (`__Secure-*PSIDTS`, `PSIDRTS`, `PSIDCC`), so the copy stops working after a while even though the profile is still signed in (observed 2026-12-22: the main session cookie unchanged, only those six differed, and a re-read needed no password). The re-read above covers this on the next probe, so no timer is used. Do not treat `LOGIN_REQUIRED` as a sign-out until the re-read has failed.

The direct adapter is loaded on demand. Existing browser accounts retain their original routing. If the independent SDK adapter or worker is missing, diagnostics report unavailability. Replacing the dedicated login with a different identity invalidates its binding.
