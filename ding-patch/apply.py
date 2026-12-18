#!/usr/bin/env python3
"""Make a user-local copy of Desktop Icons NG (DING) that knows about
Anchor Widgets: grid cells under a widget count as occupied, icons are
re-laid out when widgets move, and (optionally) the dock's strip at the
screen edge is not taken away from the icon grid.

The copy goes to ~/.local/share/gnome-shell/extensions/ding@rastersoft.com,
which GNOME loads instead of the system one. If any patch anchor is not
found in this DING version, nothing is installed and the system DING stays.
Run again after DING updates (install.sh does it)."""
import json, os, shutil, sys, tempfile

UUID = 'ding@rastersoft.com'
SRC = f'/usr/share/gnome-shell/extensions/{UUID}'
DST = os.path.expanduser(f'~/.local/share/gnome-shell/extensions/{UUID}')
MARK = '.anchor-widgets-patch'
PATCH_VERSION = 2

GRID_METHOD = r'''
    // anchor-widgets: grid cells covered by desktop widgets count as occupied.
    _applyAnchorWidgetsReserved() {
        this._reservedCells = new Set();
        let rects = [];
        try {
            const GLib = imports.gi.GLib;
            const path = GLib.build_filenamev([GLib.get_user_config_dir(), 'anchor-widgets', 'reserved.json']);
            const [ok, data] = GLib.file_get_contents(path);
            if (ok)
                rects = JSON.parse(new TextDecoder().decode(data));
        } catch (e) {
            rects = [];
        }
        if (!Array.isArray(rects))
            return;
        this._anchorWidgetsRects = rects;
        const ox = this._x + this._marginLeft;
        const oy = this._y + this._marginTop;
        const cw = this._elementWidth;
        const ch = this._elementHeight;
        for (let row = 0; row < this._maxRows; row++) {
            for (let col = 0; col < this._maxColumns; col++) {
                const cx = ox + col * cw;
                const cy = oy + row * ch;
                for (const r of rects) {
                    const w = Math.min(cx + cw, r.x + r.width) - Math.max(cx, r.x);
                    const h = Math.min(cy + ch, r.y + r.height) - Math.max(cy, r.y);
                    // a cell is taken when the widget covers a real part of it
                    if (w > cw * 0.2 && h > ch * 0.2) {
                        this._reservedCells.add(row * this._maxColumns + col);
                        break;
                    }
                }
            }
        }
    }

    resizeGrid() {'''

MANAGER_HOOK = r'''        // anchor-widgets: re-layout the icons when desktop widgets move
        try {
            const awFile = Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_config_dir(), 'anchor-widgets', 'reserved.json']));
            this._anchorWidgetsMonitor = awFile.monitor_file(Gio.FileMonitorFlags.NONE, null);
            this._anchorWidgetsMonitor.connect('changed', () => {
                if (this._anchorWidgetsTimer)
                    GLib.source_remove(this._anchorWidgetsTimer);
                this._anchorWidgetsTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                    this._anchorWidgetsTimer = 0;
                    this._fileList.forEach(x => x.removeFromGrid(false));
                    for (const desktop of this._desktops)
                        desktop.resizeGrid();
                    this._placeAllFilesOnGrids(true);
                    return GLib.SOURCE_REMOVE;
                });
            });
        } catch (e) {
            print(`anchor-widgets: ${e}`);
        }
        this._settingsId = Prefs.desktopSettings.connect('changed','''

VISIBLE_HOOK = r'''        for (let extensionUUID in this._marginsList) {
            // anchor-widgets: optionally give the dock's strip back to the icons
            if (['dash-to-dock@micxgx.gmail.com', 'ubuntu-dock@ubuntu.com'].includes(extensionUUID) &&
                GLib.file_test(GLib.build_filenamev([GLib.get_user_config_dir(), 'anchor-widgets', 'ding-full-grid']), GLib.FileTest.EXISTS))
                continue;'''

