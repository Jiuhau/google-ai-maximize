[简体中文](README.md) | **English**

# Google AI Maximize

Google AI Maximize connects AI clients to your own Google AI Pro or Ultra subscription through a local Windows service. Use it through MCP or the `gmax` command line. The [Chinese README](README.md) is the complete guide to setup, permissions, tools and troubleshooting.

## Install on Windows

You need Node.js 24.14 or later, Python 3.13, uv and Google Chrome. The installer checks these prerequisites and asks before installing missing software with winget. Review the script before running this command in PowerShell.

```powershell
irm https://raw.githubusercontent.com/Jiuhau/google-ai-maximize/main/install.ps1 | iex
```

The installer starts the service, enables startup at Windows sign-in and registers MCP for supported clients it detects. Restart your client and look for `google_ai_maximize`. Ask it to echo a message locally to test the connection without using quota. Run `gmax login` when ready and enter credentials only on Google's sign-in page.

## What you can do

- **Gemini** supports chat, search, file analysis, research and media generation.
- **AI Studio** supports text, images, video, speech, music and transcription.
- **AI Mode** searches Google and returns answers with sources.
- **Flow Music** creates and edits music and separates tracks.
- **Flow** generates images and creates, edits, extends and upscales videos.
- **Notebook** manages sources, answers questions with citations and generates study materials.

Check availability with `gmax tools --available`. Access depends on your account, permissions and quota. You can retrieve prior tasks and artifacts across sessions on the same machine. Some web automation may lead to account restrictions.

## Privacy and license

For personal use on your own computer. The service uses a dedicated Chrome profile and keeps local credentials and task data outside the repository. It sends no telemetry and does not upload credentials or cookies to project servers. Google receives your requests and files you choose to submit and may retain conversation history.

The project uses the [MIT license](LICENSE). The separately installed Gemini-API dependency uses AGPL-3.0.

[Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)
