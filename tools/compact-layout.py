#!/usr/bin/env python3
# Compact layout: one big glass frame, disks under the batteries, icon-only switches. Safe to run again.
import json, os, sys
p = os.path.expanduser(sys.argv[1] if len(sys.argv) > 1 else '~/.config/anchor-widgets/config.json')
c = json.load(open(p))
def walk(items, parent):
    for i, it in enumerate(items):
        yield it, items, i
        yield from walk(it.get('items', []), it)
done = []
for pn in c.get('panels', []):
    top = pn.get('items', [])
    bat = next((it for it in top if it.get('type') == 'battery'), None)
    if bat is None:
        continue
    pn['frame'] = True
    pn.setdefault('frameStyle', {'radius': 38})
    disk = None
    for it, lst, i in list(walk(top, pn)):
        if it.get('type') == 'disk' and lst is not top:
            disk = lst.pop(i)
            break
    if disk is None:
        for col in [x for x in top if x.get('type') == 'column']:
            if any(x.get('type') == 'battery' for x in col.get('items', [])):
                for x in col['items']:
                    # devices (headphones, mice...) get all the free height; the disks stay compact at the bottom
                    want = x.get('type') == 'battery'
                    if x.get('type') in ('battery', 'disk') and bool(x.get('expand')) != want:
                        x['expand'] = want
                        done.append('disks compact at the bottom, devices get the space')
        continue
    disk['card'] = True
    disk['direction'] = 'column'
    disk.pop('width', None)
    bat['expand'] = True
    top[top.index(bat)] = {'type': 'column', 'fill': False, 'spacing': pn.get('gap', 12), 'items': [bat, disk]}
    done.append('frame on, disks moved under the batteries')
# the switch card belongs under the calendar, never in the narrow side column
for pn in c.get('panels', []):
    cols = [it for it in pn.get('items', []) if it.get('type') == 'column']
    side = next((col for col in cols if any(x.get('type') == 'battery' for x in col.get('items', []))), None)
    main = next((col for col in cols if any(x.get('type') in ('calendar', 'clock') for x in col.get('items', []))), None)
    if side is not None and main is not None:
        moved = [x for x in side['items'] if x.get('type') == 'controls']
        if moved:
            side['items'] = [x for x in side['items'] if x.get('type') != 'controls']
            main['items'].extend(moved)
            done.append('switches moved under the calendar')
for it, lst, i in list(walk([x for pn in c.get('panels', []) for x in pn.get('items', [])], None)):
    if it.get('type') == 'controls':
        it['compact'] = True
        # order: file server (with its traffic numbers), monitor, vault
        def rank(t):
            cmd = str(t.get('command', ''))
            if 'nas-toggle' in cmd:
                return 0
            if t.get('builtin') == 'monitor':
                return 1
            if t.get('iconOn') == 'changes-allow-symbolic' or 'vault' in cmd:
                return 2
            return 3
        for t in it.get('items', []):
            if 'nas-toggle' in str(t.get('command', '')):
                t['stats'] = 'smb'
        it['items'] = sorted(it.get('items', []), key=rank)
json.dump(c, open(p, 'w'), indent=2, ensure_ascii=False)
print('widget layout:', ', '.join(done) or 'nothing to change')
