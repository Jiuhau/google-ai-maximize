# 在 macOS 上使用

项目最初只在 Windows 上开发和验收。macOS 上能安装、自启、登记客户端并使用其中三个额度池，另外三个暂不可用。本页只写和 Windows 不一样的地方，其余照[首页](../README.md)和[安装与更新](release-direct.md)。

## 支持范围

| 额度池 | macOS | 说明 |
| --- | --- | --- |
| Gemini | 可用 | 走网页直连，不依赖系统 |
| Notebook | 可用 | 复用 Gemini 的直连账号 |
| Flow Music | 可用 | 走 HTTP 接口 |
| AI Studio | 暂不可用 | 靠 Windows UI Automation 操作网页，macOS 没有对应的驱动 |
| AI Mode | 暂不可用 | 同上 |
| Flow | 暂不可用 | 同上 |

暂不可用的三个池不会出现在工具清单里，登录时不开通，`gmax doctor` 写明「这台电脑的系统暂不支持」。

### 验证情况

已在 macOS 26（Apple 芯片）上实测：

| 项目 | 结果 |
| --- | --- |
| 安装、重复安装升级、依赖安装失败后的自动回退 | 通过 |
| launchd 自启、`gmax status`、本机回显、`gmax doctor` 及各项 `--fix` | 通过 |
| 向 Claude Code 和 Codex 登记 MCP | 通过 |
| 登录窗口、专用 Chrome 登录、登记账号（Pro 订阅账号） | 通过 |
| Gemini 对话、联网搜索、本机文件分析、图片生成并保存 | 通过 |
| Notebook 列出和新建笔记本、添加本机文件来源、带引用问答 | 通过 |
| Flow Music 生成并保存 WAV | 通过 |
| Gemini、Notebook、Flow Music 的额度和档位读取 | 通过 |
| 两套离线测试，含用真实 Chrome 无头读取假 cookie 的专用浏览器测试 | 通过 |

其余操作（Gemini 的调研、视频、音乐、画布、学习材料、多步任务和提醒，Notebook 的研究和成品，Flow Music 的改编、延长和分轨）走的是同一套账号、会话和进程机制，但**没有在 macOS 上逐项验收**，功能覆盖表里的记录都来自 Windows。遇到问题请提 Issue，附 `gmax doctor` 的输出（不要附连接文件和账号信息）。

## 安装

需要 macOS、Node.js 24.14 或更高版本、Python 3.13、uv 和 Google Chrome。缺项时安装器列出命令，输入大写 `YES` 后通过 Homebrew 安装（Python 由 uv 安装）。没有 Homebrew 时手动补齐后重跑。

在源码主目录运行：

```sh
./install.sh
```

也可以核对[安装脚本](../install.sh)后在线安装，默认装到 `~/Library/Application Support/Programs/GoogleAI-Maximize`，可用 `GAM_INSTALL_DIR` 指定别的独立目录。更新重跑同一条命令。

```sh
curl -fsSL https://raw.githubusercontent.com/Jiuhau/google-ai-maximize/main/install.sh | bash
```

PATH 里的 Node.js 版本不够时，安装器会接着找 Homebrew 的 `node` 和 `node@24`。选中的那一份写进自启登记、`gmax` 启动脚本和客户端的 MCP 登记，之后换 Node.js 的位置要重跑 `./install.sh`。

验证连接：

```sh
gmax status
echo '{"text":"hello"}' | gmax run test.echo - --wait
```

## 和 Windows 的差别

| 项 | Windows | macOS |
| --- | --- | --- |
| 数据目录 | `%LOCALAPPDATA%\Google AI Maximize Direct` | `~/Library/Application Support/Google AI Maximize Direct` |
| 凭据加密 | 当前用户的 DPAPI | AES-256-GCM，主密钥存在登录钥匙串（服务名 `Google AI Maximize`） |
| 自启 | 计划任务 `GoogleAIMaximize` | 用户级 launchd 登记 `io.github.jiuhau.google-ai-maximize`（`~/Library/LaunchAgents`） |
| `gmax` 命令 | 安装目录的 `bin` 加进用户 PATH | 写一个启动脚本到 `~/.local/bin/gmax`；该目录不在 PATH 时在 `~/.zprofile` 追加一行 |
| 安装与修复 | `.\install.cmd`，`.\install.cmd -Fix service` | `./install.sh`，`./install.sh --fix service` |
| 登录结束的方式 | 关闭专用 Chrome 窗口 | 按 ⌘Q 退出专用 Chrome，或回到登录终端按回车 |
| 登录窗口 | 新开 CMD 窗口，成功后 30 秒自动关闭 | 新开「终端」窗口，结束后留给本人关闭 |
| 自定义 `GAM_HOME`、`GAM_PROXY` | 设成用户环境变量 | 安装时终端里的值会写进自启登记；终端里用 `gmax` 时要设成同一个值（例如写进 `~/.zprofile`） |

### 登录

macOS 的应用关掉最后一个窗口后仍在运行，所以「关闭窗口」不能当作登录结束的信号。登录完成后按 ⌘Q 退出专用 Chrome，或者回到登录终端按回车，由程序替你退出它。只点窗口左上角的红色按钮，终端会一直等到超时。

### 凭据

文件名仍以 `.dpapi` 结尾，内容在 macOS 上是 AES-256-GCM 密文。主密钥第一次用到时生成，存在当前用户的登录钥匙串里，只有登录后的本人能读。每个文件的密钥还和它所在的路径绑定，移动数据目录后原文件无法解密，需要重新登录。经 SSH 登录、钥匙串未解锁时读不到主密钥，会报需要重新登录。

删除钥匙串里的 `Google AI Maximize` 条目等于作废所有已保存的登录。

## 停用与卸载

```sh
node scripts/autostart/launchd.mjs status       # 查看自启登记
node scripts/autostart/launchd.mjs unregister   # 停掉服务并删除自启登记，数据目录原样保留
rm ~/.local/bin/gmax                            # 去掉命令
```

客户端里的 `google_ai_maximize` 登记按各自的配置方式撤掉。安装时改过的配置文件旁边留有 `*.gam-*.bak` 备份。

## 开发与测试

```sh
npm test
cd direct && ./.venv/bin/python -B -m unittest discover -s . -p 'test_*.py'
```

`npm test` 会先加载 `scripts/env-for-tests.mjs`。macOS 的临时目录在 `/var` 这个系统链接后面，而服务拒绝经过链接的数据目录，这个脚本把临时目录换成真实路径，并让测试覆盖全部六个池（测试用假页面，不需要 Windows）。直接用 `node --test` 跑单个文件时请加上 `--import ./scripts/env-for-tests.mjs`。

Python 测试会真的加密和解密，第一次运行时在登录钥匙串里生成上面说的那个主密钥条目，和正式安装用的是同一个。

平台差异集中在这几个文件：`src/platform.js`、`direct/seal.py`、`direct/guard.py`、`direct/dedicated_browser.py`、`scripts/setup-mac.mjs`、`scripts/autostart/launchd.mjs`。
