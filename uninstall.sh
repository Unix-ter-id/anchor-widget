#!/bin/bash
UUID="anchor-widgets@local"
gnome-extensions disable "$UUID" 2>/dev/null || true
rm -rf "$HOME/.local/share/gnome-shell/extensions/$UUID"
python3 "$(cd "$(dirname "$0")" && pwd)/ding-patch/apply.py" --remove || true
echo "Removed. Your config stays in ~/.config/anchor-widgets/"
