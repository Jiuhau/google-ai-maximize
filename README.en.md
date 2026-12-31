<div align="center">

# Google AI Maximize

Use your Google AI Pro or Ultra subscription from AI clients and the command line through a local service on Windows or macOS.

[![MIT License](https://img.shields.io/badge/license-MIT-blue)](LICENSE) ![Windows](https://img.shields.io/badge/platform-Windows-0078D4) ![macOS](https://img.shields.io/badge/platform-macOS-555555) ![MCP](https://img.shields.io/badge/protocol-MCP-555555)

<a href="README.md">简体中文</a> · <strong>English</strong> · <a href="README.ja.md">日本語</a>

</div>

## Capabilities

Each service pool manages accounts and quotas independently. AI clients use the Model Context Protocol (MCP). The command-line interface is `gmax`.

| Service pool | Capabilities | Quota and limits |
| --- | --- | --- |
| [Gemini](docs/direct-sdk.md) | Chat, search, file analysis, deep research, media generation, Canvas, study materials, agent tasks and reminders | Check remaining percentages and reset times for 5-hour and weekly windows. Individual tools may have daily limits. |
| [AI Studio](docs/aistudio.md) | Text, images, video, speech synthesis, music and transcription | Daily web quota. Remaining balance unavailable. |
| [AI Mode](docs/aimode.md) | Google Search answers with sources and retrieval of existing conversations | Web limits apply. Remaining count unavailable. |
| [Flow Music](docs/flowmusic.md) | Generate, remix, extend, replace sections, separate stems and retrieve tracks | Check music credits, plan and recent grants |
| [Flow](docs/flow.md) | Image generation, video generation, editing, extension and upscaling | Check credits, plan and monthly reset time. Images have a separate daily quota. |
| [Notebook](docs/notebook.md) | Notebook and source management, research, cited answers and study materials | Separate 5-hour and weekly quotas with remaining percentages and reset times |

Availability depends on the account, enabled tools, permissions and quota. See the verification record and known limits in the [coverage matrix](docs/coverage.md).

## Quick start

### 1. Install

Requirements include Windows, Node.js 24.14 or later, Python 3.13, uv and Google Chrome. The installer checks dependencies and asks before using winget to install missing software.

If dependencies are missing, review the list and enter uppercase `YES` to confirm installation. Without winget, install them manually, reopen the terminal and rerun the command.

Review the source and contents of the [installer](install.ps1), then run this command in a non-elevated PowerShell window.

```powershell
irm https://raw.githubusercontent.com/Jiuhau/google-ai-maximize/main/install.ps1 | iex
```

With a local checkout, run `.\install.cmd` from the repository root. The default installation directory is `%LOCALAPPDATA%\Programs\GoogleAI-Maximize`. Set `GAM_INSTALL_DIR` before installation to override it. Before updating, wait for tasks and background retrieval to finish and follow the [update guide](docs/release-direct.md).

On macOS, run `./install.sh` from the repository root. It uses Homebrew for missing software, and the Gemini, Notebook and Flow Music pools are available. See the [macOS notes](docs/macos.md) for installation, differences from Windows and what has been verified.

The installer starts the local service, enables startup at Windows sign-in, adds `gmax` to the user PATH and registers missing MCP entries for detected installations of Claude Code, Codex and Cursor. For other clients, see [client setup](docs/stdio.md).

### 2. Verify the connection

Quit and reopen the client. Check for `google_ai_maximize` in the MCP server list. Send `hello` with `test_echo` and verify that it returns the same text. This local test requires no login or quota.

You can also check the local service in a new PowerShell window.

```powershell
gmax status
'{"text":"hello"}' | gmax run test.echo - --wait
```

## Sign in and enable services

Run `gmax login` in a new PowerShell or CMD window, or explicitly request Google AI Maximize sign-in in your client. In a noninteractive environment the service opens a separate non-elevated terminal.

| Client | Sign-in options |
| --- | --- |
| Claude Code | `/mcp__google_ai_maximize__login` · `/google_ai_maximize:login` · `! gmax login` |
| Codex | Request sign-in in chat or run `gmax login`. The `/mcp login` command handles server authentication only. |
| VS Code (Local) | `/mcp.google_ai_maximize.login` |

1. With multiple accounts, select one by number. Noninteractive calls list accounts and require an explicit choice. The login terminal shows the local name and known email address. MCP masks the address. Valid sessions are reused.

2. On first use or after session expiry, sign in to the subscribed account in the Gemini tab of the dedicated Chrome profile. Enter passwords and verification codes only on Google pages.

3. For Flow Music, select “Sign in with Google” and review the terms and permissions for the same account. Claiming credits requires access to Google One membership and benefit status. If only this authorization is missing, only Flow Music opens.

4. Keep the login terminal open and close the dedicated Chrome window to continue. Closing the terminal early also closes the browser it launched. Run `gmax login` again to restart.

5. If AI Studio presents terms, read them and enter `yes` to accept or press Enter to skip. Check each pool’s status and next steps. New direct accounts automatically enable eligible services. Existing legacy accounts retain their scope. After full success, the window opened by the AI client closes in 30 seconds or immediately on any keypress. It stays open on partial success or failure. A manual login returns to your command prompt.

### Multiple accounts

The first local account defaults to `personal`. Add an account with `gmax login work` and list original IDs with `gmax accounts`. Replace `Example_A` below with the original ID to set or change a Chinese alias.

```powershell
gmax alias Example_A 示例甲
gmax login 示例甲
```

An alias must include a Han character and be at most 32 characters long. Latin letters, digits, underscores and non-leading hyphens are allowed. Login prompts and the `accountId` parameter accept aliases or original IDs. Aliases are stored locally and clients may record display names. Avoid personal information.

## Common operations

### Using MCP

The installer registers a stdio connection with underscore-separated tool names. HTTP and CLI names use dots, as in `assistant.guide`.

| stdio tools | Usage |
| --- | --- |
| `test_echo` · `account_login` | Local echo and sign-in on explicit request. |
| `assistant_guide` | Use `status` for availability, `guide` for examples and errors, and `recommend` for pool selection. |
| `quota_status` · `quota_estimate` · `quota_usage` | Check balances, estimate costs and review local usage. Do not assume unknown costs are zero. |
| `gemini_chat` · `task_get` | Submit a chat and retrieve results by task `id`. All six pools support lookups with `waitSeconds` up to 60. You can also read `tasks:///<id>`. |
| `task_search` · `artifact_manage` | Find tasks across sessions on the same computer by topic or date. Preview, retrieve from the original record or export to an existing directory. |
| `workflow_run` | Review the plan and explicitly approve writes and usage before starting. Check progress by name or ID. |

For manual Codex setup, add this entry if it is missing. Replace the example path with the installed script path.

```toml
[mcp_servers.google_ai_maximize]
command = "node"
args = ["C:/path/to/google-ai-maximize/src/stdio.js"]
```

### Command line

Run `gmax` or `gmax --help` from any directory. These commands list available tools, show video parameters, list tasks and wait for a result. Replace `TASK_ID` with the actual task ID.

```powershell
gmax tools --available
gmax help gemini.video
gmax list
gmax get TASK_ID --wait
```

Use a new `requestId` for each new request and retain it for the same request. To test a first call, submit a short question with `gemini_chat` and `new`, then check the answer. This uses subscription quota.

Disable a tool or pool with these commands. Replace `off` with `on` to re-enable it.

```powershell
gmax tool gemini.chat off
gmax pool flow off
```

## Troubleshooting and recovery

Start with the read-only `gmax doctor` check. Apply one fix at a time. After connection changes, restart the client and repeat the echo test.

| Symptom | Action |
| --- | --- |
| Service stopped | `gmax doctor --fix service` |
| Missing registration or stale path | `gmax doctor --fix claude` · `gmax doctor --fix codex` · `gmax doctor --fix cursor` |
| `LOGIN_REQUIRED` | Run `gmax login`. For multiple accounts, specify a local name such as `gmax login personal`. |
| `GOOGLE_EMAIL_UNAVAILABLE` | Check connectivity and retry `gmax login` without re-entering the password. |
| `failed` | Read the error code and service message in `error`. [Error codes](docs/runtime.md#失败错误码) |
| `interrupted` · `remoteState: unknown` | Use `gmax pending` to track read-only reconciliation and retrieval. Avoid resubmitting with a new `requestId`. [Pending requests](docs/accounts.md#未决提交) |

Gemini account failover is off by default. When enabled, a new generation can retry once on another account only after Google explicitly ends the turn without an artifact. [Retry rules](docs/accounts.md#没生成出来就换号重做)

Gemini may retain conversations in web history. `gmax cleanup` lists conversations created by this service. Deletion requires a scope and `--apply`. Automatic cleanup is off by default. When enabled, it waits 24 hours by default after completion and retrieval. [Cleanup rules](docs/cleanup.md#自动清理)

Check both settings from the repository root.

```powershell
node src/accounts-cli.js failover-status
node src/accounts-cli.js autoclean-status
```

## Service and operation limits

### Gemini

Prefix these tools with `gemini.` and select an action with `operation`. Requests require valid subscription quota and extra billing to be disabled.

| Tool | Operations | Output and limits |
| --- | --- | --- |
| chat | new, continue | Text with conversation and turn history. [Model selection](docs/direct-sdk.md#选模型) |
| search | search | Answers and sources. Domain, date and count are prompt preferences. |
| analyze | analyze, followUp | Up to 10 files including TXT, PDF, images, DOCX, PPTX, code, audio and video. |
| research | run, followUp, status, get | Report and sources. Stepwise plan review, cancellation and export are unavailable. |
| image | generate, edit, blend, get | One image per request, selectable aspect ratio and 1K / 2K. Import assets before editing or blending. |
| canvas | create, get | Source code or documents. Editing and version listings are unavailable. |
| slides | create, get | Canvas source only. PPTX and PDF are unavailable. |
| video | generate, get | 10- or 15-second MP4 with optional reference image. Editing and GIF are unavailable. |
| music | song, instrumental, get | Short or standard MP3. |
| learning | storybook, quiz, flashcards, get | Story pages, quizzes and flashcards. |
| podcast | generate, get | Disabled due to recurring Google-side failures. [Details](docs/direct-tasks.md#播客) |
| agent | start, status, get | Information lookup and organization only. Starting requires local consent. |
| schedule | create, list, get, update, pause, resume, delete | Reminders only, once or hourly, daily, weekly, monthly or yearly. Writes require local consent. |

### AI Studio

Uses the web subscription quota without a paid API key. Confirm the first-upload notice personally in the separate activation command.

| Tool | Output and limits |
| --- | --- |
| `aistudio.generate` | Markdown with model selection, thinking level, web search, attachments and JSON schema. Carbon requires Ultra. |
| `aistudio.video` | 10-second MP4 with audio, optional reference image, aspect ratio and resolution. Enable saving to Google Drive first. |
| `aistudio.speech` | One- or two-speaker WAV with selectable voices and styles, up to about 11 minutes. |
| `aistudio.music` | MP3 songs or instrumentals. Specify duration and lyrics in the prompt. Older models support section-based arrangement. |
| `aistudio.transcribe` | Up to 8 hours, or 15 minutes with speaker identification. Timestamps are enabled by default for clips up to 10 minutes. |
| `aistudio.image` | Generate from text, edit or blend local images. Select model, aspect ratio and resolution. |

### AI Mode and Flow Music

`aimode.search` supports model selection and returns answers with sources. Retrieve a conversation by ID in read-only mode.

`flowmusic.song` uses separate music credits over HTTP. In testing, `create`, full-track `remix`, `extend` and partial `replace` each cost 5 credits. Insufficient balance blocks submission. WAV and M4A are supported. Retrieval by ID with `get` and separation with `stems` cost no credits. Separation produces four M4A tracks for vocals, drums, bass and other instruments.

### Flow

Video operations check the quoted price before submission and reject costs above the caller’s credit limit.

| Tool | Output and limits |
| --- | --- |
| `flow.video` | 3–15 second MP4 at 360p or 720p with model, aspect ratio and clip count options. Durations from 11 seconds require Ultra. Reference images and first/last frame instructions are supported without guaranteed frame matching. |
| `flow.image` | One image per request with reference images, model choice, 14 aspect ratios, 1K / 2K and thinking levels. Uses only the daily image quota. |
| `flow.upscale` | Save a higher-resolution copy. Options depend on the original and plan. 1080p typically costs 0 credits. 4K requires Ultra and 50 credits. Check the menu price. |
| `flow.edit` · `flow.extend` | Edit by prompt or extend a video in the same account by 3–10 seconds. Previous versions are retained. |

### Notebook

Notebook reuses enabled direct accounts.

| Tool | Actions |
| --- | --- |
| `notebook.manage` | Search, favorite and manage notebooks. |
| `notebook.sources` | Quick or deep research, deduplicated batch import and Drive checks and synchronization. |
| `notebook.ask` | Answers with citations. |
| `notebook.studio` | Generate and retrieve audio, PDF or PowerPoint slides, reports, video overviews, mind maps, quizzes, flashcards and infographics. Eligible interrupted tasks can resume read-only retrieval in the background using the artifact ID. |

## Security and privacy

For personal use on your own Windows or macOS computer. Grant access only to trusted local clients.

- The project collects no telemetry and sends no credentials or cookies to project servers. Google receives requests and selected files and may retain conversations.

- Direct accounts use separate Chrome profiles. Windows DPAPI encrypts credentials for the current user. On macOS they are encrypted with a key kept in the login keychain. Moving the directory or changing users may prevent decryption.

- AI Studio, AI Mode and Flow use web automation, which can lead to account restrictions. Direct Gemini web access depends on the separately installed Gemini-API (AGPL-3.0). Website changes may affect availability.

- Confirm terms, first uploads, agent starts and schedule writes personally. Creating reminders also requires linking Google Tasks.

### Data directory

The service, CLI, login, account management, stdio bridge and startup script share one data directory. Selection follows these rules.

1. Use `GAM_HOME` when set. For custom or isolated setups, use the same value in the service, terminal and client.

2. The default is `%LOCALAPPDATA%\Google AI Maximize Direct`, or `~/Library/Application Support/Google AI Maximize Direct` on macOS. It takes priority when both directories contain accounts.

3. If the default has neither `accounts.json` nor a `direct` folder and the legacy directory `%LOCALAPPDATA%\Google AI Maximize` contains accounts, keep using the legacy directory.

The service leaves directories separate and in place. Account bindings, connection tokens, tasks, consent records, assets, outputs and receipts stay outside the repository. Protect the entire directory, browser profiles and client configuration backups from sharing or commit.

## Documentation

Most linked guides are in Chinese.

| Topic | Guides |
| --- | --- |
| Setup | [Installation and updates](docs/release-direct.md) · [Clients](docs/stdio.md) · [CLI quick start](docs/cli-quickstart.md) · [Parameters](docs/cli-tools.md) |
| Accounts and tasks | [Direct and legacy accounts](docs/direct-accounts.md) · [Account management](docs/accounts.md) · [Quotas](docs/direct-quota.md) · [Tasks and errors](docs/runtime.md) · [History](docs/history.md) · [Workflows](docs/workflow.md) · [Consent](docs/consent.md) · [Asset import](docs/assets.md) · [Cleanup](docs/cleanup.md) |
| Gemini | [Login and sessions](docs/direct-sdk.md) · [Process adapter](docs/direct-transport.md) · [Search and analysis](docs/direct-find.md) · [Research](docs/direct-research.md) · [Images and Canvas](docs/direct-media.md) · [Audio and video](docs/direct-av.md) · [Learning](docs/direct-learning.md) · [Tasks and reminders](docs/direct-tasks.md) |
| Other services | [AI Studio](docs/aistudio.md) · [AI Mode](docs/aimode.md) · [Flow Music](docs/flowmusic.md) · [Flow](docs/flow.md) · [Notebook](docs/notebook.md) |
| Web accounts | [Registration](docs/onboard.md) · [Browser adapter](docs/browser.md) · [Pool setup](docs/pool-connect.md) · [Scheduling and objects](docs/pool-access.md) · [Chat troubleshooting](docs/chat-troubleshooting.md) · [Reconciliation](docs/reconcile.md) · [Research](docs/research.md) · [Search and analysis](docs/find.md) · [Media](docs/media.md) · [Canvas](docs/studio.md) · [Automation](docs/automation.md) · [File transfer](docs/transfer.md) · [Local provider](docs/local-provider.md) |

The BrowserSkill web account implementation still awaits real-account validation. Run `npm test` for development checks. Without `direct/.venv`, the offline end-to-end script `direct/e2e.mjs` is skipped unless `GAM_DIRECT_PYTHON` points to an existing environment’s `python.exe`. See test output for simulations and the coverage matrix for real-account checks.

## License

This project is licensed under the [MIT License](LICENSE).

[Security and vulnerability reporting](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)
