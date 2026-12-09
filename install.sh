#!/bin/sh
#
# sshmcp installer (Linux, macOS, WSL)
#
#   curl -fsSL https://raw.githubusercontent.com/unkistudio/sshmcp/main/install.sh | sh
#
# Environment overrides:
#   SSHMCP_REPO   owner/repo            (default: unkistudio/sshmcp)
#   SSHMCP_REF    branch, tag or commit (default: main)
#   SSHMCP_HOME   install directory     (default: ~/.local/share/sshmcp)
#   SSHMCP_BIN    launcher directory    (default: ~/.local/bin)
#
# The installer never edits your shell profile or your agent config. It prints
# the snippet to paste instead.

set -eu

REPO="${SSHMCP_REPO:-unkistudio/sshmcp}"
REF="${SSHMCP_REF:-main}"
DATA_DIR="${SSHMCP_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/sshmcp}"
BIN_DIR="${SSHMCP_BIN:-$HOME/.local/bin}"
CONFIG_DIR="$HOME/.config/sshmcp"
NODE_MAJOR_MIN=20

say()  { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die()  { printf 'error: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

# --- prerequisites ---------------------------------------------------------

have node || die "Node.js $NODE_MAJOR_MIN+ is required. Install it from https://nodejs.org"
have npm  || die "npm was not found. It ships with Node.js; reinstall Node.js."
have tar  || die "tar is required."

node_major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || printf '0')
if [ "$node_major" -lt "$NODE_MAJOR_MIN" ] 2>/dev/null; then
  die "Node.js $NODE_MAJOR_MIN+ required, found $(node -v 2>/dev/null || echo unknown)."
fi

# --- source: local checkout or download ------------------------------------

script_dir=""
if [ -n "${0:-}" ] && [ -f "${0:-}" ]; then
  script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
fi

if [ -n "$script_dir" ] && [ -f "$script_dir/src/mcp.js" ]; then
  SRC="$script_dir"
  say "Installing from local checkout: $SRC"
else
  have curl || die "curl is required to download the source."
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT HUP INT TERM
  say "Downloading $REPO@$REF ..."
  curl -fsSL "https://codeload.github.com/$REPO/tar.gz/$REF" -o "$tmp/src.tar.gz" \
    || die "download failed. Is $REPO public and does '$REF' exist?"
  mkdir -p "$tmp/src"
  tar -xzf "$tmp/src.tar.gz" -C "$tmp/src" --strip-components=1 \
    || die "could not unpack the archive."
  SRC="$tmp/src"
fi

[ -f "$SRC/package.json" ] || die "package.json not found in $SRC."

# --- install ---------------------------------------------------------------

say "Installing into $DATA_DIR ..."
mkdir -p "$DATA_DIR"
( cd "$SRC" && tar --exclude=node_modules --exclude=.git -cf - . ) \
  | ( cd "$DATA_DIR" && tar -xf - ) \
  || die "could not copy files into $DATA_DIR."

say "Installing dependencies (npm) ..."
( cd "$DATA_DIR" && npm install --omit=dev --no-audit --no-fund --loglevel=error ) \
  || die "npm install failed."

# Launcher: no sudo, and it keeps working when the install dir is off PATH.
mkdir -p "$BIN_DIR"
cat > "$BIN_DIR/sshmcp" <<EOF
#!/bin/sh
exec node "$DATA_DIR/src/mcp.js" "\$@"
EOF
chmod +x "$BIN_DIR/sshmcp"

# --- config templates ------------------------------------------------------

mkdir -p "$CONFIG_DIR"

if [ -f "$CONFIG_DIR/hosts.yaml" ]; then
  say "Kept existing $CONFIG_DIR/hosts.yaml"
elif [ -f "$DATA_DIR/hosts.example.yaml" ]; then
  cp "$DATA_DIR/hosts.example.yaml" "$CONFIG_DIR/hosts.yaml"
  say "Created $CONFIG_DIR/hosts.yaml"
fi

if [ -f "$CONFIG_DIR/secrets.env" ]; then
  say "Kept existing $CONFIG_DIR/secrets.env"
elif [ -f "$DATA_DIR/secrets.example.env" ]; then
  cp "$DATA_DIR/secrets.example.env" "$CONFIG_DIR/secrets.env"
  chmod 600 "$CONFIG_DIR/secrets.env" 2>/dev/null || true
  say "Created $CONFIG_DIR/secrets.env"
fi

# --- done ------------------------------------------------------------------

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) warn "$BIN_DIR is not on your PATH. Add this to your shell profile:"
     warn "    export PATH=\"$BIN_DIR:\$PATH\"" ;;
esac

cat <<EOF

sshmcp is installed.

  launcher: $BIN_DIR/sshmcp
  source  : $DATA_DIR
  config  : $CONFIG_DIR/hosts.yaml
  secrets : $CONFIG_DIR/secrets.env

Next steps
  1. Add your hosts to $CONFIG_DIR/hosts.yaml and their credentials to
     $CONFIG_DIR/secrets.env.
  2. Point your agent at the server:

       OpenCode (opencode.jsonc) / Claude Code (.mcp.json)
         "command": ["node", "$DATA_DIR/src/mcp.js"]

     or run the launcher:  $BIN_DIR/sshmcp

  3. To update later, run this installer again.
EOF
