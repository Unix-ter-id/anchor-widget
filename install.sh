#!/bin/bash
# Installs (or updates) Anchor Widgets for the current user.
set -e
UUID="anchor-widgets@local"
SRC="$(cd "$(dirname "$0")" && pwd)/$UUID"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"
CONF="$HOME/.config/anchor-widgets/config.json"

# remove older builds of this extension that had another id
for OLDDIR in "$HOME"/.local/share/gnome-shell/extensions/anchor-widgets@*; do
  [ -d "$OLDDIR" ] || continue
  OLD=$(basename "$OLDDIR")
  [ "$OLD" = "$UUID" ] && continue
  gnome-extensions disable "$OLD" 2>/dev/null || true
  rm -rf "$OLDDIR"
  gsettings set org.gnome.shell enabled-extensions "$(gsettings get org.gnome.shell enabled-extensions | sed "s/, '$OLD'//; s/'$OLD', //; s/'$OLD'//")"
done

mkdir -p "$DEST" "$(dirname "$CONF")"
cp "$SRC"/metadata.json "$SRC"/extension.js "$SRC"/stylesheet.css "$SRC"/config.default.json "$DEST"/
mkdir -p "$DEST/schemas" && cp "$SRC"/schemas/*.xml "$DEST/schemas/" && glib-compile-schemas "$DEST/schemas"
if [ "$1" = "--reset-config" ] && [ -f "$CONF" ]; then
  mv "$CONF" "$CONF.bak.$(date +%Y%m%d-%H%M%S)"
  echo "Old config saved next to it as config.json.bak.*"
fi
[ -f "$CONF" ] || cp "$SRC/config.default.json" "$CONF"

gsettings set org.gnome.shell disable-user-extensions false
CUR=$(gsettings get org.gnome.shell enabled-extensions)
if ! echo "$CUR" | grep -q "$UUID"; then
  if [ "$CUR" = "@as []" ] || [ "$CUR" = "[]" ]; then NEW="['$UUID']"; else NEW="${CUR%]}, '$UUID']"; fi
  gsettings set org.gnome.shell enabled-extensions "$NEW"
fi
gnome-extensions enable "$UUID" 2>/dev/null || true

# Desktop Icons NG that keeps the grid cells under widgets free (safe: skipped if this DING version differs)
python3 "$(cd "$(dirname "$0")" && pwd)/ding-patch/apply.py" || true

echo "Anchor Widgets installed."
echo "First install: log out and log back in (Wayland loads new extensions only at login)."
echo "Settings: $CONF (changes apply instantly)."
