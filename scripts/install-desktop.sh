#!/usr/bin/env bash
# Adds Freeway to the app grid and puts `freeway` on PATH (~/.local/bin).
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
mkdir -p "$APPS" "$HOME/.local/bin"

if [ ! -x "$DIR/node_modules/electron/dist/electron" ]; then
  echo "Electron is missing: run 'npm install' in $DIR first." >&2
  exit 1
fi

cat > "$APPS/freeway.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Freeway
Comment=One-click free AI models for OpenCode (FreeLLMAPI + OmniRoute)
Exec="$DIR/node_modules/electron/dist/electron" "$DIR"
Icon=$DIR/assets/icon.svg
Terminal=false
Categories=Development;
Keywords=AI;LLM;OpenCode;OmniRoute;FreeLLMAPI;
StartupWMClass=freeway
DESKTOP

ln -sf "$DIR/bin/freeway" "$HOME/.local/bin/freeway"
command -v update-desktop-database >/dev/null && update-desktop-database "$APPS" >/dev/null 2>&1 || true
echo "Installed: Freeway is in your app grid, and 'freeway' is in ~/.local/bin."
