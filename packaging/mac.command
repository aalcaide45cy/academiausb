#!/bin/bash
# Lanzador de AulaPortátil para Mac (doble clic)
DIR="$(cd "$(dirname "$0")" && pwd)"
BIN="$DIR/app/AulaPortatil-mac-amd64"
[ "$(uname -m)" = "arm64" ] && BIN="$DIR/app/AulaPortatil-mac-arm64"
xattr -dr com.apple.quarantine "$DIR/app" 2>/dev/null
chmod +x "$BIN" 2>/dev/null
exec "$BIN" -base "$DIR" "$@"