PATCHES = [
    ('app/desktopGrid.js', [
        ("        return this._gridStatus[y * this._maxColumns + x] === false;",
         "        const i = y * this._maxColumns + x;\n        return this._gridStatus[i] === false && !this._reservedCells?.has(i);"),
        ("            if (!this._gridStatus[element]) {\n                isFree = true;",
         "            if (!this._gridStatus[element] && !this._reservedCells?.has(Number(element))) {\n                isFree = true;"),
        ("                this._setGridUse(x, y, false);\n            }\n        }\n    }",
         "                this._setGridUse(x, y, false);\n            }\n        }\n        this._applyAnchorWidgetsReserved();\n    }"),
        ("\n    resizeGrid() {", GRID_METHOD),
        ('            if (!this.gridGlobalRectangle.intersect(this._desktopManager.selectionRectangle)[0]) {\n                return;\n            }\n', '            if (!this.gridGlobalRectangle.intersect(this._desktopManager.selectionRectangle)[0]) {\n                return;\n            }\n            // anchor-widgets: the selection band never covers the desktop widgets\n            const awRects = this._anchorWidgetsRects ?? [];\n            if (awRects.length) {\n                cr.rectangle(-100000, -100000, 200000, 200000);\n                for (const r of awRects) {\n                    const [ax, ay] = this.coordinatesGlobalToLocal(r.x, r.y);\n                    const [bx, by] = this.coordinatesGlobalToLocal(r.x + r.width, r.y + r.height);\n                    cr.rectangle(ax, ay, bx - ax, by - ay);\n                }\n                cr.setFillRule(1); // EVEN_ODD: everything except the widgets\n                cr.clip();\n                cr.setFillRule(0);\n            }\n', 'optional'),
    ]),
    ('app/desktopManager.js', [
        ("        this._settingsId = Prefs.desktopSettings.connect('changed',", MANAGER_HOOK),
    ]),
    ('visibleArea.js', [
        ("        for (let extensionUUID in this._marginsList) {", VISIBLE_HOOK),
    ]),
]


def source_version():
    """Fingerprint of the system DING files, so a DING update is noticed."""
    import hashlib
    h = hashlib.sha256()
    for root, dirs, files in os.walk(SRC):
        dirs.sort()
        for name in sorted(files):
            if name.endswith(('.js', '.json')):
                p = os.path.join(root, name)
                h.update(p[len(SRC):].encode())
                with open(p, 'rb') as f:
                    h.update(f.read())
    return h.hexdigest()[:16]


def main():
    if not os.path.isdir(SRC):
        print('DING patch: Desktop Icons NG is not installed, skipped.')
        return 0
    ver = source_version()
    want = {'patch': PATCH_VERSION, 'source': ver}
    try:
        with open(os.path.join(DST, MARK)) as f:
            if json.load(f) == want:
                print('DING patch: already up to date.')
                return 0
    except Exception:
        pass

    tmp = tempfile.mkdtemp(prefix='ding-aw-')
    work = os.path.join(tmp, UUID)
    shutil.copytree(SRC, work, symlinks=True)
    for rel, edits in PATCHES:
        path = os.path.join(work, rel)
        with open(path) as f:
            text = f.read()
        for old, new, *flags in edits:
            if text.count(old) != 1 and 'optional' in flags:
                continue  # a nice-to-have that this DING version does not fit
            if text.count(old) != 1:
                shutil.rmtree(tmp)
                # an old patched copy made for the previous DING would shadow the updated
                # system one and may break the desktop icons: drop it, use the system DING
                remove()
                print(f'DING patch: this DING version ({ver}) differs in {rel}; '
                      'the system Desktop Icons is used as it is.')
                return 2
            text = text.replace(old, new)
        with open(path, 'w') as f:
            f.write(text)
    if 'GLib' not in open(os.path.join(work, 'visibleArea.js')).read().split('export class')[0]:
        shutil.rmtree(tmp)
        remove()
        print('DING patch: unexpected visibleArea.js imports; the system Desktop Icons is used as it is.')
        return 2
    with open(os.path.join(work, MARK), 'w') as f:
        json.dump(want, f)
    if os.path.exists(DST):
        shutil.rmtree(DST)
    os.makedirs(os.path.dirname(DST), exist_ok=True)
    shutil.move(work, DST)
    shutil.rmtree(tmp, ignore_errors=True)
    print(f'DING patch: installed (DING {ver}). Log out and back in.')
    return 0


def remove():
    if os.path.exists(os.path.join(DST, MARK)):
        shutil.rmtree(DST)
        print('DING patch: removed, the system Desktop Icons is used again.')


if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == '--remove':
        remove()
        sys.exit(0)
    sys.exit(main())
