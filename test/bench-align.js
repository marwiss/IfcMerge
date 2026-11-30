// Timing and memory of align (rules 14) on a model that is read where it lies. The side is the model written anew
// with every id permuted at random within the same ids, so the right result is known: aligned and merged with base,
// it gives base again. With --edits, objects are renamed and points moved before the permutation; the moved points
// cannot be paired and come back as deleted and added. Nothing is written to disk.
//
//   node --max-old-space-size=12000 test/bench-align.js <model.ifc> [--edits] [--seed 1] [--side side.ifc]
//     --side   write the permuted side to that file, for test/bench-align.py, and stop
//     --lib    the script to time (default src/ifc3way.js)
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const args = process.argv.slice(2);
const model = args[0];
const opt = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : def; };
const edits = args.includes('--edits');
if (!model || !fs.existsSync(model)) {
  console.error('usage: node test/bench-align.js <model.ifc> [--edits] [--seed n] [--side file]');
  process.exit(2);
}
const ctx = vm.createContext({ performance, TextDecoder, TextEncoder });
vm.runInContext(fs.readFileSync(opt('lib', path.join(__dirname, '..', 'src', 'ifc3way.js')), 'utf8'), ctx);
const M = ctx.Ifc3Way;

function prng(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = prng(Number(opt('seed', 1)));
const mb = (b) => Math.round(b / 1048576);
const moveRefs = (rec, to) => rec.replace(/'(?:[^']|'')*'|#(\d+)/g, (m, n) => (n === undefined ? m : '#' + (to.has(Number(n)) ? to.get(Number(n)) : n)));

const text = fs.readFileSync(model, 'utf8');
const base = M.parse(text);
const ids = Array.from(base.entities.keys());
const recs = new Map(base.entities);
if (edits) {
  const named = ids.filter((id) => /^IFC(FLOWSEGMENT|FLOWFITTING|WALL|DOOR|WINDOW|SLAB|BEAM|COLUMN)/i.test(recs.get(id)));
  for (let k = 0; k < 600 && named.length > 0; k++) {
    const id = named[Math.floor(rnd() * named.length)], p = M.splitRecord(recs.get(id));
    if (p.attrs.length > 2) { p.attrs[2] = "'Renamed " + k + "'"; recs.set(id, p.type + '(' + p.attrs.join(',') + ')'); }
  }
  const points = ids.filter((id) => /^IFCCARTESIANPOINT\(/i.test(recs.get(id)));
  for (let k = 0; k < 400 && points.length > 0; k++) {
    const id = points[Math.floor(rnd() * points.length)];
    recs.set(id, recs.get(id).replace(/\(\(([-0-9.E]+)/, (m, x) => '((' + (Number(x) + 1 + k) + '.'));
  }
}
const perm = ids.slice();
for (let i = perm.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [perm[i], perm[j]] = [perm[j], perm[i]]; }
const to = new Map(ids.map((id, i) => [id, perm[i]]));
const side = new Map(ids.map((id) => [to.get(id), moveRefs(recs.get(id), to)]));
const sideText = M.serialize({ header: base.header, entities: new Map([...side].sort((a, b) => a[0] - b[0])), dataParams: base.dataParams, eol: base.eol });
if (opt('side')) { fs.writeFileSync(opt('side'), sideText); console.log('wrote ' + opt('side')); process.exit(0); }

const sideBytes = Buffer.from(sideText, 'utf8'), baseBytes = Buffer.from(text, 'utf8');
const before = process.memoryUsage().rss;
const t0 = performance.now(), c0 = process.cpuUsage();
const marks = [];
const a = M.align(baseBytes, sideBytes, { onProgress: (s) => { if (s === 0.1 || s === 0.5 || s === 0.7 || s === 1) marks.push([s, Math.round(performance.now() - t0)]); } });
const t1 = performance.now(), c1 = process.cpuUsage(c0);
const m = M.merge(baseBytes, a.text, baseBytes, { partial: true });
const t2 = performance.now();
const sha = crypto.createHash('sha256').update(a.text).digest('hex').slice(0, 16);
console.log(JSON.stringify({ entities: ids.length, edits, stats: a.stats, alignMs: Math.round(t1 - t0), cpuMs: Math.round((c1.user + c1.system) / 1000), phases: marks, mergeMs: Math.round(t2 - t1),
  merge: { ok: m.ok, conflicts: m.conflicts.length }, sameAsBase: edits ? undefined : Buffer.from(m.text).toString('utf8') === M.serialize(base),
  aligned: sha, rssBeforeMb: mb(before), peakMb: mb(process.resourceUsage().maxRSS * 1024) }));
