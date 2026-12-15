// Anchor Widgets: desktop widgets anchored to a monitor corner.
// Positions are relative (percent of the monitor work area), so widgets
// stay in place when monitors are plugged in, unplugged or rearranged.
// "glass" panels get a frosted look: a blurred copy of the wallpaper behind
// the panel, clipped to rounded corners, under a translucent tinted card.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Shell from 'gi://Shell';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const CONFIG_DIR = GLib.build_filenamev([GLib.get_user_config_dir(), 'anchor-widgets']);
const CONFIG_PATH = GLib.build_filenamev([CONFIG_DIR, 'config.json']);
const POS_PATH = GLib.build_filenamev([CONFIG_DIR, 'positions.json']);
const RESERVED_PATH = GLib.build_filenamev([CONFIG_DIR, 'reserved.json']);
const DING_PATCH_MARK = GLib.build_filenamev([GLib.get_user_data_dir(),
    'gnome-shell', 'extensions', 'ding@rastersoft.com', '.anchor-widgets-patch']);

const DEFAULT_INTERVAL = {
    clock: 1, cpu: 2, ram: 5, net: 2, command: 60, text: 0,
    calendar: 60, disk: 60, weather: 1800, battery: 30,
};
const ANCHORS = ['top-left', 'top', 'top-right', 'left', 'center', 'right',
    'bottom-left', 'bottom', 'bottom-right'];
const SKIP_MOUNTS = [/^\/boot/, /^\/snap/, /^\/var\/snap/, /^\/var\/lib\/snapd/, /^\[SWAP\]$/];

// ---------- helpers ----------

function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? new TextDecoder().decode(bytes) : '';
    } catch (e) {
        return '';
    }
}

function capitalize(t) {
    return t ? t.charAt(0).toUpperCase() + t.slice(1) : t;
}

function fmtRate(bytesPerSec) {
    if (bytesPerSec >= 1048576)
        return `${(bytesPerSec / 1048576).toFixed(1)} MB/s`;
    return `${Math.round(bytesPerSec / 1024)} KB/s`;
}

function fmtSize(bytes) {
    if (bytes >= 1e12)
        return `${(bytes / 1e12).toFixed(1)} TB`;
    return `${Math.round(bytes / 1e9)} GB`;
}

