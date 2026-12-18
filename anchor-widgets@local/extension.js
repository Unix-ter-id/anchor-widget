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
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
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

// "rgba(255, 255, 255, 0.10)" / "#rrggbb" -> [r, g, b, a] in 0..1
function parseColor(c, fallback = [1, 1, 1, 0]) {
    if (typeof c !== 'string')
        return fallback;
    let m = /rgba?\(([^)]+)\)/.exec(c);
    if (m) {
        const v = m[1].split(',').map(x => parseFloat(x));
        return [v[0] / 255, v[1] / 255, v[2] / 255, v.length > 3 ? v[3] : 1];
    }
    m = /^#([0-9a-f]{6})$/i.exec(c.trim());
    if (m) {
        const n = parseInt(m[1], 16);
        return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255, 1];
    }
    return fallback;
}

// names under the round buttons unless a control says "label": false
function showName(c) {
    return c.label !== false;
}

function fmtTraffic(b) {
    if (b < 1024)
        return `${b} B`;
    const u = ['K', 'M', 'G', 'T'];
    let i = -1;
    do {
        b /= 1024;
        i++;
    } while (b >= 1024 && i < u.length - 1);
    return `${b < 10 ? b.toFixed(1) : Math.round(b)} ${u[i]}`;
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

// "312 / 512 GB" in Ukrainian units (decimal, like the box of the disk says)
function fmtUsedTotal(used, total) {
    const GB = '\u0413\u0411', TB = '\u0422\u0411';
    if (total >= 1e12) {
        const t = x => (x / 1e12).toFixed(x >= 1e13 ? 0 : 1).replace(/\.0$/, '');
        return used < 1e12 ? `${Math.round(used / 1e9)} ${GB} / ${t(total)} ${TB}` : `${t(used)} / ${t(total)} ${TB}`;
    }
    return `${Math.round(used / 1e9)} / ${Math.round(total / 1e9)} ${GB}`;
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

// Liquid glass: rounded mask + lens-like refraction near the edge,
// a bit more colour, and a specular rim that is brightest top-left.
const CORNER_DECL = `
uniform float radius;
uniform float width;
uniform float height;
uniform float edge;
uniform float strength;
uniform vec4 tintTop;
uniform vec4 tintBottom;
`;
const CORNER_CODE = `
vec2 size = vec2(width, height);
vec2 p = cogl_tex_coord_in[0].xy * size;
vec2 q = min(p, size - p);
float dEdge = (q.x < radius && q.y < radius) ? radius - length(vec2(radius) - q) : min(q.x, q.y);
float mask = clamp(dEdge + 0.5, 0.0, 1.0);
float t = clamp(1.0 - dEdge / edge, 0.0, 1.0);
vec2 dir = normalize(size * 0.5 - p + vec2(0.0001));
vec2 uv = clamp((p + dir * t * t * strength) / size, vec2(0.0), vec2(1.0));
vec4 col = texture2D(cogl_sampler0, uv);
float l = dot(col.rgb, vec3(0.299, 0.587, 0.114));
col.rgb = mix(vec3(l), col.rgb, 1.35) * 1.03;
vec2 n = normalize(p - size * 0.5 + vec2(0.0001));
float light = 0.75 + 0.25 * max(dot(n, normalize(vec2(-0.6, -0.8))), 0.0);
float rim = 1.0 - smoothstep(0.0, 1.4, dEdge);
col.rgb += (rim * light * 0.30 + t * t * 0.04) * col.a;
vec4 tint = mix(tintTop, tintBottom, clamp(p.y / size.y, 0.0, 1.0));
col.rgb = mix(col.rgb, tint.rgb, tint.a);
cogl_color_out = col * mask;
`;

const SNIPPET_HOOK = (Shell.SnippetHook ?? Cogl.SnippetHook)?.FRAGMENT;

const CornerEffect = GObject.registerClass(
class AnchorWidgetsCornerEffect extends Shell.GLSLEffect {
    _init(radius) {
        super._init();
        this._radius = radius;
        this._rLoc = this.get_uniform_location('radius');
        this._eLoc = this.get_uniform_location('edge');
        this._sLoc = this.get_uniform_location('strength');
        this._wLoc = this.get_uniform_location('width');
        this._hLoc = this.get_uniform_location('height');
        this._tLoc = this.get_uniform_location('tintTop');
        this._bLoc = this.get_uniform_location('tintBottom');
        this._tint = [[1, 1, 1, 0], [1, 1, 1, 0]];
    }

    // the card colour, drawn by the shader so it follows the same rounded shape
    setTint(top, bottom) {
        this._tint = [top, bottom];
    }

    vfunc_build_pipeline() {
        this.add_glsl_snippet(SNIPPET_HOOK, CORNER_DECL, CORNER_CODE, false);
    }

    setSize(w, h) {
        this.set_uniform_float(this._rLoc, 1, [this._radius]);
        this.set_uniform_float(this._eLoc, 1, [Math.min(22, Math.min(w, h) / 3)]);
        this.set_uniform_float(this._sLoc, 1, [5]); // gentle lens: strong values streak the edges
        this.set_uniform_float(this._wLoc, 1, [w]);
        this.set_uniform_float(this._hLoc, 1, [h]);
        this.set_uniform_float(this._tLoc, 4, this._tint[0]);
        this.set_uniform_float(this._bLoc, 4, this._tint[1]);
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
            disks.push({name: isVault ? vault.name ?? name : name, size, used, mounted: true, root: !!root, dev: d.name, model, vault: isVault, mp: main.mp});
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

function meminfo() {
    const m = {};
    for (const line of readText('/proc/meminfo').split('\n')) {
        const [k, v] = line.split(':');
        if (v)
            m[k.trim()] = parseInt(v, 10) * 1024; // bytes
    }
    return m;
}

function fmtGB(bytes) {
    return `${(bytes / 1073741824).toFixed(1)} GB`;
}

function fmtSpeed(bps) {
    if (bps >= 1048576)
        return `${(bps / 1048576).toFixed(1)} MB/s`;
    return `${Math.round(bps / 1024)} KB/s`;
}

function netTotals() {
    let rx = 0, tx = 0;
    const ifaces = [];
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
        ifaces.push(name);
    }
    const route = readText('/proc/net/route').split('\n').slice(1)
        .map(l => l.split(/\s+/)).find(f => f[1] === '00000000');
    return {rx, tx, iface: route?.[0] ?? ifaces[0] ?? '?'};
}

// All temperature sensors the kernel exposes: [{name, c}]
function allTemps() {
    const out = [];
    for (let i = 0; i < 32; i++) {
        const base = `/sys/class/hwmon/hwmon${i}`;
        if (!GLib.file_test(base, GLib.FileTest.IS_DIR))
            continue;
        const name = readText(`${base}/name`).trim();
        const t = parseInt(readText(`${base}/temp1_input`), 10);
        if (t > 0)
            out.push({name, c: Math.round(t / 1000)});
    }
    return out;
}

const SENSOR_NAMES = {k10temp: 'CPU', zenpower: 'CPU', coretemp: 'CPU', cpu_thermal: 'CPU',
    acpitz: 'ACPI', nvme: 'SSD', amdgpu: 'GPU', nouveau: 'GPU', iwlwifi_1: 'Wi-Fi'};

// Kali/Vitals-style top bar: one clearly labelled item per value, each with
// a menu of details. Click a value to see more.
class TopBarMonitor {
    constructor(cfg) {
        this._cfg = cfg ?? {};
        const items = this._cfg.items ?? ['cpu', 'ram', 'down', 'up', 'temp'];
        this._cpu = new CpuSource();
        this._cpu.read();
        this._netPrev = null;
        this._tempPath = this._cfg.tempPath ?? findCpuTempPath();
        this._buttons = [];
        this._vals = {};
        this._details = {};

        const make = (key, tag, minWidth, detailRows) => {
            const btn = new PanelMenu.Button(0.0, `anchor-widgets-${key}`, false);
            // each value in its own small frame (pill), so it reads at a glance
            const box = new St.BoxLayout({
                y_align: Clutter.ActorAlign.CENTER,
                style: 'spacing: 5px; padding: 1px 8px; border-radius: 9px; ' +
                    'background-color: rgba(255, 255, 255, 0.09); border: 1px solid rgba(255, 255, 255, 0.14);',
            });
            btn._awKey = key;
            // no big theme highlight behind the pill (it could stay stuck on several pills);
            // the pill itself brightens a little while the pointer is on it or its menu is open
            btn.add_style_class_name('anchor-widgets-pill');
            const pillStyle = lit => 'spacing: 5px; padding: 1px 8px; border-radius: 9px; ' +
                `background-color: rgba(255, 255, 255, ${lit ? 0.20 : 0.09}); border: 1px solid rgba(255, 255, 255, ${lit ? 0.26 : 0.14});`;
            const sync = () => box.set_style(pillStyle(btn.hover || btn.menu?.isOpen));
            btn.connect('notify::hover', sync);
            btn.menu?.connect?.('open-state-changed', sync);
            box.add_child(new St.Label({
                text: tag, y_align: Clutter.ActorAlign.CENTER,
                style: 'font-weight: bold; font-size: 0.8em; opacity: 0.75;',
            }));
            const val = new St.Label({
                y_align: Clutter.ActorAlign.CENTER,
                style: `font-feature-settings: "tnum"; min-width: ${minWidth}px; text-align: right;`,
            });
            box.add_child(val);
            btn.add_child(box);
            this._vals[key] = val;
            this._details[key] = {};
            for (const [rk, title] of detailRows) {
                const mi = new PopupMenu.PopupMenuItem('', {reactive: false});
                mi.label.set_style('font-feature-settings: "tnum";');
                this._details[key][rk] = {item: mi, title};
                btn.menu.addMenuItem(mi);
            }
            btn.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            btn.menu.addAction('System Monitor', () => {
                const app = Shell.AppSystem.get_default().lookup_app('org.gnome.SystemMonitor.desktop') ??
                    Shell.AppSystem.get_default().lookup_app('gnome-system-monitor.desktop');
                if (app)
                    app.activate();
                else
                    runAsync(['gnome-system-monitor'], () => {});
            });
            btn.menu.connect('open-state-changed', (m, open) => {
                if (open)
                    this._update();
            });
            this._buttons.push(btn);
        };

        for (const it of items) {
            if (it === 'cpu')
                make('cpu', 'CPU', 34, [['use', 'Load'], ['load', 'Load average'], ['cores', 'Cores'], ['freq', 'Frequency']]);
            else if (it === 'ram')
                make('ram', 'RAM', 34, [['used', 'Used'], ['avail', 'Available'], ['total', 'Total'], ['swap', 'Swap']]);
            else if (it === 'down')
                make('down', '↓', 62, [['now', 'Download now'], ['total', 'Downloaded since boot'], ['iface', 'Interface']]);
            else if (it === 'up')
                make('up', '↑', 62, [['now', 'Upload now'], ['total', 'Uploaded since boot'], ['iface', 'Interface']]);
            else if (it === 'temp' && this._tempPath)
                make('temp', 'TEMP', 36, [['sensors', 'Sensors']]);
        }

        const pos = this._cfg.position ?? 'right';
        this._update();
        // reverse so the items keep the configured order
        for (const b of [...this._buttons].reverse())
            Main.panel.addToStatusArea(`anchor-widgets-${b._awKey}`, b, this._cfg.index ?? 0, pos);
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT_IDLE, Math.max(1, this._cfg.interval ?? 2), () => {
            this._update();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _set(key, row, text) {
        const d = this._details[key]?.[row];
        if (d)
            d.item.label.text = `${d.title}:  ${text}`;
    }

    _update() {
        const V = this._vals;
        const cpu = parseInt(this._cpu.read(), 10) || 0;
        if (V.cpu) {
            V.cpu.text = `${cpu}%`;
            this._set('cpu', 'use', `${cpu}%`);
            const la = readText('/proc/loadavg').split(' ').slice(0, 3).join('  ');
            this._set('cpu', 'load', la || '?');
            const mhz = readText('/proc/cpuinfo').split('\n').filter(l => l.startsWith('cpu MHz'))
                .map(l => parseFloat(l.split(':')[1]));
            this._set('cpu', 'cores', `${mhz.length || GLib.get_num_processors()}`);
            this._set('cpu', 'freq', mhz.length ? `${(mhz.reduce((a, b) => a + b, 0) / mhz.length / 1000).toFixed(2)} GHz` : '?');
        }
        if (V.ram) {
            const m = meminfo();
            if (m.MemTotal) {
                const used = m.MemTotal - (m.MemAvailable ?? m.MemFree);
                V.ram.text = `${Math.round(100 * used / m.MemTotal)}%`;
                this._set('ram', 'used', `${fmtGB(used)}  (${Math.round(100 * used / m.MemTotal)}%)`);
                this._set('ram', 'avail', fmtGB(m.MemAvailable ?? m.MemFree));
                this._set('ram', 'total', fmtGB(m.MemTotal));
                this._set('ram', 'swap', m.SwapTotal ? `${fmtGB(m.SwapTotal - m.SwapFree)} / ${fmtGB(m.SwapTotal)}` : 'off');
            }
        }
        const n = netTotals();
        const now = GLib.get_monotonic_time() / 1e6;
        let down = 0, up = 0;
        if (this._netPrev && now > this._netPrev.t) {
            down = Math.max(0, n.rx - this._netPrev.rx) / (now - this._netPrev.t);
            up = Math.max(0, n.tx - this._netPrev.tx) / (now - this._netPrev.t);
        }
        this._netPrev = {...n, t: now};
        if (V.down) {
            V.down.text = fmtSpeed(down);
            this._set('down', 'now', fmtSpeed(down));
            this._set('down', 'total', fmtGB(n.rx));
            this._set('down', 'iface', n.iface);
        }
        if (V.up) {
            V.up.text = fmtSpeed(up);
            this._set('up', 'now', fmtSpeed(up));
            this._set('up', 'total', fmtGB(n.tx));
            this._set('up', 'iface', n.iface);
        }
        if (V.temp && this._tempPath) {
            const t = parseInt(readText(this._tempPath), 10);
            if (t > 0) {
                const c = Math.round(t / 1000);
                V.temp.text = `${c}°C`;
                V.temp.set_style(`font-feature-settings: "tnum"; min-width: 36px; text-align: right;${c >= 85 ? ' color: #ff6b57;' : c >= 70 ? ' color: #ffc04d;' : ''}`);
            }
            const list = allTemps().map(x => `${SENSOR_NAMES[x.name] ?? x.name} ${x.c}°C`).join('   ');
            this._set('temp', 'sensors', list || '?');
        }
    }

    destroy() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
        for (const b of this._buttons)
            b.destroy();
        this._buttons = [];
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
        this._enableAltF4();
        this._enableSwipe();
        // the app grid / overview zooms and dims the wallpaper: once it closes, the glass
        // is drawn again from the real wallpaper (otherwise it can keep a stale, shifted frame)
        this._ovIds = ['hidden', 'shown'].map(sig => Main.overview.connect(sig, () => this._refreshGlass()));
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
        this._restoreShadow();
        this._dropSharedBlur();
        for (const id of this._ovIds ?? [])
            Main.overview.disconnect(id);
        this._ovIds = null;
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
        this._disableAltF4();
        this._disableSwipe();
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

    // ----- Alt+F4 like on Windows -----
    // In a window: close it. On the desktop (no window, or the desktop-icons
    // window focused): open the power-off dialog.

    _enableAltF4() {
        try {
            this._settings = this.getSettings();
            const wm = new Gio.Settings({schema_id: 'org.gnome.desktop.wm.keybindings'});
            // mutter would otherwise close the desktop-icons window itself;
            // disable() always gives <Alt>F4 back to the normal close action
            const close = wm.get_strv('close');
            if (close.includes('<Alt>F4'))
                wm.set_strv('close', close.filter(k => k !== '<Alt>F4'));
            this._wmKeys = wm;
            Main.wm.addKeybinding('close-or-power-off', this._settings, Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL, () => this._closeOrPowerOff());
            this._altF4 = true;
        } catch (e) {
            console.error(`[anchor-widgets] Alt+F4: ${e}`);
        }
    }

    _disableAltF4() {
        if (this._altF4)
            Main.wm.removeKeybinding('close-or-power-off');
        this._altF4 = false;
        if (this._wmKeys) {
            const now = this._wmKeys.get_strv('close');
            if (!now.includes('<Alt>F4'))
                this._wmKeys.set_strv('close', [...now, '<Alt>F4']);
        }
        this._wmKeys = null;
        this._settings = null;
    }

    _closeOrPowerOff() {
        const w = global.display.focus_window;
        const closable = w && !this._isDesktopIconsWindow(w) &&
            w.get_window_type() !== Meta.WindowType.DESKTOP && w.can_close();
        if (closable) {
            w.delete(global.get_current_time());
            return;
        }
        runAsync(['gnome-session-quit', '--power-off'], () => {});
    }

    // ----- 4/5-finger swipe: down = show desktop, up = bring windows back -----

    _enableSwipe() {
        this._swipe = null;
        this._hidden = [];
        this._swipeId = global.stage.connect('captured-event', (stage, ev) => {
            if (ev.type() !== Clutter.EventType.TOUCHPAD_SWIPE)
                return Clutter.EVENT_PROPAGATE;
            if (ev.get_touchpad_gesture_finger_count() < 4)
                return Clutter.EVENT_PROPAGATE; // 3-finger GNOME gestures stay as they are
            if (Main.overview.visible || Main.modalCount > 0)
                return Clutter.EVENT_PROPAGATE;
            const phase = ev.get_gesture_phase();
            if (phase === Clutter.TouchpadGesturePhase.BEGIN) {
                this._swipe = {dx: 0, dy: 0};
            } else if (phase === Clutter.TouchpadGesturePhase.UPDATE && this._swipe) {
                const [dx, dy] = ev.get_gesture_motion_delta_unaccelerated();
                this._swipe.dx += dx;
                this._swipe.dy += dy;
            } else if (phase === Clutter.TouchpadGesturePhase.END && this._swipe) {
                this._swipeDone(this._swipe.dx, this._swipe.dy);
                this._swipe = null;
            } else {
                this._swipe = null; // cancelled
            }
            return Clutter.EVENT_STOP;
        });
    }

    _disableSwipe() {
        if (this._swipeId)
            global.stage.disconnect(this._swipeId);
        this._swipeId = 0;
        this._swipe = null;
        this._hidden = [];
    }

    _swipeDone(dx, dy) {
        if (Math.abs(dy) < 60 || Math.abs(dy) < Math.abs(dx))
            return;
        const ws = global.workspace_manager.get_active_workspace();
        if (dy > 0) {
            // down: minimize every normal window on this workspace
            const wins = ws.list_windows().filter(w => !w.minimized && !w.skip_taskbar &&
                !this._isDesktopIconsWindow(w) &&
                [Meta.WindowType.NORMAL, Meta.WindowType.DIALOG, Meta.WindowType.MODAL_DIALOG]
                    .includes(w.get_window_type()));
            if (!wins.length)
                return;
            this._hidden = wins;
            wins.forEach(w => w.minimize());
        } else {
            // up: bring back what the last swipe down hid
            const t = global.get_current_time();
            this._hidden.filter(w => w.get_workspace?.() && w.minimized).forEach(w => w.unminimize());
            this._hidden.at(-1)?.activate?.(t);
            this._hidden = [];
        }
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

    // Text in the top bar and in the widgets is never selectable, and a stray selection is cleared.
    _noSelect() {
        const walk = a => {
            if (a instanceof Clutter.Text) {
                if (a.selectable)
                    a.selectable = false;
                if (a.get_selection_bound?.() !== -1 && a.get_selection_bound?.() !== a.get_cursor_position?.())
                    a.set_selection(-1, -1);
            }
            for (const c of a.get_children())
                walk(c);
        };
        try {
            walk(Main.panel);
            for (const p of this._panels ?? [])
                if (!p.dead)
                    walk(p.actor);
        } catch (e) {
            console.error(`[anchor-widgets] noSelect: ${e}`);
        }
    }

    // Text shadows in the top bar are switched off: some GNOME versions paint them as
    // solid light boxes behind changing numbers and the clock. Put back on disable.
    _noShadow() {
        this._shadowed ??= new Map();
        const walk = a => {
            if (a instanceof St.Label && !this._shadowed.has(a)) {
                this._shadowed.set(a, a.get_style());
                a.set_style(`${a.get_style() ?? ''} text-shadow: none;`);
                a.connect('destroy', () => this._shadowed?.delete(a));
            }
            for (const c of a.get_children())
                walk(c);
        };
        try {
            walk(Main.panel);
        } catch (e) {
            console.error(`[anchor-widgets] noShadow: ${e}`);
        }
    }

    _restoreShadow() {
        for (const [a, style] of this._shadowed ?? []) {
            try {
                a.set_style(style);
            } catch (e) {
                // gone
            }
        }
        this._shadowed = null;
    }

    // Scripts (vault, file server) touch $XDG_RUNTIME_DIR/anchor-widgets/poke after
    // they change something, so a hotkey shows up in the widget at once, not at the next poll.
    _onPoke(fn) {
        (this._pokers ??= []).push(fn);
        if (this._pokeMon)
            return;
        try {
            const dir = Gio.File.new_for_path(`${GLib.get_user_runtime_dir()}/anchor-widgets`);
            try {
                dir.make_directory_with_parents(null);
            } catch (e) {
                // already there
            }
            this._pokeMon = dir.get_child('poke').monitor_file(Gio.FileMonitorFlags.NONE, null);
            this._pokeMon.set_rate_limit(100);
            this._pokeMon.connect('changed', (m, f, o, ev) => {
                if (ev !== Gio.FileMonitorEvent.CHANGES_DONE_HINT && ev !== Gio.FileMonitorEvent.CREATED &&
                    ev !== Gio.FileMonitorEvent.ATTRIBUTE_CHANGED)
                    return;
                for (const h of [...(this._pokers ?? [])]) {
                    try {
                        h();
                    } catch (e) {
                        console.error(`[anchor-widgets] poke: ${e}`);
                    }
                }
            });
        } catch (e) {
            console.error(`[anchor-widgets] poke monitor: ${e}`);
        }
    }

    _clear() {
        this._gen++;
        this._pokers = [];
        this._pokeMon?.cancel();
        this._pokeMon = null;
        for (const id of this._timers ?? [])
            GLib.source_remove(id);
        this._timers = [];
        for (const p of this._panels ?? []) {
            p.drag?.grab?.dismiss();
            p.drag = null;
            p.actor.destroy();
        }
        this._panels = [];
        this._syncRetry = false;
        this._syncRetries = 0;
        this._dropSharedBlur(); // blur settings may have changed; made again on the next sync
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
                // one big glass frame around everything; "frameStyle" tunes it
                const fs = {...(pcfg.frameStyle ?? {})};
                const pad = Number(fs.padding ?? 14);
                // concentric corners: outer radius = inner radius + the gap between them
                fs.radius = Number(s.radius ?? (glass ? 28 : 18)) + pad;
                ctx.inFrame = true;
                const g = this._glassCard(ctx, s, pcfg.width, {padding: pad, spacing: pcfg.gap ?? 12, ...fs});
                outer = g.actor;
                content = g.content;
                if (pcfg.direction === 'row') {
                    if ('orientation' in content)
                        content.orientation = Clutter.Orientation.HORIZONTAL;
                    else
                        content.vertical = false;
                }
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
            // watchdog: if anything outside us destroys a panel (the desktop-icons
            // window going away with it inside, a shell hiccup), build everything again
            outer.connect('destroy', () => {
                panel.dead = true;
                if (gen !== this._gen)
                    return; // our own clean-up
                // forget it at once: nothing may touch a destroyed actor (that can crash the shell)
                const i = this._panels?.indexOf(panel) ?? -1;
                if (i >= 0)
                    this._panels.splice(i, 1);
                // a new generation stops every timer that still points at the destroyed widgets
                const next = ++this._gen;
                this._once(400, () => {
                    if (next === this._gen)
                        this._load();
                });
            });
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
            this._noSelect();
            this._noShadow();
            // a panel that fell out of the stage (its parent went away) goes back to the wallpaper layer
            const bg = Main.layoutManager._backgroundGroup;
            for (const p of this._panels.filter(x => !x.dead)) {
                if (!p.dead && !p.actor.get_stage()) {
                    p.actor.get_parent()?.remove_child(p.actor);
                    bg.add_child(p.actor);
                }
            }
            // only re-blur when something changed (a forced refresh here made the glass blink)
            this._queuePlace();
            return GLib.SOURCE_CONTINUE;
        });
        this._timers.push(id);
        this._queuePlace();
        // right after (re)enable the wallpaper copy may not be ready yet: refresh a few times
        for (const ms of [800, 2500, 6000])
            this._once(ms, () => this._syncClones(true));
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
                // shows its piece of the monitor's one shared blurred wallpaper (see _sharedBlur)
                const clone = new Clutter.Clone();
                this._blurCfg = {radius: Number(s.blurRadius ?? 36), brightness: Number(s.blurBrightness ?? 0.85)};
                const blur = null;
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
        const cs = {...s, ...cardStyle};
        if (g.corner) {
            const light = cs.tint === 'light';
            g.corner.setTint(
                parseColor(cs.tintTop ?? (light ? 'rgba(255, 255, 255, 0.22)' : 'rgba(255, 255, 255, 0.10)')),
                parseColor(cs.tintBottom ?? (light ? 'rgba(255, 255, 255, 0.10)' : 'rgba(10, 10, 20, 0.10)')));
            cs._shaderTint = true;
        }
        content.set_style(this._cardStyle(cs, glass, radius, width));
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
        if (s._shaderTint) // colour and shape come from the shader; CSS only lays out
            return css({...base, 'border': s.border});
        return css({
            ...base,
            'background-gradient-direction': 'vertical',
            'background-gradient-start': s.tintTop ?? (light ? 'rgba(255, 255, 255, 0.22)' : 'rgba(255, 255, 255, 0.10)'),
            'background-gradient-end': s.tintBottom ?? (light ? 'rgba(255, 255, 255, 0.10)' : 'rgba(10, 10, 20, 0.10)'),
            'border': s.border,
            'box-shadow': s.shadow ?? (s._inner ? '0 3px 10px rgba(0, 0, 0, 0.16)' : '0 10px 30px rgba(0, 0, 0, 0.28)'),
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
        const actor = this._makeItemInner(item, ctx);
        if (item?.type === 'disk' && !item.expand) {
            actor.y_expand = false; // stays compact; set explicitly so it does not inherit "expand" from inside
            actor.y_align = Clutter.ActorAlign.END;
        }
        if (item?.expand) {
            actor.y_expand = true; // take the free height in a column
            if (item.center)
                actor._awCenter?.(); // content in the middle of it
        }
        const spec = this._actionFor(item);
        if (spec)
            this._setAction(actor, () => this._launch(spec));
        return actor;
    }

    // What a tap on an item opens. Config: "action": "calendar" | "clocks" |
    // "weather" | "power" | "files" | "monitor" | ["app.desktop", "command", ...] | false
    _actionFor(item) {
        if (!item || typeof item !== 'object' || item.action === false || item.card)
            return null;
        const named = {
            clocks: ['org.gnome.clocks.desktop', 'gnome-clocks'],
            weather: ['org.gnome.Weather.desktop', 'gnome-weather'],
            calendar: ['org.gnome.Calendar.desktop', 'gnome-calendar'],
            power: ['gnome-power-panel.desktop', 'gnome-control-center power'],
            files: ['org.gnome.Nautilus.desktop', 'nautilus'],
            monitor: ['org.gnome.SystemMonitor.desktop', 'gnome-system-monitor.desktop', 'gnome-system-monitor'],
        };
        const byType = {clock: 'clocks', weather: 'weather', calendar: 'calendar', battery: 'power'};
        const a = item.action ?? byType[item.type];
        if (!a)
            return null;
        if (Array.isArray(a))
            return a;
        return named[a] ?? [String(a)];
    }

    // First thing in the list that exists: an installed app (.desktop) or a command.
    _launch(spec) {
        const apps = Shell.AppSystem.get_default();
        for (const s of spec) {
            if (s.endsWith('.desktop')) {
                const app = apps.lookup_app(s);
                if (app) {
                    app.activate();
                    return;
                }
                continue;
            }
            const prog = s.split(/\s+/)[0];
            if (GLib.find_program_in_path(prog)) {
                runAsync(['bash', '-c', s], () => {});
                return;
            }
        }
        Main.notify('Anchor Widgets', `Not installed: ${spec.find(x => !x.endsWith('.desktop')) ?? spec[0]}`);
    }

    // Tappable actor: pointer cursor on hover; the tap itself is dispatched
    // from the panel's release handler (see _makeDraggable), so dragging still works.
    _setAction(actor, fn) {
        actor._awAction = fn;
        actor.reactive = true;
        actor.track_hover = true;
        actor.connect('notify::hover', () => {
            try {
                global.display.set_cursor(actor.hover ? Meta.Cursor.POINTING_HAND : Meta.Cursor.DEFAULT);
            } catch (e) {
                // cursor API differs between GNOME versions; purely cosmetic
            }
            actor.opacity = actor.hover ? 225 : 255;
        });
        actor.connect('destroy', () => {
            if (actor.hover) {
                try {
                    global.display.set_cursor(Meta.Cursor.DEFAULT);
                } catch (e) {}
            }
        });
    }

    _makeItemInner(item, ctx) {
        if (!item || typeof item !== 'object')
            return new St.Widget();
        if (item.card) {
            const g = this._glassCard(ctx, ctx.s, item.width, {...(item.style ?? {}), ...(ctx.inFrame ? {_inner: true} : {})});
            const inner = {...item, card: false, expand: false};
            const child = this._makeItemInner(inner, ctx);
            g.content.add_child(child);
            g.actor._awCenter = () => {
                child.y_expand = true;
                child.y_align = Clutter.ActorAlign.CENTER;
            };
            const spec = this._actionFor(inner);
            if (spec)
                this._setAction(g.actor, () => this._launch(spec));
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
            // "fill": false -> only as wide as its content (a side column)
            const col = new St.BoxLayout({x_expand: item.fill !== false, style: `spacing: ${item.spacing ?? 10}px;`});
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
        case 'controls':
            return this._controls(item, ctx, Number(item.interval ?? 3));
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
        // a row of rings, like the battery ones: fill = used space
        const vertical = item.direction === 'column';
        const box = new St.BoxLayout({x_expand: true, x_align: Clutter.ActorAlign.CENTER,
            style: `spacing: ${item.spacing ?? (vertical ? 14 : 22)}px;`});
        if (vertical)
            this._vertical(box);
        const names = item.names ?? {};
        const size = item.size ?? 13;
        const ring = Number(item.ring ?? 54);
        let busy = false;

        let lastKey = null;
        const draw = disks => {
            // rebuild only when something visible changed (no flicker, no relayout)
            const key = JSON.stringify(disks.map(d => [d.name, d.mounted,
                Math.round(100 * d.used / (d.size || 1)), Math.round(d.used / 1e9), d.status]));
            if (key === lastKey)
                return;
            lastKey = null;
            box.destroy_all_children();
            if (!disks.length) {
                const l = this._label(ctx, item);
                l.text = '\u2014';
                box.add_child(l);
                return;
            }
            for (const [di, d] of disks.slice(0, item.max ?? 4).entries()) {
                // "showSize": {"<disk name or 1, 2, ... from the left>": GB} shows that total instead of the real one (display only)
                const want = Number(item.showSize?.[d.name] ?? item.showSize?.[String(di + 1)]);
                const shown = want > 0 ? want * 1e9 : d.size;
                const pct = d.mounted && shown ? Math.min(100, Math.round(100 * d.used / shown)) : 0;
                const st = d.status ?? {};
                const bad = st.warning || st.failing || (st.health !== undefined && st.health < 20) ||
                    (st.tempC !== undefined && st.tempC >= 70);
                const rgb = bad || pct >= 90 ? [1.0, 0.27, 0.23] : pct >= 75 ? [1.0, 0.75, 0.3] : [1, 1, 1];
                let icons = ['drive-harddisk-solidstate-symbolic', 'drive-harddisk-symbolic'];
                let sub = d.mounted ? fmtUsedTotal(d.used, shown) : names.unmounted ?? 'off';
                let inner = d.mounted ? `${pct}%` : null;
                if (d.vault) {
                    icons = d.mounted ? ['changes-allow-symbolic'] : ['changes-prevent-symbolic'];
                    if (!d.mounted)
                        sub = names.locked ?? 'locked';
                }
                if (bad)
                    sub = `\u26a0 ${sub}`;
                const cell = this._ring(ctx, {pct, rgb, icons, label: d.name, sub, inner, ring, size});
                const vaultCmd = d.vault && item.vault?.command;
                if (vaultCmd) {
                    // the switch toggles; tapping the ring unlocks a locked vault
                    // (password or fingerprint) or opens an open one in Files
                    if (item.vault.switch === true)
                        cell.add_child(this._vaultSwitch(d.mounted, item, ctx, () => refreshSoon()));
                    if (d.mounted && d.mp)
                        this._setAction(cell, () => this._launch([`xdg-open ${GLib.shell_quote(d.mp)}`]));
                    else
                        this._setAction(cell, () => runAsync(['bash', '-c', item.vault.command], () => {
                            if (ctx.gen === this._gen)
                                refreshSoon();
                        }));
                } else if (d.mounted && d.mp) {
                    this._setAction(cell, () => this._launch([`xdg-open ${GLib.shell_quote(d.mp)}`]));
                }
                box.add_child(cell);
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
        this._onPoke(() => {
            refresh();
            refreshSoon();
        });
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

    // Adds up the bytes of every file-server (port 445) connection since the server was switched on.
    _smbCount(out) {
        const st = this._smbStats ??= {rx: 0, tx: 0, seen: {}};
        const lines = out.split('\n');
        const now = {};
        let key = null;
        for (const line of lines) {
            if (!line.trim())
                continue;
            if (!/^\s/.test(line) && !/bytes_/.test(line)) {
                const parts = line.trim().split(/\s+/);
                key = parts.slice(-2).join(' ');
                continue;
            }
            if (!key)
                continue;
            const sent = Number(/bytes_sent:(\d+)/.exec(line)?.[1] ?? /bytes_acked:(\d+)/.exec(line)?.[1] ?? 0);
            const recv = Number(/bytes_received:(\d+)/.exec(line)?.[1] ?? 0);
            now[key] = {tx: sent, rx: recv};
            const prev = st.seen[key] ?? {tx: 0, rx: 0};
            st.tx += Math.max(0, sent - prev.tx);
            st.rx += Math.max(0, recv - prev.rx);
            key = null;
        }
        st.seen = now;
    }

    // ----- external monitor on/off (Mutter DisplayConfig, inside the shell: no extra process) -----
    _monCall(method, params, cb) {
        Gio.DBus.session.call('org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
            'org.gnome.Mutter.DisplayConfig', method, params, null, Gio.DBusCallFlags.NONE, 5000, null, (c, res) => {
                let v = null;
                try {
                    v = c.call_finish(res).recursiveUnpack();
                } catch (e) {
                    console.error(`[anchor-widgets] ${method}: ${e}`);
                }
                cb(v);
            });
    }

    // -> {serial, mons: [{conn, builtin, area, modes, cur, pref, prefScale}], logical, layout, int, ext, on}
    _monState(cb) {
        this._monCall('GetCurrentState', null, v => {
            if (!v)
                return cb(null);
            const [serial, monitors, logical, props] = v;
            const mons = monitors.map(([spec, modes, p]) => {
                const cur = modes.find(m => m[6]?.['is-current']);
                const pref = modes.find(m => m[6]?.['is-preferred']) ?? modes[0];
                const m = cur ?? pref;
                return {conn: spec[0], builtin: !!p['is-builtin'], modes, cur, pref,
                    prefScale: pref?.[4] ?? 1, area: m ? m[1] * m[2] : 0};
            });
            // the laptop screen: the built-in one, or (no flag, e.g. a VM) the smallest
            let int = mons.find(m => m.builtin);
            if (!int && mons.length)
                int = [...mons].sort((a, b) => a.area - b.area)[0];
            const ext = mons.filter(m => m !== int);
            const used = new Set(logical.flatMap(l => l[5].map(sp => sp[0])));
            cb({serial, mons, logical, layout: props?.['layout-mode'] ?? 2, int, ext: ext.length > 0,
                on: ext.some(m => used.has(m.conn))});
        });
    }

    _monApply(st, logicals, cb) {
        const arg = new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})', [st.serial, 1,
            logicals.map(l => [Math.round(l.x), Math.round(l.y), l.scale, l.transform ?? 0, !!l.primary,
                l.mons.map(([conn, mode]) => [conn, mode, {}])]), {}]);
        this._monCall('ApplyMonitorsConfig', arg, res => cb(res !== null));
    }

    // Turns the external screen on/off and checks that it really happened; retries twice
    // (GNOME refuses a change made with a stale state, e.g. while a monitor is waking up).
    _monSet(wantOn, cb, attempt = 0) {
        const gen = this._gen;
        this._monState(st => {
            if (!st?.int || !st.ext || st.on === wantOn)
                return cb();
            this._monToggle(ok => {
                this._once(1200, () => this._monState(after => {
                    if (after && after.on === wantOn)
                        return cb();
                    if (attempt < 2 && gen === this._gen) {
                        console.log(`[anchor-widgets] monitor: retry ${attempt + 1}`);
                        return this._monSet(wantOn, cb, attempt + 1);
                    }
                    if (!ok || after?.on !== wantOn)
                        Main.notify('Monitor', 'The screen did not switch. Details: journalctl --user -b | grep anchor-widgets');
                    cb();
                }));
            }, true);
        });
    }

    _monToggle(cb, quiet = false) {
        this._monState(st => {
            if (!st?.int || !st.ext)
                return cb(true);
            const file = Gio.File.new_for_path(`${GLib.get_user_cache_dir()}/anchor-widgets/monitors.json`);
            const key = st.mons.map(m => m.conn).sort().join('+');
            const curOf = conn => st.mons.find(m => m.conn === conn)?.cur?.[0];
            if (st.on) {
                // remember this layout, then keep only the laptop screen
                const saved = st.logical.map(l => ({x: l[0], y: l[1], scale: l[2], transform: l[3], primary: l[4],
                    mons: l[5].map(sp => [sp[0], curOf(sp[0])]).filter(x => x[1])}));
                let all = {};
                try {
                    all = JSON.parse(new TextDecoder().decode(file.load_contents(null)[1]));
                } catch (e) {
                    // first time
                }
                all[key] = saved;
                try {
                    file.get_parent().make_directory_with_parents(null);
                } catch (e) {
                    // exists
                }
                file.replace_contents(new TextEncoder().encode(JSON.stringify(all)), null, false,
                    Gio.FileCreateFlags.REPLACE_DESTINATION, null);
                const il = st.logical.find(l => l[5].some(sp => sp[0] === st.int.conn));
                const mode = st.int.cur?.[0] ?? st.int.pref?.[0];
                this._monApply(st, [{x: 0, y: 0, scale: il?.[2] ?? st.int.prefScale, transform: il?.[3] ?? 0,
                    primary: true, mons: [[st.int.conn, mode]]}], cb);
                return;
            }
            // turn on: the remembered layout if it still fits, else external to the right of the laptop
            let saved = null;
            try {
                saved = JSON.parse(new TextDecoder().decode(file.load_contents(null)[1]))[key];
            } catch (e) {
                // nothing saved
            }
            const modeOk = (conn, id) => st.mons.find(m => m.conn === conn)?.modes.some(md => md[0] === id);
            // external screens: their own resolution at the wanted refresh rate (default 120 Hz),
            // not the "preferred" mode, which is often only 60 Hz
            const hz = Number(this._monHz ?? 120);
            const best = m => {
                const same = m.modes.filter(md => md[1] === m.pref[1] && md[2] === m.pref[2]);
                const fit = same.filter(md => md[3] <= hz + 1).sort((a, b) => b[3] - a[3]);
                return (fit[0] ?? same.sort((a, b) => a[3] - b[3])[0] ?? m.pref)[0];
            };
            if (saved?.length && saved.every(l => l.mons.length && l.mons.every(([c, id]) => modeOk(c, id))) &&
                saved.some(l => l.mons.some(([c]) => c !== st.int.conn))) {
                for (const l of saved) {
                    l.mons = l.mons.map(([conn, id]) => {
                        const m = st.mons.find(x => x.conn === conn);
                        return [conn, m && m !== st.int ? best(m) : id];
                    });
                }
                this._monApply(st, saved, cb);
                return;
            }
            const il = st.logical.find(l => l[5].some(sp => sp[0] === st.int.conn));
            const iScale = il?.[2] ?? st.int.prefScale;
            const im = st.int.cur ?? st.int.pref;
            let x = st.layout === 1 ? Math.round(im[1] / iScale) : im[1];
            const out = [{x: 0, y: 0, scale: iScale, transform: il?.[3] ?? 0, primary: false, mons: [[st.int.conn, im[0]]]}];
            st.mons.filter(m => m !== st.int).forEach((m, i) => {
                out.push({x, y: 0, scale: m.prefScale, transform: 0, primary: i === 0, mons: [[m.conn, best(m)]]});
                x += st.layout === 1 ? Math.round(m.pref[1] / m.prefScale) : m.pref[1];
            });
            this._monApply(st, out, cb);
        });
    }

    // A row of switch tiles. Each control: {name, icon, status, command, on, off}.
    // "status" prints "on|open ..." or "off|locked ..."; words after the first are shown
    // under the name. A tap flips the tile at once, runs "command", then reads the real state.
    _controls(item, ctx, interval) {
        if (item.compact !== false) {
            // one centred row of round buttons (a tile with "stats" gets a small frame with numbers)
            const row = new St.BoxLayout({x_expand: true, y_align: Clutter.ActorAlign.CENTER, y_expand: true});
            const icons = new St.BoxLayout({y_align: Clutter.ActorAlign.CENTER, style: `spacing: ${item.spacing ?? 14}px;`});
            row.add_child(icons);
            let stats = null;
            for (const c of (item.items ?? []).filter(x => x && typeof x === 'object')) {
                let sb = null;
                if (c.stats === 'smb' && !stats) {
                    // a small frame with only the numbers, pushed to the right edge
                    const box = new St.BoxLayout({x_expand: true, x_align: Clutter.ActorAlign.END,
                        y_align: Clutter.ActorAlign.CENTER, style: 'spacing: 2px; padding: 6px 12px; border-radius: 14px;' +
                            ' background-color: rgba(255, 255, 255, 0.07); border: 1px solid rgba(255, 255, 255, 0.14);'});
                    this._vertical(box);
                    const inL = this._label(ctx, {}, {size: 12, weight: '600', expand: false});
                    const outL = this._label(ctx, {}, {size: 12, weight: '600', expand: false});
                    box.add_child(inL);
                    box.add_child(outL);
                    stats = sb = {box, inL, outL};
                }
                icons.add_child(this._controlTile(c, ctx, 0, interval, true, sb));
            }
            if (stats)
                row.add_child(stats.box);
            return row;
        }
        const cols = Math.max(1, item.columns ?? 3);
        const width = (item.width ?? 300) - 2 * (item.style?.padding ?? 16) - 4;
        const tileW = Math.floor(width / cols);
        const box = new St.BoxLayout({x_expand: true, style: 'spacing: 10px;'});
        this._vertical(box);
        const list = (item.items ?? []).filter(c => c && typeof c === 'object');
        let row = null;
        list.forEach((c, i) => {
            if (i % cols === 0) {
                row = new St.BoxLayout({x_expand: true});
                box.add_child(row);
            }
            row.add_child(this._controlTile(c, ctx, tileW, interval, item.compact !== false));
        });
        // free slots in the last row stay as empty space for future buttons
        for (let i = list.length; i % cols !== 0 || i === 0; i++) {
            if (!row) {
                row = new St.BoxLayout({x_expand: true});
                box.add_child(row);
            }
            row.add_child(new St.Widget({width: tileW}));
            if (i === 0 && cols === 1)
                break;
        }
        return box;
    }

    _controlTile(c, ctx, tileW, interval, compact = false, statsBox = null) {
        // compact: just the round icon; it is the button and glows green when on
        const D = compact ? 46 : 44;
        const tile = new St.BoxLayout({style: compact ? 'padding: 2px 0;' : 'spacing: 5px; padding: 2px 0;'});
        if (tileW)
            tile.width = tileW;
        this._vertical(tile);
        const disc = new St.Bin({
            width: D, height: D, x_align: Clutter.ActorAlign.CENTER,
            style: `border-radius: ${D / 2}px;`,
        });
        const icon = new St.Icon({icon_size: compact ? 22 : 22, style: 'color: #ffffff;'});
        disc.set_child(icon);
        tile.add_child(disc);
        if (compact && c.name && showName(c)) {
            const cap = this._label(ctx, {}, {size: 11, weight: '600', opacity: 0.85, align: Clutter.ActorAlign.CENTER, expand: false});
            cap.text = c.name;
            tile.add_child(cap);
            tile.style = 'spacing: 5px; padding: 2px 0;';
        }
        const statsIn = statsBox?.inL ?? null, statsOut = statsBox?.outL ?? null;
        let name = null, sub = null, track = null, knob = null;
        const W = 38, H = 22, K = 18;
        if (!compact) {
            name = this._label(ctx, {}, {size: 13, weight: '700', align: Clutter.ActorAlign.CENTER, expand: false});
            name.text = c.name ?? '';
            sub = this._label(ctx, {}, {size: 11, opacity: 0.7, align: Clutter.ActorAlign.CENTER, expand: false});
            sub.clutter_text.ellipsize = 3; // END
            sub.style = `${sub.style ?? ''} max-width: ${tileW - 4}px;`;
            track = new St.Widget({width: W, height: H, x_align: Clutter.ActorAlign.CENTER, style: `border-radius: ${H / 2}px;`});
            knob = new St.Widget({width: K, height: K, y: (H - K) / 2, x: 2,
                style: `border-radius: ${K / 2}px; background-color: #ffffff; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);`});
            track.add_child(knob);
            for (const a of [name, sub, track])
                tile.add_child(a);
        }

        let on = null, busy = false, polling = false;
        const show = (state, text, animate = true) => {
            on = state;
            const green = 'rgb(52, 199, 89)';
            const pending = text === '\u2026';
            disc.style = `border-radius: ${D / 2}px; background-color: ${state ? green : 'rgba(255, 255, 255, 0.14)'};` +
                (state && compact ? ' box-shadow: 0 0 14px rgba(52, 199, 89, 0.75);' : '') +
                (compact ? ` border: 1px solid ${state ? 'rgba(255, 255, 255, 0.35)' : 'rgba(255, 255, 255, 0.18)'};` : '');
            disc.opacity = pending && compact ? 170 : 255;
            icon.gicon = Gio.ThemedIcon.new_from_names([state ? c.iconOn ?? c.icon : c.iconOff ?? c.icon, c.icon ?? 'emblem-system-symbolic']);
            if (track) {
                track.style = `border-radius: ${H / 2}px; background-color: ${state ? green : 'rgba(255, 255, 255, 0.22)'};`;
                const x = state ? W - K - 2 : 2;
                if (animate)
                    knob.ease({x, duration: 160, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
                else
                    knob.x = x;
            }
            if (sub)
                sub.text = text ?? (state ? c.on ?? 'on' : c.off ?? 'off');
            tile._awText = text ?? (state ? c.on ?? 'on' : c.off ?? 'off');
        };
        tile._awShow = show; // for tests
        const builtin = c.builtin === 'monitor';
        if (builtin)
            this._monHz = Number(c.refresh ?? 120);
        const read = () => {
            if (busy || polling || (!c.status && !builtin))
                return;
            polling = true;
            const apply = (state, extra) => {
                polling = false;
                if (ctx.gen !== this._gen || busy)
                    return;
                show(state, extra || undefined, on !== null);
            };
            if (builtin) {
                this._monState(st => apply(st?.on ?? false, st && !st.ext ? c.none ?? 'none' : undefined));
                return;
            }
            runAsync(['bash', '-c', c.status], out => {
                const words = (out ?? '').trim().split(/\s+/);
                apply(['on', 'open', 'active'].includes(words[0]), words.slice(1).join(' '));
            });
        };
        show(false, '\u2026', false);
        this._setAction(tile, () => {
            if (busy || (!c.command && !builtin))
                return;
            busy = true;
            const done = () => {
                busy = false;
                if (ctx.gen === this._gen)
                    read();
            };
            if (builtin) {
                // a screen change is only shown once GNOME has really done it
                show(on, '\u2026');
                this._monSet(!on, done);
                return;
            }
            show(!on, '\u2026');   // instant feedback
            runAsync(['bash', '-c', c.command], done);
        });
        this._onPoke(read);
        this._every(interval, read, ctx.gen);
        if (statsIn) {
            const paint = () => {
                const t = this._smbStats ?? {rx: 0, tx: 0};
                statsIn.text = `\u2193 ${fmtTraffic(t.rx)}`;
                statsOut.text = `\u2191 ${fmtTraffic(t.tx)}`;
                const dim = on ? 1 : 0.45;
                statsIn.opacity = statsOut.opacity = Math.round(255 * dim);
            };
            paint();
            let busyStats = false;
            this._every(2, () => {
                if (busyStats)
                    return;
                if (!on) {
                    this._smbStats = null; // next start counts from zero
                    paint();
                    return;
                }
                busyStats = true;
                runAsync(['ss', '-tinH', 'state', 'established', '( sport = :445 )'], out => {
                    busyStats = false;
                    if (ctx.gen !== this._gen)
                        return;
                    this._smbCount(out ?? '');
                    paint();
                });
            }, ctx.gen);
        }
        return tile;
    }

    // iOS-style switch under the vault ring: green = open, grey = locked.
    _vaultSwitch(open, item, ctx, after) {
        const W = 38, H = 22, K = 18;
        const track = new St.Widget({
            width: W, height: H, x_align: Clutter.ActorAlign.CENTER,
            style: `border-radius: ${H / 2}px; margin-top: 3px; background-color: ${open ? 'rgb(52, 199, 89)' : 'rgba(255, 255, 255, 0.22)'};`,
        });
        const knob = new St.Widget({
            width: K, height: K, y: (H - K) / 2, x: open ? W - K - 2 : 2,
            style: `border-radius: ${K / 2}px; background-color: #ffffff; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);`,
        });
        track.add_child(knob);
        let busy = false;
        this._setAction(track, () => {
            if (busy)
                return;
            busy = true;
            knob.ease({x: open ? 2 : W - K - 2, duration: 180, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            runAsync(['bash', '-c', item.vault.command], () => {
                busy = false;
                if (ctx.gen !== this._gen)
                    return;
                after();
                // cancelled or failed: slide back until the real state arrives
                knob.ease({x: open ? W - K - 2 : 2, duration: 180, delay: 4000,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            });
        });
        return track;
    }

    // One Apple-style ring: track + arc for pct, an icon inside, label(s) below.
    _ring(ctx, {pct, rgb = [1, 1, 1], icons, label, labelColor, sub, inner, ring = 54, thick = 5, size = 13}) {
        const cell = new St.BoxLayout({x_align: Clutter.ActorAlign.CENTER, style: 'spacing: 5px;'});
        this._vertical(cell);
        const stack = new St.Widget({layout_manager: new Clutter.BinLayout(), width: ring, height: ring,
            x_align: Clutter.ActorAlign.CENTER});
        const area = new St.DrawingArea({width: ring, height: ring});
        const value = Math.max(0, Math.min(100, pct ?? 0));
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
            if (value > 0) {
                cr.setSourceRGBA(rgb[0], rgb[1], rgb[2], 1);
                const start = -Math.PI / 2;
                cr.arc(w / 2, h / 2, rad, start, start + 2 * Math.PI * value / 100);
                cr.stroke();
            }
            cr.$dispose();
        });
        const icon = new St.Icon({
            gicon: Gio.ThemedIcon.new_from_names(icons),
            icon_size: Math.round(ring * (inner ? 0.30 : 0.36)),
            x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
            style: 'color: #ffffff;',
        });
        stack.add_child(area);
        if (inner) {
            // icon in the middle, the percentage just under it, both inside the ring
            const mid = new St.BoxLayout({x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER,
                style: 'spacing: 1px; padding-top: 4px;'});
            this._vertical(mid);
            mid.add_child(icon);
            const t = this._label(ctx, {}, {size: Math.max(10, Math.round(ring * 0.22)), weight: '700',
                align: Clutter.ActorAlign.CENTER, expand: false});
            t.text = inner;
            mid.add_child(t);
            stack.add_child(mid);
        } else {
            stack.add_child(icon);
        }
        cell.add_child(stack);
        const l = this._label(ctx, {}, {size, weight: '600', align: Clutter.ActorAlign.CENTER, expand: false,
            color: labelColor});
        l.text = label;
        cell.add_child(l);
        if (sub) {
            const s2 = this._label(ctx, {}, {size: size - 2, align: Clutter.ActorAlign.CENTER, expand: false, opacity: 0.65});
            s2.text = sub;
            cell.add_child(s2);
        }
        return cell;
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
            const pct = Math.max(0, Math.min(100, d.pct));
            const charging = d.state === 1 || d.state === 4 || d.state === 5;
            return this._ring(ctx, {
                pct, ring, thick, size,
                rgb: charging ? [0.20, 0.84, 0.40] : pct <= 20 ? [1.0, 0.27, 0.23] : [1, 1, 1],
                icons: [...(UPOWER_ICONS[d.type] ?? []), 'battery-symbolic'],
                label: `${charging ? '\u26a1' : ''}${Math.round(pct)}%`,
                labelColor: charging ? 'rgb(51, 214, 102)' : undefined,
            });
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
        a.connect('button-release-event', (actor, ev) => {
            if (!p.drag)
                return Clutter.EVENT_PROPAGATE;
            const moved = p.drag.moved;
            this._dragEnd(p);
            if (!moved) {
                // a tap, not a drag: run the action of whatever is under the pointer
                const [x, y] = ev.get_coords();
                // reactive pick first (a visible notification banner must not eat the tap)
                let t = null;
                for (const mode of [Clutter.PickMode.REACTIVE, Clutter.PickMode.ALL]) {
                    t = global.stage.get_actor_at_pos(mode, x, y);
                    while (t && t !== a && !t._awAction)
                        t = t.get_parent();
                    if (t?._awAction)
                        break;
                }
                if (t?._awAction) {
                    try {
                        t._awAction();
                    } catch (e) {
                        console.error(`[anchor-widgets] action: ${e}`);
                    }
                }
            }
            return Clutter.EVENT_STOP;
        });
    }

    _dragTo(p, x, y) {
        const d = p.drag;
        if (!d)
            return;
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
        // the glass follows the final position as soon as the layout has it
        for (const ms of [30, 200, 600])
            this._once(ms, () => this._syncClones());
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
        for (const p of this._panels.filter(x => !x.dead)) {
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
    // One blurred copy of the wallpaper per monitor, blurred once (again only when the
    // wallpaper itself changes). Every glass card is a plain clone of it, so moving or
    // redrawing a card costs nothing and all cards always show the same fresh picture.
    _sharedBlur(mi, src, m) {
        this._blurred ??= new Map();
        let e = this._blurred.get(mi);
        if (e && (e.src !== src || !e.actor.get_stage())) {
            e.actor.destroy();
            e = null;
        }
        if (!e) {
            const actor = new Clutter.Clone({source: src, opacity: 0, reactive: false});
            const blur = new Shell.BlurEffect({mode: Shell.BlurMode.ACTOR});
            const cfg = this._blurCfg ?? {radius: 36, brightness: 0.85};
            if ('radius' in blur)
                blur.radius = cfg.radius;
            else
                blur.sigma = cfg.radius / 2;
            blur.brightness = cfg.brightness;
            actor.add_effect(blur);
            // in the wallpaper layer but invisible itself (opacity 0): only its clones show it
            Main.layoutManager._backgroundGroup.add_child(actor);
            e = {actor, blur, src};
            this._blurred.set(mi, e);
        }
        if (m && (e.actor.width !== m.width || e.actor.height !== m.height))
            e.actor.set_size(m.width, m.height);
        return e;
    }

    _dropSharedBlur() {
        for (const e of this._blurred?.values() ?? []) {
            try {
                e.actor.destroy();
            } catch (err) {
                // already gone
            }
        }
        this._blurred = null;
    }

    _refreshGlass() {
        const gen = this._gen;
        for (const ms of [0, 250, 700, 1500]) {
            this._once(ms, () => {
                if (gen !== this._gen || Main.overview.visible)
                    return;
                this._syncClones(true);
                for (const p of this._panels ?? []) {
                    for (const g of p.glasses ?? []) {
                        g.corner?.setSize(g.actor.width, g.actor.height);
                        g.corner?.queue_repaint();
                    }
                }
                for (const e of this._blurred?.values() ?? [])
                    e.blur.queue_repaint();
            });
        }
    }

    _syncClones(refresh = false) {
        const lm = Main.layoutManager;
        let retry = false;
        for (const p of this._panels ?? []) {
            const mi = p.monitor ?? lm.primaryIndex;
            const m = lm.monitors[mi];
            const bg = lm._bgManagers?.[mi]?.backgroundActor ?? null;
            const shared = bg ? this._sharedBlur(mi, bg, m) : null;
            if (shared && refresh)
                shared.blur.queue_repaint();
            const src = shared?.actor ?? null;
            for (const g of p.glasses ?? []) {
                if (g.clone.source !== src)
                    g.clone.source = src;
                if (m) {
                    // while dragging, use where the panel is going now (the drawn position lags a frame)
                    // (and a card that is being re-laid out reports 0,0: keep its last known offset)
                    let ax, ay;
                    if (p.drag?.moved && g.off) {
                        [ax, ay] = [p.drag.x + g.off[0], p.drag.y + g.off[1]];
                    } else if (g.off && !(g.actor.has_allocation() && p.actor.has_allocation())) {
                        const [px, py] = this._absPosition(p.actor);
                        [ax, ay] = [px + g.off[0], py + g.off[1]];
                        retry = true;
                    } else {
                        [ax, ay] = this._absPosition(g.actor);
                        const [px, py] = this._absPosition(p.actor);
                        g.off = [ax - px, ay - py];
                    }
                    const [cx, cy] = [Math.round(m.x - ax), Math.round(m.y - ay)];
                    if (g.clone.width !== m.width || g.clone.height !== m.height)
                        g.clone.set_size(m.width, m.height);
                    // moving only shifts the already blurred picture: no new blur pass
                    // (re-blurring a whole monitor per card on every mouse move made dragging lag)
                    if (g.clone.x !== cx || g.clone.y !== cy)
                        g.clone.set_position(cx, cy);
                }
                g.corner?.setSize(g.actor.width, g.actor.height);
            }
        }
        // a card was mid-layout: look once more shortly (one pending retry at most)
        this._syncRetries = retry ? (this._syncRetries ?? 0) + 1 : 0;
        if (retry && !this._syncRetry && this._syncRetries < 25) {
            this._syncRetry = true;
            this._once(80, () => {
                this._syncRetry = false;
                this._syncClones();
            });
        }
    }
}
