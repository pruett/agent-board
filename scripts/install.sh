#!/bin/sh
# Install the agent-board CLI for a bot: download the binary for this machine from the GitHub
# release, check its SHA-256 against the release's SHA256SUMS, and put it on the PATH.
#
#   curl -fsSL https://github.com/pruett/agent-board/releases/latest/download/install.sh | sh
#
# AGENT_BOARD_VERSION   a release tag (v0.1.0); default the latest release
# AGENT_BOARD_BIN_DIR   where to put it; default ~/.local/bin
# AGENT_BOARD_RELEASE   the release's download URL (…/releases/download/<tag>); overrides the two
#                       above for where to download from (a mirror, or file:// in a test)
set -eu

repo="https://github.com/pruett/agent-board"
bin_dir="${AGENT_BOARD_BIN_DIR:-$HOME/.local/bin}"

fail() { printf 'install.sh: %s\n' "$1" >&2; exit 1; }

case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) fail "no agent-board build for $(uname -s); there are macOS and Linux builds" ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) arch=arm64 ;;
  x86_64 | amd64) arch=x64 ;;
  *) fail "no agent-board build for $(uname -m); there are arm64 and x64 builds" ;;
esac
# A Mac running this under Rosetta reports x86_64; the native build is arm64.
if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
  arch=arm64
fi
asset="agent-board-$os-$arch.gz"

if [ -n "${AGENT_BOARD_RELEASE:-}" ]; then
  base="$AGENT_BOARD_RELEASE"
elif [ -n "${AGENT_BOARD_VERSION:-}" ]; then
  base="$repo/releases/download/$AGENT_BOARD_VERSION"
else
  base="$repo/releases/latest/download"
fi

command -v curl >/dev/null 2>&1 || fail "needs curl"
command -v gunzip >/dev/null 2>&1 || fail "needs gunzip"
if command -v sha256sum >/dev/null 2>&1; then
  sum() { sha256sum "$1" | cut -d' ' -f1; }
elif command -v shasum >/dev/null 2>&1; then
  sum() { shasum -a 256 "$1" | cut -d' ' -f1; }
else
  fail "needs sha256sum or shasum to check the download"
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT INT TERM

printf 'downloading %s from %s\n' "$asset" "$base" >&2
curl -fsSL "$base/$asset" -o "$tmp/$asset" || fail "could not download $base/$asset"
curl -fsSL "$base/SHA256SUMS" -o "$tmp/SHA256SUMS" || fail "could not download $base/SHA256SUMS"

want="$(awk -v f="$asset" '$2 == f { print $1 }' "$tmp/SHA256SUMS")"
[ -n "$want" ] || fail "SHA256SUMS has no line for $asset"
got="$(sum "$tmp/$asset")"
[ "$got" = "$want" ] || fail "checksum mismatch for $asset: expected $want, got $got; not installed"

gunzip "$tmp/$asset"
chmod 755 "$tmp/agent-board-$os-$arch"
mkdir -p "$bin_dir"
mv "$tmp/agent-board-$os-$arch" "$bin_dir/agent-board"

printf 'installed %s (%s) to %s/agent-board\n' "$("$bin_dir/agent-board" --version)" "$os-$arch" "$bin_dir" >&2
case ":$PATH:" in
  *":$bin_dir:"*) ;;
  *) printf 'add it to your PATH: export PATH="%s:$PATH"\n' "$bin_dir" >&2 ;;
esac