// Runs argv asynchronously, calls cb(stdoutText | null).
function runAsync(argv, cb) {
    try {
        const proc = Gio.Subprocess.new(argv,
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        proc.communicate_utf8_async(null, null, (p, res) => {
            try {
                const [, out] = p.communicate_utf8_finish(res);
                cb(p.get_successful() ? out ?? '' : null);
            } catch (e) {
                cb(null);
            }
        });
    } catch (e) {
        cb(null);
    }
}

function css(obj) {
    return Object.entries(obj)
        .filter(([, v]) => v !== undefined && v !== null && v !== '')
        .map(([k, v]) => `${k}: ${v};`).join(' ');
}

// ---------- rounded-corner mask (GLSL) ----------

const CORNER_DECL = `
uniform float radius;
uniform float width;
uniform float height;
`;
const CORNER_CODE = `
vec2 p = cogl_tex_coord_in[0].xy * vec2(width, height);
vec2 q = min(p, vec2(width, height) - p);
float a = 1.0;
if (q.x < radius && q.y < radius)
    a = clamp(radius - length(vec2(radius) - q) + 0.5, 0.0, 1.0);
cogl_color_out *= a;
`;

const SNIPPET_HOOK = (Shell.SnippetHook ?? Cogl.SnippetHook)?.FRAGMENT;

const CornerEffect = GObject.registerClass(
class AnchorWidgetsCornerEffect extends Shell.GLSLEffect {
    _init(radius) {
        super._init();
        this._radius = radius;
        this._rLoc = this.get_uniform_location('radius');
        this._wLoc = this.get_uniform_location('width');
        this._hLoc = this.get_uniform_location('height');
    }

    vfunc_build_pipeline() {
        this.add_glsl_snippet(SNIPPET_HOOK, CORNER_DECL, CORNER_CODE, false);
    }

    setSize(w, h) {
        this.set_uniform_float(this._rLoc, 1, [this._radius]);
        this.set_uniform_float(this._wLoc, 1, [w]);
        this.set_uniform_float(this._hLoc, 1, [h]);
        this.queue_repaint();
    }
});

// A container that asks for no space, so the monitor-sized wallpaper clone
// inside it never makes the card bigger.
const ZeroSizeWidget = GObject.registerClass(
class AnchorWidgetsZeroSize extends St.Widget {
    vfunc_get_preferred_width() {
        return [0, 0];
    }

    vfunc_get_preferred_height() {
        return [0, 0];
    }
});

const UPOWER_ICONS = {
    2: ['computer-laptop-symbolic', 'laptop-symbolic', 'computer-symbolic'],
    5: ['input-mouse-symbolic', 'mouse-symbolic'],
    6: ['input-keyboard-symbolic', 'keyboard-symbolic'],
    8: ['phone-symbolic', 'smartphone-symbolic'],
    10: ['input-tablet-symbolic', 'tablet-symbolic'],
    11: ['computer-symbolic'],
    12: ['input-gaming-symbolic', 'gamepad-symbolic'],
    13: ['input-tablet-symbolic'],
    14: ['input-touchpad-symbolic'],
    17: ['audio-headset-symbolic', 'audio-headphones-symbolic'],
    18: ['audio-speakers-symbolic'],
    19: ['audio-headphones-symbolic', 'audio-headset-symbolic'],
    26: ['watch-symbolic', 'preferences-system-time-symbolic'],
};

// ---------- data sources ----------

class CpuSource {
    constructor() {
        this._prev = null;
    }

    read() {
        const line = readText('/proc/stat').split('\n')[0] ?? '';
        const f = line.trim().split(/\s+/).slice(1).map(Number);
        if (f.length < 4)
            return '?';
        const idle = f[3] + (f[4] || 0);
        const total = f.reduce((a, b) => a + b, 0);
        let pct = 0;
        if (this._prev) {
            const dt = total - this._prev.total;
            const di = idle - this._prev.idle;
            pct = dt > 0 ? Math.round(100 * (dt - di) / dt) : 0;
        }
        this._prev = {total, idle};
        return `${pct}%`;
    }
}

function ramText() {
    const m = {};
    for (const line of readText('/proc/meminfo').split('\n')) {
        const [k, v] = line.split(':');
        if (v)
            m[k.trim()] = parseInt(v, 10);
    }
    if (!m.MemTotal)
        return '?';
    const used = (m.MemTotal - (m.MemAvailable ?? m.MemFree)) / 1048576;
    return `${used.toFixed(1)} / ${(m.MemTotal / 1048576).toFixed(1)} GB`;
}

class NetSource {
    constructor() {
        this._prev = null;
    }

    read() {
        let rx = 0, tx = 0;
        for (const line of readText('/proc/net/dev').split('\n').slice(2)) {
            const idx = line.indexOf(':');
            if (idx < 0 || line.slice(0, idx).trim() === 'lo')
                continue;
            const f = line.slice(idx + 1).trim().split(/\s+/).map(Number);
            rx += f[0] || 0;
            tx += f[8] || 0;
        }
        const now = GLib.get_monotonic_time() / 1e6;
        let s = '↓ 0 KB/s  ↑ 0 KB/s';
        if (this._prev && now > this._prev.t) {
            const dt = now - this._prev.t;
            s = `↓ ${fmtRate(Math.max(0, rx - this._prev.rx) / dt)}  ↑ ${fmtRate(Math.max(0, tx - this._prev.tx) / dt)}`;
        }
        this._prev = {rx, tx, t: now};
        return s;
    }
}

// Physical disks from lsblk: for each disk, the mounted filesystem on it
// (through partitions, LUKS and LVM), or "not mounted".
function parseDisks(json, names, vault = null) {
    let data;
    try {
        data = JSON.parse(json);
    } catch (e) {
        return [];
    }
    const disks = [];
    const mountsOf = node => {
        const out = [];
        const walk = n => {
            // one filesystem can be mounted in several places (bind mounts,
            // btrfs subvolumes): count it once, under its most telling mountpoint
            const mps = (n.mountpoints ?? []).filter(mp => mp && !SKIP_MOUNTS.some(r => r.test(mp)));
            if (mps.length && Number(n.fssize) > 0) {
                const mp = mps.includes('/') ? '/' : mps.sort((a, b) => a.length - b.length)[0];
                out.push({mp, size: Number(n.fssize), used: Number(n.fsused), label: n.label});
            }
            for (const c of n.children ?? [])
                walk(c);
        };
        walk(node);
        return out;
    };
    const hasUuid = (node, uuid) => !!uuid && (node.uuid === uuid ||
        (node.children ?? []).some(c => hasUuid(c, uuid)));
    for (const d of data.blockdevices ?? []) {
        const isVault = hasUuid(d, vault?.uuid);
        if (Number(d.size) < 1e9 || d.type !== 'disk' || /^(loop|zram|ram|sr)/.test(d.name) || Number(d.rm) === 1 && !mountsOf(d).length)
            continue;
        const mounts = mountsOf(d);
        const model = (d.model ?? '').trim();
        if (mounts.length) {
            const root = mounts.find(m => m.mp === '/');
            const main = root ?? mounts.sort((a, b) => b.size - a.size)[0];
            const size = mounts.reduce((a, m) => a + m.size, 0);
            const used = mounts.reduce((a, m) => a + m.used, 0);
            const name = root ? names.system ?? 'System'
                : main.label || GLib.path_get_basename(main.mp) || model || d.name;
            disks.push({name: isVault ? vault.name ?? name : name, size, used, mounted: true, root: !!root, dev: d.name, model, vault: isVault});
        } else {
            disks.push({name: isVault ? vault.name ?? model : model || d.name, size: Number(d.size), used: 0, mounted: false, dev: d.name, model, vault: isVault});
        }
    }
    disks.sort((a, b) => (b.root - a.root) || (b.mounted - a.mounted));
    return disks;
}

// SSD/HDD health from UDisks2 (readable without root).
// objects: GetManagedObjects() result, recursively unpacked.
// Returns {devName: {health, tempC, warning, failing, kind}}.
function parseHealth(objects) {
    const dec = v => (typeof v === 'string' ? v
        : new TextDecoder().decode(Uint8Array.from(v ?? []))).replace(/\0+$/, '');
    const out = {};
    for (const ifaces of Object.values(objects ?? {})) {
        const blk = ifaces['org.freedesktop.UDisks2.Block'];
        if (!blk || ifaces['org.freedesktop.UDisks2.Partition'] || !blk.Drive || blk.Drive === '/')
            continue;
        const dev = GLib.path_get_basename(dec(blk.Device));
        const drive = objects[blk.Drive] ?? {};
        const nvme = drive['org.freedesktop.UDisks2.NVMe.Controller'];
        const ata = drive['org.freedesktop.UDisks2.Drive.Ata'];
        const info = {};
        if (nvme) {
            info.kind = 'nvme';
            if (Number(nvme.SmartUpdated) > 0) {
                info.health = Math.max(0, 100 - Number(nvme.SmartPercentUsed));
                if (Number(nvme.SmartTemperature) > 0)
                    info.tempC = Math.round(Number(nvme.SmartTemperature) - 273.15);
                info.warning = (nvme.SmartCriticalWarning ?? []).length > 0;
            }
        } else if (ata && ata.SmartSupported && ata.SmartEnabled) {
            info.kind = 'ata';
            info.failing = !!ata.SmartFailing;
            if (Number(ata.SmartTemperature) > 0)
                info.tempC = Math.round(Number(ata.SmartTemperature) - 273.15);
        }
        out[dev] = info;
    }
    return out;
}

// Fallback temperature from the kernel's hwmon (NVMe exposes it for users).
function hwmonTemp(dev) {
    for (const base of [`/sys/block/${dev}/device`, `/sys/block/${dev}/device/device`]) {
        try {
            const dir = Gio.File.new_for_path(base);
            const en = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let fi;
            while ((fi = en.next_file(null))) {
                const n = fi.get_name();
                if (!n.startsWith('hwmon'))
                    continue;
                const t = parseInt(readText(`${base}/${n}/temp1_input`), 10);
                if (t > 0)
                    return Math.round(t / 1000);
            }
        } catch (e) {
            // no hwmon for this device
        }
    }
    return undefined;
}

function shortModel(m) {
    return (m ?? '').replace(/_/g, ' ').split(/\s+/).slice(0, 2).join(' ');
}

// ---------- top bar monitor (Kali-style) ----------

// CPU temperature: k10temp/zenpower (AMD), coretemp (Intel), then thermal zones.
function findCpuTempPath() {
    const prefer = ['k10temp', 'zenpower', 'coretemp', 'cpu_thermal', 'acpitz'];
    const found = {};
    for (let i = 0; i < 32; i++) {
        const base = `/sys/class/hwmon/hwmon${i}`;
        if (!GLib.file_test(base, GLib.FileTest.IS_DIR))
            continue;
        const name = readText(`${base}/name`).trim();
        if (prefer.includes(name) && GLib.file_test(`${base}/temp1_input`, GLib.FileTest.EXISTS))
            found[name] ??= `${base}/temp1_input`;
    }
    for (const n of prefer) {
        if (found[n])
            return found[n];
    }
    for (let i = 0; i < 16; i++) {
        const base = `/sys/class/thermal/thermal_zone${i}`;
        const type = readText(`${base}/type`).trim();
        if (/x86_pkg_temp|cpu|soc/i.test(type))
            return `${base}/temp`;
    }
    return null;
}

function fmtRateShort(bps) {
    if (bps >= 1048576)
        return `${(bps / 1048576).toFixed(1)}M`;
    return `${Math.round(bps / 1024)}K`;
}

// Tiny history graph, like the Xfce cpugraph/netload plugins on Kali.
function makeGraph(width, height, rgb, history, maxFn) {
    const area = new St.DrawingArea({width, height, y_align: Clutter.ActorAlign.CENTER});
    area.connect('repaint', a => {
        const cr = a.get_context();
        const [w, h] = a.get_surface_size();
        cr.setSourceRGBA(1, 1, 1, 0.10);
        cr.rectangle(0, 0, w, h);
        cr.fill();
        const n = history.length;
        if (n > 1) {
            const max = Math.max(1e-9, maxFn());
            const step = w / (n - 1);
            cr.moveTo(0, h);
            history.forEach((v, i) => cr.lineTo(i * step, h - Math.min(1, v / max) * h));
            cr.lineTo(w, h);
            cr.closePath();
            cr.setSourceRGBA(rgb[0], rgb[1], rgb[2], 0.85);
            cr.fill();
        }
        cr.$dispose();
    });
    return area;
}

class TopBarMonitor {
    constructor(cfg) {
        this._cfg = cfg ?? {};
        const items = this._cfg.items ?? ['cpu', 'ram', 'down', 'up', 'temp'];
        const graphs = this._cfg.graphs !== false;
        const N = 30;
        this._cpu = new CpuSource();
        this._cpu.read();
        this._net = {prev: null};
        this._hist = {cpu: [], down: [], up: []};
        this._tempPath = this._cfg.tempPath ?? findCpuTempPath();

        this.button = new PanelMenu.Button(0.0, 'anchor-widgets-topbar', true);
        const box = new St.BoxLayout({style: 'spacing: 10px;', y_align: Clutter.ActorAlign.CENTER});
        this.button.add_child(box);
        this._labels = {};
        this._graphs = [];

        const label = (key, minWidth) => {
            const l = new St.Label({
                y_align: Clutter.ActorAlign.CENTER,
                style: `font-feature-settings: "tnum"; min-width: ${minWidth}px; text-align: right;`,
            });
            this._labels[key] = l;
            return l;
        };
        const tag = text => new St.Label({
            text, y_align: Clutter.ActorAlign.CENTER, style: 'font-weight: bold; opacity: 0.7; font-size: 0.85em;',
        });
        const group = (...children) => {
            const g = new St.BoxLayout({style: 'spacing: 4px;', y_align: Clutter.ActorAlign.CENTER});
            children.forEach(ch => g.add_child(ch));
            box.add_child(g);
        };

        for (const it of items) {
            if (it === 'cpu') {
                const parts = [tag('CPU')];
                if (graphs) {
                    const gr = makeGraph(34, 14, [0.31, 0.76, 0.97], this._hist.cpu, () => 100);
                    this._graphs.push(gr);
                    parts.push(gr);
                }
                parts.push(label('cpu', 30));
                group(...parts);
            } else if (it === 'ram') {
                group(tag('RAM'), label('ram', 38));
            } else if (it === 'down' || it === 'up') {
                const parts = [tag(it === 'down' ? '↓' : '↑')];
                if (graphs) {
                    const h = this._hist[it];
                    const gr = makeGraph(26, 14, it === 'down' ? [0.40, 0.73, 0.42] : [1.0, 0.72, 0.30], h, () => Math.max(...h, 1024));
                    this._graphs.push(gr);
                    parts.push(gr);
                }
                parts.push(label(it, 36));
                group(...parts);
            } else if (it === 'temp' && this._tempPath) {
                group(tag('°C'), label('temp', 26));
            }
        }
        this._N = N;

        const pos = this._cfg.position ?? 'right';
        this._update();
        Main.panel.addToStatusArea('anchor-widgets-topbar', this.button, this._cfg.index ?? 0, pos);
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT_IDLE, Math.max(1, this._cfg.interval ?? 2), () => {
            this._update();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _push(arr, v) {
        arr.push(v);
        while (arr.length > this._N)
            arr.shift();
    }

    _update() {
        const L = this._labels;
        const cpuText = this._cpu.read();
        const cpu = parseInt(cpuText, 10) || 0;
        this._push(this._hist.cpu, cpu);
        if (L.cpu)
            L.cpu.text = `${cpu}%`;

        if (L.ram) {
            const m = {};
            for (const line of readText('/proc/meminfo').split('\n')) {
                const [k, v] = line.split(':');
                if (v)
                    m[k.trim()] = parseInt(v, 10);
            }
            if (m.MemTotal) {
                const used = (m.MemTotal - (m.MemAvailable ?? m.MemFree)) / 1048576;
                L.ram.text = `${used.toFixed(1)}G`;
            }
        }

        let rx = 0, tx = 0;
        for (const line of readText('/proc/net/dev').split('\n').slice(2)) {
            const i = line.indexOf(':');
            if (i < 0)
                continue;
            const name = line.slice(0, i).trim();
            if (name === 'lo' || /^(docker|veth|br-|virbr|tun|tap)/.test(name))
                continue;
            const f = line.slice(i + 1).trim().split(/\s+/).map(Number);
            rx += f[0] || 0;
            tx += f[8] || 0;
        }
        const now = GLib.get_monotonic_time() / 1e6;
        let down = 0, up = 0;
        const p = this._net.prev;
        if (p && now > p.t) {
            down = Math.max(0, rx - p.rx) / (now - p.t);
            up = Math.max(0, tx - p.tx) / (now - p.t);
        }
        this._net.prev = {rx, tx, t: now};
        this._push(this._hist.down, down);
        this._push(this._hist.up, up);
        if (L.down)
            L.down.text = fmtRateShort(down);
        if (L.up)
            L.up.text = fmtRateShort(up);

        if (L.temp && this._tempPath) {
            const t = parseInt(readText(this._tempPath), 10);
            if (t > 0) {
                const c = Math.round(t / 1000);
                L.temp.text = `${c}`;
                L.temp.set_style(`font-feature-settings: "tnum"; min-width: 26px; text-align: right;${c >= 85 ? ' color: #ff6b57;' : c >= 70 ? ' color: #ffc04d;' : ''}`);
            }
        }
        for (const g of this._graphs)
            g.queue_repaint();
    }

    destroy() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
        this.button?.destroy();
        this.button = null;
    }
}

// ---------- extension ----------

export default class AnchorWidgets extends Extension {
    enable() {
        this._panels = [];
        this._timers = [];
        this._gen ??= 0; // never reset: late async callbacks compare against it
        this._placeId = 0;
        this._reloadId = 0;
        this._config = null;

        this._positions = this._readPositions();
        this._ensureConfig();
        this._load();

        this._monitorsId = Main.layoutManager.connect('monitors-changed', () => this._queuePlace());
        this._workareasId = global.display.connect('workareas-changed', () => this._queuePlace());
        this._winCreatedId = global.display.connect('window-created', (d, w) => {
            if (!this._isDesktopIconsWindow(w))
                return;
            // the desktop-icons window gets its title a moment after it appears
            this._once(1500, () => this._queuePlace());
        });
        const themeContext = St.ThemeContext.get_for_stage(global.stage);
        this._scaleId = themeContext.connect('notify::scale-factor', () => this._queuePlace());
        this._themeContext = themeContext;

        try {
            this._fileMonitor = Gio.File.new_for_path(CONFIG_PATH)
                .monitor_file(Gio.FileMonitorFlags.NONE, null);
            this._fileMonitorId = this._fileMonitor.connect('changed', () => this._queueReload());
        } catch (e) {
            console.error(`[anchor-widgets] file monitor: ${e}`);
        }
    }

    disable() {
        if (this._monitorsId)
            Main.layoutManager.disconnect(this._monitorsId);
        if (this._workareasId)
            global.display.disconnect(this._workareasId);
        if (this._winCreatedId)
            global.display.disconnect(this._winCreatedId);
        this._winCreatedId = 0;
        if (this._scaleId)
            this._themeContext.disconnect(this._scaleId);
        if (this._fileMonitor) {
            this._fileMonitor.disconnect(this._fileMonitorId);
            this._fileMonitor.cancel();
        }
        if (this._placeId)
            GLib.source_remove(this._placeId);
        if (this._reloadId)
            GLib.source_remove(this._reloadId);
        if (this._postPlaceId)
            GLib.source_remove(this._postPlaceId);
        this._postPlaceId = 0;
        this._clear();
        this._clearIconMargins();
        if (this._reservedText && this._reservedText !== '[]')
            this._writeReserved([]);
        this._reservedText = null;
        for (const [w, id] of this._unmanageIds ?? [])
            w.disconnect(id);
        this._unmanageIds = null;
        this._topBar?.destroy();
        this._topBar = null;
        this._monitorsId = this._workareasId = this._scaleId = this._fileMonitorId = 0;
        this._fileMonitor = this._themeContext = null;
        this._placeId = this._reloadId = 0;
        this._panels = this._timers = this._config = null;
    }

    // ----- config -----

    _ensureConfig() {
        if (GLib.file_test(CONFIG_PATH, GLib.FileTest.EXISTS))
            return;
        try {
            GLib.mkdir_with_parents(CONFIG_DIR, 0o755);
            const def = readText(GLib.build_filenamev([this.path, 'config.default.json']));
            if (def)
                GLib.file_set_contents(CONFIG_PATH, def);
        } catch (e) {
            console.error(`[anchor-widgets] cannot create config: ${e}`);
        }
    }

    _load() {
        try {
            const text = readText(CONFIG_PATH) ||
                readText(GLib.build_filenamev([this.path, 'config.default.json']));
            const cfg = JSON.parse(text);
            if (!cfg || !Array.isArray(cfg.panels))
                throw new Error('config must contain a "panels" array');
            cfg.panels = cfg.panels.filter(x => x && typeof x === 'object');
            this._prevConfig = this._config;
            this._config = cfg;
        } catch (e) {
            console.error(`[anchor-widgets] bad config: ${e}`);
            Main.notify('Anchor Widgets', `Config error: ${e.message}. Keeping previous widgets.`);
            if (this._config)
                return;
            this._config = {panels: []};
        }
        try {
            this._build();
        } catch (e) {
            console.error(`[anchor-widgets] build failed: ${e}\n${e.stack}`);
            Main.notify('Anchor Widgets', `Config error: ${e.message}`);
            this._clear();
            if (this._prevConfig && this._prevConfig !== this._config) {
                this._config = this._prevConfig;
                try {
                    this._build();
                } catch (e2) {
                    this._clear();
                }
            }
        }
        this._topBar?.destroy();
        this._topBar = null;
        const tb = this._config.topbar ?? {};
        if (tb.enabled !== false) {
            try {
                this._topBar = new TopBarMonitor(tb);
            } catch (e) {
                console.error(`[anchor-widgets] top bar: ${e}`);
            }
        }
    }

    _queueReload() {
        if (this._reloadId)
            GLib.source_remove(this._reloadId);
        this._reloadId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 300, () => {
            this._reloadId = 0;
            this._load();
            return GLib.SOURCE_REMOVE;
        });
    }

    // ----- building -----

    _clear() {
        this._gen++;
        for (const id of this._timers ?? [])
            GLib.source_remove(id);
        this._timers = [];
        for (const p of this._panels ?? []) {
            p.drag?.grab?.dismiss();
            p.drag = null;
            p.actor.destroy();
        }
        this._panels = [];
    }

    _once(ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            const i = this._timers?.indexOf(id) ?? -1;
            if (i >= 0)
                this._timers.splice(i, 1);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        this._timers?.push(id);
    }

    _every(seconds, fn, gen) {
        fn();
        if (!seconds)
            return;
        const id = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT_IDLE, Math.max(1, seconds), () => {
            if (gen !== this._gen)
                return GLib.SOURCE_REMOVE;
            fn();
            return GLib.SOURCE_CONTINUE;
        });
        this._timers.push(id);
    }

    _build() {
        this._clear();
        const gen = this._gen;
        const base = this._config.style ?? {};

        for (const pcfg of this._config.panels) {
            const s = {...base, ...(pcfg.style ?? {})};
            const anchor = ANCHORS.includes(pcfg.anchor) ? pcfg.anchor : 'top-right';
            const glass = (s.theme ?? this._config.theme) === 'glass';
            const ctx = {
                s, gen, glass, panelGlasses: [],
                align: anchor.endsWith('right') ? Clutter.ActorAlign.END
                    : anchor.endsWith('left') ? Clutter.ActorAlign.START : Clutter.ActorAlign.CENTER,
            };

            // "frame": false -> the panel itself is invisible, only its "card" items are glass
            const framed = pcfg.frame !== false;
            let outer, content;
            if (framed) {
                const g = this._glassCard(ctx, s, pcfg.width);
                outer = g.actor;
                content = g.content;
            } else {
                content = new St.BoxLayout({style: css({spacing: `${pcfg.gap ?? 12}px`})});
                if (pcfg.direction !== 'row')
                    this._vertical(content);
                outer = content;
            }
            outer.reactive = false;

            for (const item of (pcfg.items ?? []).filter(x => x && typeof x === 'object'))
                content.add_child(this._makeItem(item, ctx));

            Main.layoutManager._backgroundGroup.add_child(outer);
            const panel = {actor: outer, cfg: pcfg, anchor, glasses: ctx.panelGlasses, index: pcfg.id ?? this._panels.length};
            outer.connect('notify::width', () => this._queuePlace());
            outer.connect('notify::height', () => this._queuePlace());
            if (pcfg.draggable !== false && this._config.draggable !== false)
                this._makeDraggable(panel);
            this._panels.push(panel);
        }

        // keep blurred copies fresh: the shell recreates wallpaper actors at times
        const id = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT_IDLE, 5, () => {
            if (gen !== this._gen)
                return GLib.SOURCE_REMOVE;
            this._queuePlace();
            this._syncClones(true);
            return GLib.SOURCE_CONTINUE;
        });
        this._timers.push(id);
        this._queuePlace();
    }

    // A frosted card: [blurred wallpaper copy, rounded mask] under a tinted box.
    // Returns {actor, content}; content is a vertical St.BoxLayout.
    _glassCard(ctx, s, width, cardStyle = {}) {
        const glass = ctx.glass;
        const radius = Number(cardStyle.radius ?? s.radius ?? (glass ? 28 : 18));
        const root = new St.Widget({layout_manager: new Clutter.BinLayout(), x_expand: true, y_expand: true});
        const g = {actor: root, radius};

        if (glass && s.blur !== false) {
            try {
                const blurBox = new ZeroSizeWidget({clip_to_allocation: true, x_expand: true, y_expand: true});
                const clone = new Clutter.Clone();
                const blur = new Shell.BlurEffect({mode: Shell.BlurMode.ACTOR});
                if ('radius' in blur)
                    blur.radius = Number(s.blurRadius ?? 36);
                else
                    blur.sigma = Number(s.blurRadius ?? 36) / 2;
                blur.brightness = Number(s.blurBrightness ?? 0.85);
                clone.add_effect(blur);
                clone.connect('notify::mapped', () => blur.queue_repaint());
                blurBox.add_child(clone);
                let corner = null;
                if (SNIPPET_HOOK !== undefined) {
                    corner = new CornerEffect(radius);
                    blurBox.add_effect(corner);
                }
                root.add_child(blurBox);
                Object.assign(g, {blurBox, clone, blur, corner});
                root.connect('notify::size', () => {
                    corner?.setSize(root.width, root.height);
                    this._queuePlace();
                });
            } catch (e) {
                console.error(`[anchor-widgets] blur unavailable: ${e}`);
            }
        }

        const content = new St.BoxLayout({x_expand: true, y_expand: true});
        this._vertical(content);
        content.set_style(this._cardStyle({...s, ...cardStyle}, glass, radius, width));
        root.add_child(content);
        g.content = content;
        if (g.clone)
            ctx.panelGlasses.push(g);
        return g;
    }

    _vertical(box) {
        if ('orientation' in box)
            box.orientation = Clutter.Orientation.VERTICAL;
        else
            box.vertical = true;
    }

    _cardStyle(s, glass, radius, width) {
        const pad = Number(s.padding ?? (glass ? 20 : 14));
        const base = {
            'border-radius': `${radius}px`,
            'padding': `${pad}px ${pad + 2}px`,
            'spacing': `${s.spacing ?? 10}px`,
            'width': width ? `${width}px` : undefined,
        };
        if (!glass) {
            return css({
                ...base,
                'background-color': s.background ?? 'rgba(20, 20, 28, 0.45)',
                'border': s.border,
            });
        }
        const light = s.tint === 'light';
        return css({
            ...base,
            'background-gradient-direction': 'vertical',
            'background-gradient-start': s.tintTop ?? (light ? 'rgba(255, 255, 255, 0.34)' : 'rgba(255, 255, 255, 0.16)'),
            'background-gradient-end': s.tintBottom ?? (light ? 'rgba(255, 255, 255, 0.18)' : 'rgba(255, 255, 255, 0.05)'),
            'border': s.border ?? '1px solid rgba(255, 255, 255, 0.28)',
            'box-shadow': s.shadow ?? 'inset 0 1px 0 rgba(255, 255, 255, 0.35)',
        });
    }

    _textStyle(ctx, item, extra = {}) {
        const s = ctx.s;
        return css({
            'font-size': `${item.size ?? extra.size ?? s.size ?? 15}px`,
            'color': item.color ?? extra.color ?? s.color ?? '#ffffff',
            'font-family': item.font ?? extra.font ?? (s.font ? `"${s.font}"` : undefined),
            'font-weight': item.weight ?? extra.weight ?? s.weight,
            'text-shadow': ctx.glass ? '0 1px 2px rgba(0, 0, 0, 0.35)' : '0 1px 3px rgba(0, 0, 0, 0.5)',
        });
    }

    _label(ctx, item, extra = {}) {
        const label = new St.Label({
            x_align: extra.align ?? {start: Clutter.ActorAlign.START, center: Clutter.ActorAlign.CENTER,
                end: Clutter.ActorAlign.END}[item.align] ?? ctx.align,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: extra.expand ?? true,
        });
        label.set_style(this._textStyle(ctx, item, extra));
        const op = item.opacity ?? extra.opacity;
        if (op !== undefined)
            label.opacity = Math.round(255 * op);
        return label;
    }

    _makeItem(item, ctx) {
        if (!item || typeof item !== 'object')
            return new St.Widget();
        if (item.card) {
            const g = this._glassCard(ctx, ctx.s, item.width, item.style ?? {});
            g.content.add_child(this._makeItem({...item, card: false}, ctx));
            return g.actor;
        }
        const type = item.type ?? 'text';
        const interval = Number(item.interval ?? DEFAULT_INTERVAL[type] ?? 5);
        const gen = ctx.gen;

        switch (type) {
        case 'row': {
            const row = new St.BoxLayout({x_expand: true, style: `spacing: ${item.spacing ?? 12}px;`});
            const children = item.items ?? [];
            children.forEach((child, i) => {
                const align = i === 0 ? Clutter.ActorAlign.START
                    : i === children.length - 1 ? Clutter.ActorAlign.END : Clutter.ActorAlign.CENTER;
                row.add_child(this._makeItem(child, {...ctx, align}));
            });
            return row;
        }
        case 'column': {
            const col = new St.BoxLayout({x_expand: true, style: `spacing: ${item.spacing ?? 10}px;`});
            this._vertical(col);
            for (const child of item.items ?? [])
                col.add_child(this._makeItem(child, ctx));
            return col;
        }
        case 'battery':
            return this._batteries(item, ctx, interval);
        case 'separator': {
            return new St.Widget({
                x_expand: true,
                style: `height: 1px; background-color: ${item.color ?? 'rgba(255, 255, 255, 0.18)'}; margin: ${item.margin ?? 2}px 0;`,
            });
        }
        case 'clock': {
            const label = this._label(ctx, item);
            const format = item.format ?? '%H:%M';
            this._every(interval, () => {
                const t = GLib.DateTime.new_now_local().format(format) ?? '';
                label.text = (item.label ?? '') + (item.capitalize ? capitalize(t) : t);
            }, gen);
            return label;
        }
        case 'calendar':
            return this._calendar(item, ctx, interval);
        case 'disk':
            return this._disks(item, ctx, interval);
        case 'weather':
            return this._weather(item, ctx, interval);
        case 'cpu': {
            const label = this._label(ctx, item);
            const src = new CpuSource();
            src.read();
            label.text = `${item.label ?? 'CPU  '}...`;
            this._every(interval, () => {
                label.text = (item.label ?? 'CPU  ') + src.read();
            }, gen);
            return label;
        }
        case 'ram': {
            const label = this._label(ctx, item);
            this._every(interval, () => {
                label.text = (item.label ?? 'RAM  ') + ramText();
            }, gen);
            return label;
        }
        case 'net': {
            const label = this._label(ctx, item);
            const src = new NetSource();
            src.read();
            this._every(interval, () => {
                label.text = (item.label ?? '') + src.read();
            }, gen);
            return label;
        }
        case 'command': {
            const label = this._label(ctx, item);
            let busy = false;
            this._every(interval, () => {
                if (busy || !item.cmd)
                    return;
                busy = true;
                runAsync(['bash', '-c', item.cmd], out => {
                    busy = false;
                    if (gen === this._gen)
                        label.text = (item.label ?? '') + (out ?? 'error').trim();
                });
            }, gen);
            return label;
        }
        default: {
            const label = this._label(ctx, item);
            label.text = item.text ?? '';
            return label;
        }
        }
    }

    _calendar(item, ctx, interval) {
        const box = new St.BoxLayout({x_expand: true});
        this._vertical(box);
        const cell = Number(item.cell ?? 45);
        const accent = item.accent ?? '#ff6b57';
        const size = item.size ?? 13;
        const showTitle = item.title !== false;
        let lastKey = '';

        const render = () => {
            const now = GLib.DateTime.new_now_local();
            const key = now.format('%Y-%m-%d');
            if (key === lastKey)
                return;
            lastKey = key;
            box.destroy_all_children();

            const first = GLib.DateTime.new_local(now.get_year(), now.get_month(), 1, 0, 0, 0);
            const days = first.add_months(1).add_days(-1).get_day_of_month();
            const today = now.get_day_of_month();
            const offset = first.get_day_of_week() - 1; // Monday first

            if (showTitle) {
                const t = this._label(ctx, {}, {size: size + 2, weight: '600', align: Clutter.ActorAlign.START});
                t.text = capitalize(now.format(item.titleFormat ?? '%OB %Y') ?? '');
                t.set_style(`${t.get_style()} margin-bottom: 4px;`);
                box.add_child(t);
            }

            const mkRow = () => new St.BoxLayout({x_expand: true, x_align: Clutter.ActorAlign.START});
            const mkCell = (text, opts = {}) => {
                const h = Math.round(Math.min(cell, 34) * 0.85);
                const bin = new St.Bin({style: css({width: `${cell}px`, height: `${h}px`})});
                const dot = new St.Bin({
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                    style: css({
                        width: `${h}px`, height: `${h}px`,
                        'border-radius': `${Math.round(h / 2)}px`,
                        'background-color': opts.today ? accent : undefined,
                    }),
                });
                const l = new St.Label({text, x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER});
                l.set_style(this._textStyle(ctx, {}, {
                    size: opts.header ? size - 2 : size,
                    weight: opts.today ? '700' : opts.header ? '600' : undefined,
                    color: opts.weekend && !opts.today ? 'rgba(255, 255, 255, 0.55)' : undefined,
                }));
                if (opts.header)
                    l.opacity = 140;
                dot.set_child(l);
                bin.set_child(dot);
                return bin;
            };

            const header = mkRow();
            for (let i = 0; i < 7; i++) {
                const d = GLib.DateTime.new_local(2024, 1, 1 + i, 0, 0, 0); // 2024-01-01 is a Monday
                const n = Array.from(d.format('%a') ?? '').slice(0, 2).join('');
                header.add_child(mkCell(capitalize(n), {header: true}));
            }
            box.add_child(header);

            let row = mkRow();
            for (let i = 0; i < offset; i++)
                row.add_child(mkCell(''));
            for (let d = 1; d <= days; d++) {
                const col = (offset + d - 1) % 7;
                row.add_child(mkCell(String(d), {today: d === today, weekend: col >= 5}));
                if (col === 6 || d === days) {
                    if (col !== 6) {
                        for (let i = col + 1; i < 7; i++)
                            row.add_child(mkCell(''));
                    }
                    box.add_child(row);
                    row = mkRow();
                }
            }
        };
        this._every(interval, render, ctx.gen);
        return box;
    }

    _disks(item, ctx, interval) {
        const box = new St.BoxLayout({x_expand: true, style: 'spacing: 6px;'});
        this._vertical(box);
        const names = item.names ?? {};
        const size = item.size ?? 13;
        let busy = false;

        let lastKey = null;
        const draw = disks => {
            // rebuild only when something visible changed (no flicker, no relayout)
            const key = JSON.stringify(disks.map(d => [d.name, d.mounted,
                Math.round(d.used / 1e9), Math.round(d.size / 1e9), d.status]));
            if (key === lastKey)
                return;
            lastKey = null;
            box.destroy_all_children();
            if (!disks.length) {
                const l = this._label(ctx, item);
                l.text = 'no disks';
                box.add_child(l);
                return;
            }
            for (const [i, d] of disks.entries()) {
                const pct = d.mounted && d.size ? Math.round(100 * d.used / d.size) : 0;
                const top = new St.BoxLayout({x_expand: true, style: i ? 'margin-top: 8px;' : ''});
                const name = this._label(ctx, {}, {size, weight: '600', align: Clutter.ActorAlign.START});
                name.text = d.name;
                const info = this._label(ctx, {}, {size: size - 1, align: Clutter.ActorAlign.END, opacity: 0.75});
                info.text = d.mounted
                    ? `${fmtSize(d.used)} / ${fmtSize(d.size)}  ·  ${pct}%`
                    : `${fmtSize(d.size)}  ·  ${d.vault ? names.locked ?? 'locked' : names.unmounted ?? 'not mounted'}`;
                top.add_child(name);
                top.add_child(info);
                if (d.vault && item.vault?.command)
                    top.add_child(this._vaultSwitch(d.mounted, item, ctx, () => refreshSoon()));
                box.add_child(top);

                const track = new St.Widget({
                    x_expand: true,
                    height: 6,
                    style: 'border-radius: 3px; background-color: rgba(255, 255, 255, 0.16);',
                });
                const color = pct >= 90 ? '#ff6b57' : pct >= 75 ? '#ffc04d' : item.accent ?? '#ffffff';
                const fill = new St.Widget({
                    height: 6,
                    width: 0,
                    style: `border-radius: 3px; background-color: ${color};`,
                });
                track.add_child(fill);
                track.connect('notify::width', () => {
                    fill.width = Math.round(track.width * pct / 100);
                });
                box.add_child(track);

                const st = d.status ?? {};
                const parts = [];
                const model = shortModel(d.model);
                if (model && model !== d.name)
                    parts.push(model);
                let bad = false;
                if (st.warning || st.failing) {
                    parts.push(`\u26a0 ${names.warning ?? 'warning'}`);
                    bad = true;
                } else if (st.health !== undefined) {
                    parts.push(`${names.health ?? 'health'} ${st.health}%`);
                    bad = st.health < 20;
                } else if (st.kind === 'ata') {
                    parts.push('SMART OK');
                }
                if (st.tempC !== undefined) {
                    parts.push(`${st.tempC}\u00b0C`);
                    bad ||= st.tempC >= 70;
                }
                if (parts.length) {
                    const line = this._label(ctx, {}, {
                        size: size - 2, align: Clutter.ActorAlign.START, opacity: bad ? 1 : 0.6,
                        color: bad ? '#ff8a7a' : undefined,
                    });
                    line.text = parts.join('  \u00b7  ');
                    box.add_child(line);
                }
            }
            lastKey = key;
        };

        const fetchHealth = cb => {
            if (item.health === false) {
                cb({});
                return;
            }
            try {
                Gio.DBus.system.call('org.freedesktop.UDisks2', '/org/freedesktop/UDisks2',
                    'org.freedesktop.DBus.ObjectManager', 'GetManagedObjects', null, null,
                    Gio.DBusCallFlags.NONE, 5000, null, (conn, res) => {
                        try {
                            const [objects] = conn.call_finish(res).recursiveUnpack();
                            cb(parseHealth(objects));
                        } catch (e) {
                            cb({});
                        }
                    });
            } catch (e) {
                cb({});
            }
        };

        let refresh;
        const refreshSoon = () => {
            for (const ms of [1200, 3500, 8000]) {
                this._once(ms, () => {
                    if (ctx.gen === this._gen)
                        refresh();
                });
            }
        };
        this._every(interval, refresh = () => {
            if (busy)
                return;
            busy = true;
            runAsync(['lsblk', '-J', '-b', '-o', 'NAME,TYPE,RM,SIZE,FSSIZE,FSUSED,MOUNTPOINTS,LABEL,MODEL,UUID'], out => {
                if (ctx.gen !== this._gen || out === null) {
                    busy = false;
                    return;
                }
                let disks = parseDisks(out, names, item.vault ?? null);
                if (Array.isArray(item.hide))
                    disks = disks.filter(d => !item.hide.includes(d.name));
                fetchHealth(health => {
                    busy = false;
                    if (ctx.gen !== this._gen)
                        return;
                    try {
                        for (const d of disks) {
                            d.status = health[d.dev] ?? {};
                            if (d.status.tempC === undefined)
                                d.status.tempC = hwmonTemp(d.dev);
                        }
                        draw(disks);
                    } catch (e) {
                        console.error(`[anchor-widgets] disks: ${e}\n${e.stack}`);
                    }
                });
            });
        }, ctx.gen);
        return box;
    }

    // Apple-style battery rings: laptop + Bluetooth devices from UPower.
    _batteries(item, ctx, interval) {
        const box = new St.BoxLayout({
            x_expand: true, y_expand: true,
            y_align: {center: Clutter.ActorAlign.CENTER, end: Clutter.ActorAlign.END}[item.valign] ?? Clutter.ActorAlign.START,
            style: `spacing: ${item.spacing ?? 14}px;`,
        });
        this._vertical(box);
        const ring = Number(item.ring ?? 54);
        const thick = Number(item.thickness ?? 5);
        const size = item.size ?? 13;
        let lastKey = null;
        let busy = false;

        const makeRing = d => {
            const cell = new St.BoxLayout({x_align: Clutter.ActorAlign.CENTER, style: 'spacing: 6px;'});
            this._vertical(cell);
            const stack = new St.Widget({layout_manager: new Clutter.BinLayout(), width: ring, height: ring});
            const area = new St.DrawingArea({width: ring, height: ring});
            const pct = Math.max(0, Math.min(100, d.pct));
            const charging = d.state === 1 || d.state === 4 || d.state === 5;
            const [r, g, b] = charging ? [0.20, 0.84, 0.40]
                : pct <= 20 ? [1.0, 0.27, 0.23] : [1, 1, 1];
            area.connect('repaint', a => {
                const cr = a.get_context();
                const [w, h] = a.get_surface_size();
                const sc = w / ring;
                const rad = (Math.min(w, h) - thick * sc) / 2;
                cr.setLineWidth(thick * sc);
                cr.setLineCap(1); // round
                cr.setSourceRGBA(1, 1, 1, 0.18);
                cr.arc(w / 2, h / 2, rad, 0, 2 * Math.PI);
                cr.stroke();
                if (pct > 0) {
                    cr.setSourceRGBA(r, g, b, 1);
                    const start = -Math.PI / 2;
                    cr.arc(w / 2, h / 2, rad, start, start + 2 * Math.PI * pct / 100);
                    cr.stroke();
                }
                cr.$dispose();
            });
            const names = [...(UPOWER_ICONS[d.type] ?? []), 'battery-symbolic'];
            const icon = new St.Icon({
                gicon: Gio.ThemedIcon.new_from_names(names),
                icon_size: Math.round(ring * 0.36),
                x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
                style: 'color: #ffffff;',
            });
            stack.add_child(area);
            stack.add_child(icon);
            const label = this._label(ctx, {}, {size, weight: '600', align: Clutter.ActorAlign.CENTER, expand: false});
            label.text = `${charging ? '\u26a1' : ''}${Math.round(pct)}%`;
            if (charging)
                label.set_style(`${label.get_style()} color: rgb(51, 214, 102);`);
            cell.add_child(stack);
            cell.add_child(label);
            return cell;
        };

        const draw = devices => {
            const key = JSON.stringify(devices.map(d => [d.type, Math.round(d.pct), d.state]));
            if (key === lastKey)
                return;
            lastKey = key;
            box.destroy_all_children();
            if (!devices.length) {
                const l = this._label(ctx, {}, {size, align: Clutter.ActorAlign.CENTER, opacity: 0.6});
                l.text = item.empty ?? '\u2014';
                box.add_child(l);
                return;
            }
            for (const d of devices.slice(0, item.max ?? 4))
                box.add_child(makeRing(d));
        };

        const fetch = () => {
            if (busy)
                return;
            busy = true;
            const bus = Gio.DBus.system;
            const done = list => {
                busy = false;
                if (ctx.gen === this._gen)
                    draw(list);
            };
            try {
                bus.call('org.freedesktop.UPower', '/org/freedesktop/UPower', 'org.freedesktop.UPower',
                    'EnumerateDevices', null, null, Gio.DBusCallFlags.NONE, 5000, null, (c, res) => {
                        let paths = [];
                        try {
                            [paths] = c.call_finish(res).deepUnpack();
                        } catch (e) {
                            done([]);
                            return;
                        }
                        if (!paths.length) {
                            done([]);
                            return;
                        }
                        const out = [];
                        let left = paths.length;
                        for (const path of paths) {
                            bus.call('org.freedesktop.UPower', path, 'org.freedesktop.DBus.Properties', 'GetAll',
                                new GLib.Variant('(s)', ['org.freedesktop.UPower.Device']), null,
                                Gio.DBusCallFlags.NONE, 5000, null, (c2, r2) => {
                                    try {
                                        const [p] = c2.call_finish(r2).recursiveUnpack();
                                        // skip mains power, absent batteries and devices without a level
                                        if (p.Type !== 1 && p.IsPresent !== false &&
                                            (p.Type !== 2 || p.PowerSupply) && p.Percentage > 0 && p.Type !== 0) {
                                            out.push({type: p.Type, pct: p.Percentage, state: p.State,
                                                model: p.Model, laptop: p.Type === 2});
                                        }
                                    } catch (e) {
                                        // device vanished
                                    }
                                    if (--left === 0) {
                                        out.sort((a, b) => b.laptop - a.laptop || a.type - b.type);
                                        done(out);
                                    }
                                });
                        }
                    });
            } catch (e) {
                done([]);
            }
        };
        this._every(interval, fetch, ctx.gen);
        return box;
    }

    // iOS-style switch: green = vault open, grey = locked. Clicking runs the
    // vault command (it locks, or asks for the password and unlocks).
    _vaultSwitch(open, item, ctx, after) {
        const W = 38, H = 22, K = 18;
        const track = new St.Widget({
            width: W, height: H, y_align: Clutter.ActorAlign.CENTER,
            style: `border-radius: ${H / 2}px; margin-left: 8px; background-color: ${open ? 'rgb(52, 199, 89)' : 'rgba(255, 255, 255, 0.22)'};`,
        });
        const knob = new St.Widget({
            width: K, height: K, y: (H - K) / 2, x: open ? W - K - 2 : 2,
            style: `border-radius: ${K / 2}px; background-color: #ffffff; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);`,
        });
        track.add_child(knob);
        let busy = false;
        const toggle = () => {
            if (busy)
                return;
            busy = true;
            // the "click": slide the knob right away, the real state follows
            knob.ease({x: open ? 2 : W - K - 2, duration: 180, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            runAsync(['bash', '-c', item.vault.command], () => {
                busy = false;
                if (ctx.gen === this._gen)
                    after();
            });
        };
        track.reactive = true;
        track.track_hover = true;
        track._awToggle = toggle; // used by tests
        let pressed = false;
        track.connect('button-press-event', () => {
            pressed = true;
            return Clutter.EVENT_STOP; // no drag from the switch
        });
        track.connect('button-release-event', (a2, ev) => {
            if (!pressed)
                return Clutter.EVENT_PROPAGATE; // the press began elsewhere (e.g. a drag)
            pressed = false;
            if (ev.get_button() === Clutter.BUTTON_PRIMARY)
                toggle();
            return Clutter.EVENT_STOP;
        });
        track.connect('leave-event', () => {
            pressed = false;
            return Clutter.EVENT_PROPAGATE;
        });
        return track;
    }

    _weather(item, ctx, interval) {
        const box = new St.BoxLayout({x_expand: true, x_align: ctx.align, y_align: Clutter.ActorAlign.CENTER});
        this._vertical(box);
        const big = this._label(ctx, item, {size: item.size ?? 26, weight: '300'});
        const small = this._label(ctx, {}, {size: item.smallSize ?? 13, opacity: 0.75});
        big.text = '…';
        box.add_child(big);
        box.add_child(small);
        const loc = encodeURIComponent(item.location ?? '');
        const url = `https://wttr.in/${loc}?format=%c|%t|%C&lang=${item.lang ?? 'uk'}`;
        let busy = false;
        this._every(interval, () => {
            if (busy)
                return;
            busy = true;
            runAsync(['wget', '-qO-', '-T', '15', url], out => {
                busy = false;
                if (ctx.gen !== this._gen || !out || !out.includes('|'))
                    return; // keep the last known weather
                const [icon, temp, cond] = out.trim().split('|').map(x => x.trim());
                big.text = `${icon ?? ''} ${(temp ?? '').replace(/C$/, '')}`;
                small.text = capitalize(cond ?? '');
            });
        }, ctx.gen);
        return box;
    }

    // ----- positioning -----

    _monitorIndex(sel) {
        const lm = Main.layoutManager;
        const ms = lm.monitors;
        if (sel === 'largest') {
            let best = 0;
            ms.forEach((m, i) => {
                if (m.width * m.height > ms[best].width * ms[best].height)
                    best = i;
            });
            return best;
        }
        if (typeof sel === 'number' && sel >= 0 && sel < ms.length)
            return sel;
        return lm.primaryIndex;
    }

    // ----- dragging & remembered positions (one per screen layout) -----

    _layoutKey() {
        return Main.layoutManager.monitors.map(m => `${m.width}x${m.height}`).sort().join('+');
    }

    _readPositions() {
        try {
            const r = JSON.parse(readText(POS_PATH) || '{}');
            return r && typeof r === 'object' && !Array.isArray(r) ? r : {};
        } catch (e) {
            return {};
        }
    }

    _writePositions() {
        try {
            GLib.mkdir_with_parents(CONFIG_DIR, 0o755);
            GLib.file_set_contents(POS_PATH, JSON.stringify(this._positions, null, 2));
        } catch (e) {
            console.error(`[anchor-widgets] cannot save positions: ${e}`);
        }
    }

    // Stage position from actor x/y up the parent chain (unlike
    // get_transformed_position it does not wait for the next allocation).
    _absPosition(actor) {
        let [x, y] = [0, 0];
        for (let a = actor; a && a !== global.stage; a = a.get_parent()) {
            x += a.x;
            y += a.y;
        }
        return [x, y];
    }

    _parentOrigin(actor) {
        const parent = actor.get_parent();
        if (!parent || parent === Main.layoutManager._backgroundGroup)
            return [0, 0];
        return [parent.x, parent.y];
    }

    _makeDraggable(p) {
        const a = p.actor;
        a.reactive = true;
        a.connect('button-press-event', (actor, ev) => {
            if (ev.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_PROPAGATE;
            const [sx, sy] = ev.get_coords();
            const [ox, oy] = this._parentOrigin(a);
            p.drag = {sx, sy, ax: a.x + ox, ay: a.y + oy, moved: false, grab: global.stage.grab(a)};
            return Clutter.EVENT_STOP;
        });
        a.connect('motion-event', (actor, ev) => {
            if (!p.drag)
                return Clutter.EVENT_PROPAGATE;
            const [x, y] = ev.get_coords();
            this._dragTo(p, x, y);
            return Clutter.EVENT_STOP;
        });
        a.connect('button-release-event', () => {
            if (!p.drag)
                return Clutter.EVENT_PROPAGATE;
            this._dragEnd(p);
            return Clutter.EVENT_STOP;
        });
    }

    _dragTo(p, x, y) {
        const d = p.drag;
        const [dx, dy] = [x - d.sx, y - d.sy];
        if (!d.moved && Math.hypot(dx, dy) < 6)
            return;
        d.moved = true;
        p.actor.opacity = 225;
        d.x = Math.round(d.ax + dx);
        d.y = Math.round(d.ay + dy);
        const [ox, oy] = this._parentOrigin(p.actor);
        p.actor.set_position(d.x - ox, d.y - oy);
        this._syncClones();
    }

    _dragEnd(p) {
        const d = p.drag;
        p.drag = null;
        d.grab?.dismiss();
        p.actor.opacity = 255;
        if (!d.moved)
            return;
        const lm = Main.layoutManager;
        // the last position we set (the allocation may not have caught up yet)
        const [ax, ay] = [d.x, d.y];
        const [w, h] = [p.actor.width, p.actor.height];
        const cx = ax + w / 2, cy = ay + h / 2;
        let mi = lm.monitors.findIndex(m => cx >= m.x && cx < m.x + m.width && cy >= m.y && cy < m.y + m.height);
        if (mi < 0)
            mi = p.monitor ?? lm.primaryIndex;
        if (!lm.monitors[mi])
            mi = lm.primaryIndex;
        const m = lm.monitors[mi];
        if (!m)
            return;
        const wa = lm.getWorkAreaForMonitor(mi);
        const clamp = v => Math.min(1, Math.max(0, v));
        const key = this._layoutKey();
        if (!this._positions[key] || typeof this._positions[key] !== 'object')
            this._positions[key] = {};
        this._positions[key][p.index] = {
            mon: `${m.width}x${m.height}`, mx: m.x, my: m.y,
            fx: clamp(wa.width > w ? (ax - wa.x) / (wa.width - w) : 0),
            fy: clamp(wa.height > h ? (ay - wa.y) / (wa.height - h) : 0),
        };
        this._writePositions();
        this._queuePlace();
    }

    // Saved place for this panel in the current screen layout, if any.
    _savedPlace(p) {
        const sv = this._positions?.[this._layoutKey()]?.[p.index];
        if (!sv)
            return null;
        const ms = Main.layoutManager.monitors;
        let mi = ms.findIndex(m => `${m.width}x${m.height}` === sv.mon && m.x === sv.mx && m.y === sv.my);
        if (mi < 0)
            mi = ms.findIndex(m => `${m.width}x${m.height}` === sv.mon);
        return mi < 0 ? null : {mi, fx: sv.fx, fy: sv.fy};
    }

    // ----- desktop layer: live inside the desktop-icons window when there is one -----

    _isDesktopIconsWindow(w) {
        const title = w.get_title() ?? '';
        const cls = (w.get_wm_class() ?? '').toLowerCase();
        // DING names its windows "@!x,y;BDHF" first and "Desktop Icons N" later
        return title.startsWith('@!') || /^Desktop Icons \d+$/.test(title) ||
            cls.includes('rastersoft.ding') || cls === 'ding' ||
            w.get_window_type() === Meta.WindowType.DESKTOP;
    }

    _desktopActorFor(mi) {
        const m = Main.layoutManager.monitors[mi];
        if (!m || this._config.desktopLayer === false)
            return null;
        const [cx, cy] = [m.x + m.width / 2, m.y + m.height / 2];
        // not global.get_window_actors(): desktop-icons extensions hide their
        // own windows from that list
        for (const wa of global.window_group.get_children()) {
            if (!(wa instanceof Meta.WindowActor))
                continue;
            const w = wa.meta_window;
            if (!w || !this._isDesktopIconsWindow(w))
                continue;
            const r = w.get_frame_rect();
            if (cx >= r.x && cx < r.x + r.width && cy >= r.y && cy < r.y + r.height)
                return wa;
        }
        return null;
    }

    _reparent(p, mi) {
        const bg = Main.layoutManager._backgroundGroup;
        const want = this._desktopActorFor(mi) ?? bg;
        const cur = p.actor.get_parent();
        if (cur !== want) {
            cur?.remove_child(p.actor);
            want.add_child(p.actor);
            if (want !== bg)
                this._watchDesktopWindow(want.meta_window);
        } else if (want !== bg && want.get_last_child() !== p.actor) {
            want.set_child_above_sibling(p.actor, null);
        }
    }

    // Before the desktop-icons window goes away, move our panels back out of it.
    _watchDesktopWindow(w) {
        this._unmanageIds ??= [];
        if (this._unmanageIds.some(([ww]) => ww === w))
            return;
        const id = w.connect('unmanaging', () => {
            const bg = Main.layoutManager._backgroundGroup;
            const wa = w.get_compositor_private();
            for (const p of this._panels ?? []) {
                if (p.actor.get_parent() === wa) {
                    wa.remove_child(p.actor);
                    bg.add_child(p.actor);
                }
            }
            this._unmanageIds = this._unmanageIds.filter(([ww]) => ww !== w);
            this._queuePlace();
        });
        this._unmanageIds.push([w, id]);
    }

    // ----- keep desktop icons out from under the widgets -----
    // DING / gtk4-ding let other extensions reserve monitor margins for icons
    // only (windows are not affected). We reserve the thinnest strip that
    // covers each panel.

    _desktopIconsArea() {
        for (const uuid of ['ding@rastersoft.com', 'gtk4-ding@smedius.gitlab.com']) {
            const area = Main.extensionManager.lookup(uuid)?.stateObj?.DesktopIconsUsableArea;
            if (area?._extensionUUID === '130cbc66-235c-4bd6-8571-98d2d8bba5e2' && area.setMarginsForExtension)
                return area;
        }
        return null;
    }

    // With the patched Desktop Icons (ding-patch/apply.py) we hand it exact
    // rectangles: only the grid cells under a widget are taken.
    _writeReserved(rects) {
        const text = JSON.stringify(rects);
        if (text === this._reservedText)
            return;
        this._reservedText = text;
        try {
            GLib.mkdir_with_parents(CONFIG_DIR, 0o755);
            GLib.file_set_contents(RESERVED_PATH, text);
        } catch (e) {
            console.error(`[anchor-widgets] cannot write reserved.json: ${e}`);
        }
    }

    _updateIconMargins() {
        if (GLib.file_test(DING_PATCH_MARK, GLib.FileTest.EXISTS)) {
            const rects = [];
            if (this._config?.reserveIconSpace !== false) {
                for (const p of this._panels ?? []) {
                    if (!p.actor.mapped || p.drag)
                        continue;
                    const [ax, ay] = this._absPosition(p.actor);
                    rects.push({x: Math.round(ax) - 4, y: Math.round(ay) - 4,
                        width: Math.round(p.actor.width) + 8, height: Math.round(p.actor.height) + 8});
                }
            }
            this._writeReserved(rects);
            if (this._iconArea) {
                this._clearIconMargins(); // switched from strip margins to exact cells
            }
            return;
        }
        const area = this._desktopIconsArea();
        if (!area) {
            this._iconArea = null;
            return;
        }
        const lm = Main.layoutManager;
        const margins = {};
        if (this._config?.reserveIconSpace !== false) {
            for (const p of this._panels ?? []) {
                const m = lm.monitors[p.monitor ?? lm.primaryIndex];
                if (!m || !p.actor.mapped)
                    continue;
                const [ax, ay] = this._absPosition(p.actor);
                const [w, h] = [p.actor.width, p.actor.height];
                const gap = 8;
                const opts = {
                    right: m.x + m.width - ax + gap,
                    left: ax + w - m.x + gap,
                    top: ay + h - m.y + gap,
                    bottom: m.y + m.height - ay + gap,
                };
                const [side, size] = Object.entries(opts).sort((a, b) => a[1] - b[1])[0];
                const idx = lm.monitors.indexOf(m);
                margins[idx] ??= {top: 0, bottom: 0, left: 0, right: 0};
                margins[idx][side] = Math.max(margins[idx][side], Math.round(size));
            }
        }
        const key = JSON.stringify(margins);
        if (this._iconArea === area && this._iconMarginsKey === key)
            return;
        this._iconArea = area;
        this._iconMarginsKey = key;
        area.setMarginsForExtension(this.uuid, Object.keys(margins).length ? margins : null);
    }

    _clearIconMargins() {
        try {
            this._iconArea?.setMarginsForExtension(this.uuid, null);
        } catch (e) {
            // desktop icons already gone
        }
        this._iconArea = null;
        this._iconMarginsKey = null;
    }

    _queuePlace() {
        if (this._placeId || !this._panels)
            return;
        this._placeId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._placeId = 0;
            this._placeAll();
            return GLib.SOURCE_REMOVE;
        });
    }

    _placeAll() {
        const lm = Main.layoutManager;
        if (!lm.monitors.length || !this._panels)
            return;
        for (const p of this._panels) {
            if (p.drag)
                continue;
            const saved = this._savedPlace(p);
            const idx = saved?.mi ?? this._monitorIndex(p.cfg.monitor ?? this._config.monitor ?? 'primary');
            p.monitor = idx;
            const wa = lm.getWorkAreaForMonitor(idx);
            const [w, h] = [p.actor.width, p.actor.height];
            let x, y;
            if (saved) {
                x = wa.x + saved.fx * Math.max(0, wa.width - w);
                y = wa.y + saved.fy * Math.max(0, wa.height - h);
            } else {
                const ox = wa.width * Number(p.cfg.x ?? 2) / 100;
                const oy = wa.height * Number(p.cfg.y ?? 2) / 100;
                const a = p.anchor;
                if (a.endsWith('left'))
                    x = wa.x + ox;
                else if (a.endsWith('right'))
                    x = wa.x + wa.width - w - ox;
                else
                    x = wa.x + (wa.width - w) / 2 + ox;
                if (a.startsWith('top'))
                    y = wa.y + oy;
                else if (a.startsWith('bottom'))
                    y = wa.y + wa.height - h - oy;
                else
                    y = wa.y + (wa.height - h) / 2 + oy;
            }
            x = Math.round(Math.min(Math.max(x, wa.x), wa.x + Math.max(0, wa.width - w)));
            y = Math.round(Math.min(Math.max(y, wa.y), wa.y + Math.max(0, wa.height - h)));
            this._reparent(p, idx);
            const [ox, oy] = this._parentOrigin(p.actor);
            p.actor.set_position(x - ox, y - oy);
        }
        // child positions are final only after the next layout pass
        if (!this._postPlaceId) {
            this._postPlaceId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._postPlaceId = 0;
                this._syncClones();
                if (this._panels)
                    this._updateIconMargins();
                return GLib.SOURCE_REMOVE;
            });
        }
        this._syncClones();
    }

    // Keeps each glass card's blurred wallpaper copy aligned with the real one.
    _syncClones(refresh = false) {
        const lm = Main.layoutManager;
        for (const p of this._panels ?? []) {
            const mi = p.monitor ?? lm.primaryIndex;
            const m = lm.monitors[mi];
            const src = lm._bgManagers?.[mi]?.backgroundActor ?? null;
            for (const g of p.glasses ?? []) {
                let changed = refresh;
                if (g.clone.source !== src) {
                    g.clone.source = src;
                    changed = true;
                }
                if (m) {
                    const [ax, ay] = this._absPosition(g.actor);
                    const [cx, cy] = [Math.round(m.x - ax), Math.round(m.y - ay)];
                    if (g.clone.width !== m.width || g.clone.height !== m.height) {
                        g.clone.set_size(m.width, m.height);
                        changed = true;
                    }
                    if (g.clone.x !== cx || g.clone.y !== cy) {
                        g.clone.set_position(cx, cy);
                        changed = true;
                    }
                }
                g.corner?.setSize(g.actor.width, g.actor.height);
                if (changed)
                    g.blur.queue_repaint();
            }
        }
    }
}
