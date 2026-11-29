#!/bin/sh
# Lanzador de AulaPortátil para Linux
DIR="$(cd "$(dirname "$0")" && pwd)"
BIN="$DIR/app/AulaPortatil-linux-amd64"
[ "$(uname -m)" = "aarch64" ] && BIN="$DIR/app/AulaPortatil-linux-arm64"
chmod +x "$BIN" 2>/dev/null
exec "$BIN" -base "$DIR" "$@"
