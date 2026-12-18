# Anchor Widgets

Desktop widgets for GNOME Shell (46+) that **don't drift when you switch monitors**.

Each panel is anchored to a corner (or edge/center) of a chosen monitor, with
offsets in **percent of that monitor's work area** (excluding the top bar and dock).
On every monitor change (plug/unplug, new primary, rearrangement) and every size
change of a panel, positions are recalculated. Works on Wayland.

## Install

```bash
git clone https://github.com/Unix-ter-id/anchor-widget.git ~/anchor-widget
# (private repo: use `gh repo clone Unix-ter-id/anchor-widget ~/anchor-widget` after `gh auth login`)
~/anchor-widget/install.sh
```
Then log out and back in (first install only).

Update: `cd ~/anchor-widget && git pull && ./install.sh`
Update and switch to the new default layout: `./install.sh --reset-config` (old config is backed up)
Remove: `~/anchor-widget/uninstall.sh`

## Config

`~/.config/anchor-widgets/config.json` - saved changes apply instantly.
If the JSON is broken, a notification appears and the previous widgets stay.

| Key | Where | Values |
|---|---|---|
| `monitor` | top level or panel | `"largest"` (default), `"primary"`, or a number `0, 1, ...` |
| `anchor` | panel | `top-left`, `top`, `top-right`, `left`, `center`, `right`, `bottom-left`, `bottom`, `bottom-right` |
| `x`, `y` | panel | offset from the anchor in % of the work area |
| `theme` | top level or panel style | `"glass"` (blurred wallpaper + tinted card) or plain |
| `style` | top level or panel | `radius`, `padding`, `color`, `size`, `font`, `weight`, `border`, `tint` (`dark`/`light`), `blurRadius`, `blurBrightness`, `background` (plain theme) |
| `width` | panel | fixed width in px |
| `items` | panel | list of widgets, stacked vertically |

Item types:

| `type` | Shows | Extra keys |
|---|---|---|
| `clock` | date/time | `format` (strftime, e.g. `%H:%M`, `%A, %d %B`) |
| `cpu` | CPU load | |
| `ram` | used / total RAM | |
| `net` | download / upload speed | |
| `command` | output of a shell command | `cmd`, `interval` (s) |
| `text` | static text | `text` |
| `calendar` | month grid (Mon first), today highlighted | `accent` (color) |
| `disk` | every physical disk (via lsblk, through LUKS/LVM) with a usage bar; unmounted disks are listed too | `names` (`system`, `unmounted`), `hide` (list of names) |
| `weather` | icon, temperature, condition (wttr.in) | `location`, `lang` |
| `row` | items side by side | `items` |
| `separator` | thin line | `color` |
| `column` | items stacked vertically | `items`, `spacing` |
| `disk` rings | every physical disk as a ring: percent inside, "used / total GB" under the name; health/temperature turn it red; tap opens the disk in Files. The vault has a switch under its ring, and tapping a locked vault runs its unlock command | `vault`, `names`, `ring`, `showSize` (`{"disk name": GB}`: show that total instead of the real one) |
| `controls` | a card of switch tiles (`columns` slots, free slots stay empty). Each tile: `name`, `icon`/`iconOn`/`iconOff`, `status` (a command printing `on ...`/`off ...`), `command` (run on tap), `on`/`off` texts. A tap flips the tile at once, then the real state is read back. A tile with `"builtin": "monitor"` switches the external monitor off and back on (the last layout is remembered); `none` is its text when nothing is plugged in. Scripts can touch `$XDG_RUNTIME_DIR/anchor-widgets/poke` to make every tile and the disk card refresh immediately (for hotkeys) | `items`, `columns`, `interval` |
| `battery` | Apple-style rings for the laptop battery and Bluetooth devices (UPower); green + bolt while charging, red at 20% and below | `ring`, `thickness`, `max` |

