#!/usr/bin/env bash
# Builds Freeway from source, adds it to the app grid and puts `freeway` on
# PATH (~/.local/bin). Needs Rust, Node.js and Tauri's Linux build libraries
# (see the README).
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)"
APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
BIN="$DIR/target/release"

cd "$DIR"
[ -d node_modules/@tauri-apps/cli ] || npm install
npx tauri build --no-bundle

mkdir -p "$APPS" "$HOME/.local/bin"
cat > "$APPS/freeway.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Freeway
Comment=One-click free AI models for OpenCode (FreeLLMAPI + OmniRoute)
Exec="$BIN/freeway-app"
Icon=$DIR/assets/icon.svg
Terminal=false
Categories=Development;
Keywords=AI;LLM;OpenCode;OmniRoute;FreeLLMAPI;
StartupWMClass=freeway-app
DESKTOP

ln -sf "$BIN/freeway" "$HOME/.local/bin/freeway"
command -v update-desktop-database >/dev/null && update-desktop-database "$APPS" >/dev/null 2>&1 || true
echo "Installed: Freeway is in your app grid, and 'freeway' is in ~/.local/bin."
