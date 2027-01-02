/* Finished and running prints on disk: one folder each, with the videos, the readings and the report. */
'use strict';
const fs = require('fs');
const path = require('path');
const { writeAtomic, readJson } = require('./store');
const ID = /^\d{8}-\d{6}-[a-z0-9]{4}$/;

function open(store) {
  const root = path.join(store.dir, 'prints');
  fs.mkdirSync(root, { recursive: true });
  const all = new Map();
  for (const id of fs.readdirSync(root)) if (ID.test(id)) { const p = readJson(path.join(root, id, 'print.json'), null); if (p && p.id === id) all.set(id, p); }
  const dirOf = (id) => path.join(root, id);
  const size = (id) => { let n = 0; const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const q = path.join(d, f.name); try { if (f.isDirectory()) walk(q); else n += fs.statSync(q).size; } catch (e) { /* just removed */ } } }; try { walk(dirOf(id)); } catch (e) { /* gone */ } return n; };

  const slicers = new Map();
  /** A full or broken disk must never stop the checks of a running print: it is noted and the print goes on being watched. */
  const safe = (f) => { try { f(); lib.trouble = null; } catch (e) { lib.trouble = { at: Date.now(), error: e.code === 'ENOSPC' ? 'The disk of the server is full' : 'VoronCAM cannot write to its disk (' + (e.code || e.message) + ')' }; } };
  const lib = {
    root, dirOf, size, trouble: null, safe,
    has: (id) => all.has(id),
    get: (id) => all.get(id),
    list: () => [...all.values()].sort((a, b) => b.started - a.started),
    create(p) {
      const d = new Date(), z = (n, l = 2) => String(n).padStart(l, '0');
      const id = '' + d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + '-' + z(d.getHours()) + z(d.getMinutes()) + z(d.getSeconds()) + '-' + Math.random().toString(36).slice(2, 6).padEnd(4, '0');
      Object.assign(p, { id }); safe(() => { for (const d of ['pics', 'looks', 'snaps']) fs.mkdirSync(path.join(dirOf(id), d), { recursive: true }); });
      all.set(id, p); lib.save(p); return p;
    },
    save(p) { if (all.has(p.id)) safe(() => writeAtomic(path.join(dirOf(p.id), 'print.json'), JSON.stringify(p))); },
    append(p, name, rows) { if (all.has(p.id)) safe(() => fs.appendFileSync(path.join(dirOf(p.id), name + '.jsonl'), (Array.isArray(rows) ? rows : [rows]).map((r) => JSON.stringify(r) + '\n').join(''))); },
    /** What the slicer was set to for this print, or null. Kept in memory: the Tuning page asks for it all the time. */
    slicer(id) { if (slicers.has(id)) return slicers.get(id); const s = all.has(id) ? readJson(path.join(dirOf(id), 'slicer.json'), null) : null; if (s) { slicers.set(id, s); if (slicers.size > 80) slicers.delete(slicers.keys().next().value); } return s; },
    rows(id, name) {
      let t = ''; try { t = fs.readFileSync(path.join(dirOf(id), name + '.jsonl'), 'utf8'); } catch (e) { return []; }
      const out = []; for (const l of t.split('\n')) if (l) try { out.push(JSON.parse(l)); } catch (e) { /* cut off by a power loss */ } return out;
    },
    /** Only files VoronCAM makes can be read, never a path from outside. */
    file(id, name) {
      if (!all.has(id) || !/^(?:(?:overview|nozzle)\.\d{1,3}\.mp4|timelapse(?:-nozzle)?\.mp4|thumb\.jpg|(?:pics|looks|snaps|scan)\/[a-z0-9-]{1,40}\.jpg)$/.test(name)) return null;
      const f = path.join(dirOf(id), name); return fs.existsSync(f) ? f : null;
    },
    remove(id) { if (!all.has(id)) return; all.delete(id); slicers.delete(id); fs.rmSync(dirOf(id), { recursive: true, force: true }); },
    dropVideo(p) {
      for (const f of fs.readdirSync(dirOf(p.id))) if (/\.mp4$/.test(f)) fs.rmSync(path.join(dirOf(p.id), f), { force: true });
      p.parts = []; p.timelapse = false; p.timelapseNozzle = false; p.videoGone = true; p.bytes = size(p.id); lib.save(p);
    },
    /** Removes the oldest videos when there are too many or they are too old. Reports and pictures stay. Kept prints are never touched. */
    tidy() {
      const r = store.cfg.record, ps = lib.list().filter((p) => p.ended && !p.videoGone && p.parts.length);
      let total = lib.list().reduce((a, p) => a + (p.bytes || 0), 0), n = 0;
      for (const p of ps.slice().reverse()) {
        if (p.keep) continue;
        if (total > r.maxGB * 1e9 || p.started < Date.now() - r.days * 864e5) { const b = p.bytes || 0; lib.dropVideo(p); total -= b - (p.bytes || 0); n++; }
      }
      return n;
    },
    usage() { let free = null; try { const s = fs.statfsSync(root); free = s.bavail * s.bsize; } catch (e) { /* not known */ } return { bytes: lib.list().reduce((a, p) => a + (p.bytes || 0), 0), free, prints: all.size }; },
  };
  return lib;
}
module.exports = { open, ID };