Any item can get `"card": true` (+ optional `width`, `style`) to become its own
glass card. A panel with `"frame": false` draws no card of its own; use
`"direction": "row"` and `"gap"` to lay its items out side by side.
The disk widget also shows each drive's health (NVMe wear / SATA SMART, via
UDisks2) and temperature.

Default layout (top-right): a tall glass column with battery rings, next to
three glass cards - clock/weather/date, month calendar, disks with health. Live CPU/network stats are left to the top bar (Vitals);
`cpu`, `ram`, `net` widgets are still available if you want them.

Every item also accepts `label`, `size`, `color`, `font`, `weight`, `interval`.

Default `"monitor": "largest"`: with a laptop + big external screen the widgets
sit on the external screen when it is connected and move to the laptop screen when
it is not, while the laptop can stay the primary display. Use `"primary"` to
follow the primary display instead.

Tested (GNOME Shell 46, headless, virtual 1920x1200 laptop + 3440x1440 ultrawide):
laptop only, external right/left/above, lid closed (external only), primary swap,
`primary` and `largest` modes, live config edits, broken JSON, 20 enable/disable cycles.

## On the desktop

- Drag a panel with the mouse to move it. Its place is remembered for each
  screen layout (e.g. "laptop only" and "laptop + external"), in
  `~/.config/anchor-widgets/positions.json`. Delete that file to go back to the
  anchors from the config. `"draggable": false` (top level or per panel) locks it.
- With Desktop Icons NG the panels live in the desktop-icons layer, so clicks
  and drags reach them, and icons keep clear of them (DING usable-area margins;
  windows are not affected). `"reserveIconSpace": false` turns that off,
  `"desktopLayer": false` keeps panels in the background layer.
- Give panels an `"id"` if you reorder them, so saved positions follow them.

## Desktop Icons NG integration (ding-patch)

`install.sh` runs `ding-patch/apply.py`, which puts a patched copy of the
system Desktop Icons NG into `~/.local/share/gnome-shell/extensions/` (GNOME
loads it instead of the system one):

- grid cells under a widget count as occupied: icons go around the widget,
  you can still put icons right next to and below it, like a big icon;
- icons are re-laid out when a widget moves (`~/.config/anchor-widgets/reserved.json`);
- with `~/.config/anchor-widgets/ding-full-grid` present, the dock's strip is
  given back to the icon grid.

If the installed DING differs from what the patch expects, nothing is changed
and the widgets fall back to reserving a strip. After a DING update the patch
is re-applied on the next `install.sh`. Undo: `python3 ding-patch/apply.py --remove`.

## Tap actions

Tap a widget to open its app: clock → Clocks, weather → Weather, date and
calendar → Calendar, battery → power settings, disk → Files. Override with
`"action"` on an item: a name (`clocks`, `weather`, `calendar`, `power`,
`files`, `monitor`), a list of `.desktop` ids / commands, or `false`.

## Top bar monitor

A Kali-style indicator in the top bar: CPU load with a mini graph, used RAM,
download and upload speed (each with its own graph) and CPU temperature
(k10temp / coretemp / thermal zones). Configure with the `topbar` key:

```json
"topbar": { "enabled": true, "items": ["cpu", "ram", "down", "up", "temp"], "graphs": true, "interval": 2 }
```
Set `"enabled": false` to hide it. It replaces Vitals, so disable Vitals to
avoid showing the same numbers twice.

## Debug

```bash
journalctl --user -f -o cat /usr/bin/gnome-shell | grep anchor-widgets
```

## Compact layout

`python3 tools/compact-layout.py` turns on one big glass frame around the panel (`"frame": true`, `"frameStyle"`), moves the disk rings under the batteries (`"direction": "column"` on the disk item, `"fill": false` on the side column, `"expand"` on the battery card) and makes the switch tiles icon-only (`"compact": true`: the round icon is the button and glows when on). Running it again changes nothing.
