#!/bin/bash
# Compila AulaPortátil para todos los sistemas y monta la carpeta lista para copiar al pendrive.
set -e
cd "$(dirname "$0")"
OUT=dist/AulaPortatil-USB
rm -rf dist && mkdir -p "$OUT/app" "$OUT/Cursos"
LD="-s -w"
export CGO_ENABLED=0
GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "$LD -H windowsgui" -o "$OUT/AulaPortatil.exe" .
GOOS=darwin  GOARCH=arm64 go build -trimpath -ldflags "$LD" -o "$OUT/app/AulaPortatil-mac-arm64" .
GOOS=darwin  GOARCH=amd64 go build -trimpath -ldflags "$LD" -o "$OUT/app/AulaPortatil-mac-amd64" .
GOOS=linux   GOARCH=amd64 go build -trimpath -ldflags "$LD" -o "$OUT/app/AulaPortatil-linux-amd64" .
GOOS=linux   GOARCH=arm64 go build -trimpath -ldflags "$LD" -o "$OUT/app/AulaPortatil-linux-arm64" .
cp packaging/mac.command "$OUT/AulaPortatil (Mac).command"
cp packaging/mac-servidor.command "$OUT/AulaPortatil Modo servidor (Mac).command"
cp packaging/linux.sh "$OUT/AulaPortatil (Linux).sh"
cp packaging/windows-servidor.bat "$OUT/AulaPortatil Modo servidor (Windows).bat"
cp packaging/LEEME.txt "$OUT/LEEME.txt"
# App de Mac (doble clic, sin Terminal)
MA="$OUT/AulaPortatil.app/Contents"
mkdir -p "$MA/MacOS" "$MA/Resources"
cp packaging/mac-app/Info.plist "$MA/Info.plist"
cp packaging/mac-app/launcher.sh "$MA/MacOS/AulaPortatil"
cp packaging/icon.icns "$MA/Resources/icon.icns"
chmod +x "$MA/MacOS/AulaPortatil"
chmod +x "$OUT"/*.command "$OUT"/*.sh "$OUT"/app/*
(cd dist && zip -qr AulaPortatil-USB.zip AulaPortatil-USB)
echo "Listo: dist/AulaPortatil-USB.zip"
