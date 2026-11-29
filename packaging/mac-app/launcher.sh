#!/bin/bash
# Lanzador dentro de AulaPortatil.app (sin ventana de Terminal)
APP="$(cd "$(dirname "$0")/../.." && pwd)"
BASE="$(dirname "$APP")"
BIN="$BASE/app/AulaPortatil-mac-amd64"
[ "$(uname -m)" = "arm64" ] && BIN="$BASE/app/AulaPortatil-mac-arm64"
xattr -dr com.apple.quarantine "$BASE/app" 2>/dev/null
chmod +x "$BIN" 2>/dev/null
exec "$BIN" -base "$BASE" >/dev/null 2>&1
