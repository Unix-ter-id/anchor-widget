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
        done.append('frame on (disks already moved)')
        continue
    disk['card'] = True
    disk['direction'] = 'column'
    disk.pop('width', None)
    bat['expand'] = True
    top[top.index(bat)] = {'type': 'column', 'fill': False, 'spacing': pn.get('gap', 12), 'items': [bat, disk]}
    done.append('frame on, disks moved under the batteries')
for it, lst, i in list(walk([x for pn in c.get('panels', []) for x in pn.get('items', [])], None)):
    if it.get('type') == 'controls':
        it['compact'] = True
json.dump(c, open(p, 'w'), indent=2, ensure_ascii=False)
print('widget layout:', ', '.join(done) or 'nothing to change')
