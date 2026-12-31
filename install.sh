#!/bin/bash
# Google AI Maximize on macOS. In a checkout: ./install.sh [--fix service|environment|claude|codex|cursor]
# From the web, after reading this file:
#   curl -fsSL https://raw.githubusercontent.com/Jiuhau/google-ai-maximize/main/install.sh | bash
# Windows uses install.cmd and install.ps1.
set -euo pipefail

# Everything is inside one function, so that the whole file has been read before any of it
# runs: piped from the web, the script itself is what stands on standard input.
main() {
  local repo='https://github.com/Jiuhau/google-ai-maximize'
  stop() { echo "$1" >&2; exit 1; }
  [ "$(uname -s)" = Darwin ] || stop '这个脚本只用于 macOS，Windows 请运行 .\install.cmd。'
  [ "$(id -u)" != 0 ] || stop '请用普通用户运行安装，不要加 sudo。'

  # Where the owner answers: the terminal, also when the script came down a pipe.
  local answers=/dev/stdin
  if [ ! -t 0 ]; then
    if [ -t 1 ] && (exec </dev/tty) 2>/dev/null; then answers=/dev/tty; else answers=/dev/null; fi
  fi

  # Node.js 24.14 or later: the one on PATH, or one Homebrew keeps beside it. A name that
  # survives upgrades is what gets written into the autostart and the gmax launcher.
  new_enough() {
    "$1" -e 'const [m,n]=process.versions.node.split(".").map(Number);process.exit(m>24||m===24&&n>=14?0:1)' >/dev/null 2>&1
  }
  find_node() {
    local candidate
    for candidate in "${GAM_NODE:-}" "$(command -v node || true)" \
        /opt/homebrew/opt/node/bin/node /opt/homebrew/opt/node@24/bin/node \
        /usr/local/opt/node/bin/node /usr/local/opt/node@24/bin/node; do
      if [ -n "$candidate" ] && [ -x "$candidate" ] && new_enough "$candidate"; then
        # fnm gives every terminal a link of its own that is gone when the terminal closes.
        case $candidate in
          */fnm_multishells/*) "$candidate" -p process.execPath ;;
          *) echo "$candidate" ;;
        esac
        return 0
      fi
    done
    return 1
  }

  local node answer
  node=$(find_node) || {
    echo '缺少或版本不符合要求的软件'
    echo 'brew install node'
    command -v brew >/dev/null 2>&1 || stop '未找到 Homebrew。请先安装 Homebrew 或手动安装 Node.js 24.14 以上，再重新运行。'
    [ "$answers" != /dev/null ] && [ -t 1 ] || stop '未明确同意，未安装软件。请在交互终端重新运行。'
    read -r -p '是否安装以上缺项并继续？输入 YES 同意，回车取消：' answer <"$answers" || answer=
    [ "$answer" = YES ] || stop '未明确同意，未安装软件。请在交互终端重新运行。'
    brew install node </dev/null || stop 'Node.js 安装失败或已取消，请检查下载和安装权限后重试。'
    node=$(find_node) || stop '安装后仍缺少 Node.js 24.14 以上，请检查版本和 PATH，新开终端重试。'
  }
  export GAM_NODE="$node"

  # Run from a checkout: install or repair it in place.
  local here
  here=$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd -P || true)
  if [ -n "$here" ] && [ -f "$here/scripts/setup-mac.mjs" ] && [ -f "$here/src/main.js" ]; then
    cd "$here"
    exec "$node" --disable-warning=ExperimentalWarning "$here/scripts/setup-mac.mjs" setup "$@" <"$answers"
  fi

  # Piped from the web: download main beside the old installation, then let the installer of
  # the new copy replace the old one, or stop without touching it.
  [ $# -eq 0 ] || stop '修复请在安装目录里运行 ./install.sh。'
  command -v git >/dev/null 2>&1 || stop '下载需要 Git。请先运行 xcode-select --install，再重新运行。'
  local dir=${GAM_INSTALL_DIR:-"$HOME/Library/Application Support/Programs/GoogleAI-Maximize"}
  case $dir in
    /*) ;;
    *) stop '请选择独立安装目录。' ;;
  esac
  dir=${dir%/}
  case $dir in
    ''|*/.worktrees|*/.worktrees/*) stop '请选择独立安装目录。' ;;
  esac
  local before= url
  if [ -e "$dir" ]; then
    [ -d "$dir" ] && [ ! -L "$dir" ] || stop '请选择独立的普通安装目录。'
    if [ -e "$dir/.git" ]; then
      [ -d "$dir/.git" ] || stop '请勿从临时工作树更新。'
      url=$(git -C "$dir" config --get remote.origin.url) || stop '请检查原安装仓库。'
      [ "$url" = "$repo" ] || [ "$url" = "$repo.git" ] || stop '请检查原安装仓库。'
      [ "$(git -C "$dir" branch --show-current)" = main ] || stop '请检查原安装分支。'
      [ -z "$(git -C "$dir" status --porcelain)" ] || stop '请先保存本地改动。'
      before=$(git -C "$dir" rev-parse HEAD) || stop '无法核对原版本。'
    elif [ -n "$(ls -A "$dir")" ]; then
      stop '安装目录已有其他文件，请用 GAM_INSTALL_DIR 指定空目录。'
    fi
  fi
  local stage file
  stage="$dir.download-$(uuidgen | tr 'A-Z' 'a-z')"
  echo '正在独立目录下载 main……'
  git clone --branch main --single-branch "$repo.git" "$stage" </dev/null || stop '下载失败，请检查网络和安装目录。'
  if [ -n "$before" ]; then
    git -C "$stage" merge-base --is-ancestor "$before" HEAD || stop '无法快进更新，原安装未改动。'
  fi
  for file in install.sh scripts/setup-mac.mjs src/setup-update.js src/main.js package-lock.json direct/uv.lock; do
    [ -f "$stage/$file" ] || stop '下载不完整，原安装未改动。'
  done
  # Keep the working directory outside both trees.
  mkdir -p "$(dirname "$dir")"
  cd "$(dirname "$dir")"
  "$node" --disable-warning=ExperimentalWarning "$stage/scripts/setup-mac.mjs" setup --destination "$dir" <"$answers" \
    || stop '安装未完成，请按上面的提示处理。'
}

main "$@"
