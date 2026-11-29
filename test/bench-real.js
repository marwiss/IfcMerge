// Timing and peak memory on a real model. The model is only read; ours and theirs are built from it in memory and are
// never written to disk. Each run is a fresh Node process, so that its peak memory belongs to that run alone.
//
//   node test/bench-real.js <model.ifc> [--lib src/ifc3way.js] [--scenario conflicts|clean] [--runs 3] [--heap 12000]
//     [--chunks]   ask merge for the output as chunks (option chunks: true) instead of one string
//     [--bytes]    give the three files to parse as UTF-8 bytes (Uint8Array), as a browser worker does, with
//                  TextDecoder in scope; the time of encoding them is not counted
//
// Edits, chosen with a fixed seed from the model itself:
//   each side renames 600 flow segments or fittings and moves 400 cartesian points (about 1 000 changed attributes);
//   each side adds 500 entities that refer into base: 124 property sets of four entities for existing elements, two
//   new flow segments added to the largest containment relationship, and two properties added to the same property
//   set; the added ids collide, so ours is renumbered and those two lists merge as sets;
//   each side deletes 200 styled items (entities that nothing refers to).
// Scenario "conflicts" adds to theirs: 3 renames of elements that ours renamed differently, a change to a styled item
// that ours deleted, and a relationship that refers to another styled item that ours deleted (5 conflicts). It merges
// with partial: true, so the output is still written and timed.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : def; };
const model = args[0];
const lib = path.resolve(opt('lib', path.join(__dirname, '..', 'src', 'ifc3way.js')));
const scenario = opt('scenario', 'conflicts');
const chunked = args.includes('--chunks');
const asBytes = args.includes('--bytes');

if (!model || !fs.existsSync(model)) {
  console.error('usage: node test/bench-real.js <model.ifc> [--lib file] [--scenario conflicts|clean] [--runs n]');
  process.exit(2);
}

// ---------------------------------------------------------------------------------------------------- edits

function prng(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(list, rnd) {
  for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
  return list;
}

/** Top-level attributes of a record TYPE(...). */
function attrs(rec) {
  const p = rec.indexOf('('), out = [];
  let depth = 0, start = p + 1, inStr = false;
  for (let j = p + 1; j < rec.length - 1; j++) {
    const c = rec.charCodeAt(j);
    if (inStr) { if (c === 39) { if (rec.charCodeAt(j + 1) === 39) j++; else inStr = false; } continue; }
    if (c === 39) inStr = true;
    else if (c === 40) depth++;
    else if (c === 41) depth--;
    else if (c === 44 && depth === 0) { out.push(rec.slice(start, j)); start = j + 1; }
  }
  out.push(rec.slice(start, rec.length - 1));
  return { type: rec.slice(0, p), list: out };
}
const join = (a) => a.type + '(' + a.list.join(',') + ')';

/** Indexes the entity lines of the model: one entity per line, as this model is written. */
function index(text) {
  const eol = text.indexOf('\r\n') >= 0 ? '\r\n' : '\n';
  const data = text.indexOf('\nDATA;') + 1;
  const end = text.lastIndexOf('\nENDSEC;') + 1;
  const first = text.indexOf('\n', data) + 1;
  let n = 0;
  for (let i = first; i < end; i = text.indexOf('\n', i) + 1) n++;
  // Typed arrays, so that building the variants needs little memory beside the three texts.
  const lines = { start: new Uint32Array(n), stop: new Uint32Array(n), id: new Float64Array(n) }, byType = new Map();
  const want = ['IFCFLOWSEGMENT(', 'IFCFLOWFITTING(', 'IFCCARTESIANPOINT(', 'IFCSTYLEDITEM(',
    'IFCRELCONTAINEDINSPATIALSTRUCTURE(', 'IFCPROPERTYSET('];
  for (const w of want) byType.set(w, []);
  let maxId = 0, k = 0;
  for (let i = first; i < end;) {
    const nl = text.indexOf('\n', i);
    if (text.charCodeAt(i) === 35) {
      let id = 0, j = i + 1;
      for (; text.charCodeAt(j) !== 61; j++) id = id * 10 + text.charCodeAt(j) - 48;
      if (id > maxId) maxId = id;
      lines.start[k] = i; lines.stop[k] = text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl; lines.id[k] = id;
      if (text.charCodeAt(j + 4) === 70 || text.charCodeAt(j + 4) === 67 || text.charCodeAt(j + 4) === 83 ||
        text.charCodeAt(j + 4) === 82 || text.charCodeAt(j + 4) === 80) {
        for (const w of want) if (text.startsWith(w, j + 1)) byType.get(w).push(k);
      }
      k++;
    }
    i = nl + 1;
  }
  return { eol, end, lines, byType, maxId };
}

const B64 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$';
const guid = (rnd) => { let s = B64[Math.floor(rnd() * 4)]; for (let i = 1; i < 22; i++) s += B64[Math.floor(rnd() * 64)]; return s; };

/** Builds ours and theirs from the base text; returns their texts and the number of deliberate conflicts. */
function variants(text, conflicts) {
  const ix = index(text), L = ix.lines, rnd = prng(20261128);
  const rec = (k) => text.slice(text.indexOf('=', L.start[k]) + 1, L.stop[k] - 1);
  const pick = (type) => shuffle(ix.byType.get(type).slice(), rnd);
  const elements = pick('IFCFLOWSEGMENT(').concat(pick('IFCFLOWFITTING('));
  const points = pick('IFCCARTESIANPOINT(');
  const styled = pick('IFCSTYLEDITEM(');
  const psets = ix.byType.get('IFCPROPERTYSET(');
  const contain = ix.byType.get('IFCRELCONTAINEDINSPATIALSTRUCTURE(')
    .reduce((a, k) => (L.stop[k] - L.start[k] > L.stop[a] - L.start[a] ? k : a));
  const sides = [{ name: 'O', edits: new Map(), added: [] }, { name: 'T', edits: new Map(), added: [] }];
  const renamed = [[], []], deleted = [[], []];

  sides.forEach((s, n) => {
    // 600 to rename, 2 to copy and 124 to give a property set: 726 elements a side.
    const els = elements.slice(n * 750, n * 750 + 750);
    if (els.length < 726) throw new Error('the model has too few flow segments and fittings for these edits');
    for (let i = 0; i < 600; i++) {
      const a = attrs(rec(els[i]));
      a.list[2] = `'Renamed ${s.name} ${i}'`;
      s.edits.set(els[i], join(a));
      renamed[n].push(els[i]);
    }
    for (const k of points.slice(n * 400, n * 400 + 400)) {
      const a = attrs(rec(k));
      const xyz = a.list[0].slice(1, -1).split(',');
      xyz[0] = String(Number(xyz[0]) + 0.5);
      a.list[0] = '(' + xyz.join(',') + ')';
      s.edits.set(k, join(a));
    }
    for (const k of styled.slice(n * 200, n * 200 + 200)) { s.edits.set(k, null); deleted[n].push(k); }
    let next = ix.maxId + 1;
    const add = (r) => { const id = next++; s.added.push(`#${id}=${r};`); return id; };
    // Two new flow segments, copies of existing ones with a new GlobalId, added to the largest containment.
    const segs = [];
    for (let i = 0; i < 2; i++) {
      const a = attrs(rec(els[600 + i]));
      a.list[0] = `'${guid(rnd)}'`;
      a.list[2] = `'New segment ${s.name} ${i}'`;
      segs.push(add(join(a)));
    }
    const c = attrs(rec(contain));
    c.list[4] = c.list[4].slice(0, -1) + segs.map((id) => ',#' + id).join('') + ')';
    s.edits.set(contain, join(c));
    // 124 property sets for existing elements.
    for (let i = 0; i < 124; i++) {
      const p1 = add("IFCPROPERTYSINGLEVALUE('Checked',$,IFCBOOLEAN(.T.),$)");
      const p2 = add(`IFCPROPERTYSINGLEVALUE('Note',$,IFCLABEL('Side ${s.name} ${i}'),$)`);
      const ps = add(`IFCPROPERTYSET('${guid(rnd)}',#2,'Pset_Review',$,(#${p1},#${p2}))`);
      const target = conflicts && n === 1 && i === 0 ? L.id[deleted[0][1]] : L.id[els[602 + i]];
      add(`IFCRELDEFINESBYPROPERTIES('${guid(rnd)}',#2,$,$,(#${target}),#${ps})`);
    }
    // Two properties added to the same existing property set on both sides.
    const q = [add(`IFCPROPERTYSINGLEVALUE('Extra ${s.name} 1',$,IFCLABEL('x'),$)`),
      add(`IFCPROPERTYSINGLEVALUE('Extra ${s.name} 2',$,IFCLABEL('y'),$)`)];
    const pa = attrs(rec(psets[0]));
    pa.list[4] = pa.list[4].slice(0, -1) + q.map((id) => ',#' + id).join('') + ')';
    s.edits.set(psets[0], join(pa));
  });

  let expected = 0;
  if (conflicts) {
    const t = sides[1];
    for (let i = 0; i < 3; i++) {
      const a = attrs(rec(renamed[0][i]));
      a.list[2] = `'Conflict T ${i}'`;
      t.edits.set(renamed[0][i], join(a));
    }
    const a = attrs(rec(deleted[0][0]));
    a.list[2] = "'Changed by T'";
    t.edits.set(deleted[0][0], join(a));
    expected = 5;
  }

  const build = (s) => {
    const ks = Array.from(s.edits.keys()).sort((a, b) => a - b), parts = [];
    let at = 0;
    for (const k of ks) {
      const r = s.edits.get(k);
      parts.push(text.slice(at, L.start[k]));
      if (r === null) at = text.indexOf('\n', L.start[k]) + 1;
      else { parts.push(`#${L.id[k]}=${r};`); at = L.stop[k]; }
    }
    parts.push(text.slice(at, ix.end), s.added.join(ix.eol) + ix.eol, text.slice(ix.end));
    return parts.join('');
  };
  return { ours: build(sides[0]), theirs: build(sides[1]), expected };
}

// ---------------------------------------------------------------------------------------------------- runs

const now = () => performance.now();
const mb = (b) => Math.round(b / 1048576);

function child() {
  const ctx = vm.createContext(asBytes ? { performance, TextDecoder } : { performance });
  vm.runInContext(fs.readFileSync(lib, 'utf8'), ctx, { filename: path.basename(lib) });
  const M = ctx.Ifc3Way;
  const base = fs.readFileSync(model, 'utf8');
  const v = variants(base, scenario === 'conflicts');
  const inputs = asBytes ? [Buffer.from(base, 'utf8'), Buffer.from(v.ours, 'utf8'), Buffer.from(v.theirs, 'utf8')]
    : [base, v.ours, v.theirs];
  global.gc();
  const genPeak = process.resourceUsage().maxRSS * 1024;
  const before = process.memoryUsage().rss;
  const t0 = now();
  const B = M.parse(inputs[0]), O = M.parse(inputs[1]), T = M.parse(inputs[2]);
  const t1 = now();
  const r = M.merge(B, O, T, { partial: scenario === 'conflicts', chunks: chunked });
  const t2 = now();
  const peak = process.resourceUsage().maxRSS * 1024, heapAfter = process.memoryUsage().heapUsed;
  const pieces = chunked ? r.chunks : [r.text];
  const hash = crypto.createHash('sha256');
  let size = 0;
  for (const c of pieces) { hash.update(c); size += c.length; }
  const out = {
    lib: path.basename(lib), scenario, input: asBytes ? 'bytes' : 'text', output: chunked ? 'chunks' : 'text', ok: r.ok, conflicts: r.conflicts.length,
    expectedConflicts: v.expected, kinds: r.conflicts.map((c) => c.kind).sort().join(','), renumbered: r.stats.renumbered,
    setMerges: r.stats.setMerges, parse: Math.round(t1 - t0), merge: r.stats.ms.merge, write: r.stats.ms.serialize,
    total: Math.round(t2 - t0), peakMb: mb(peak), genPeakMb: mb(genPeak), rssBeforeMb: mb(before), heapAfterMb: mb(heapAfter),
    outputMb: mb(size), chunks: pieces.length, sha256: hash.digest('hex').slice(0, 16)
  };
  process.stdout.write(JSON.stringify(out) + '\n');
}

function parent() {
  const runs = Number(opt('runs', 3)), heap = opt('heap', '12000');
  const results = [];
  for (let i = 0; i < runs; i++) {
    const p = spawnSync(process.execPath, ['--expose-gc', '--max-old-space-size=' + heap, __filename, ...args, '--child'],
      { encoding: 'utf8', maxBuffer: 1 << 20 });
    if (p.status !== 0) { console.log('run ' + (i + 1) + ' failed: ' + (p.stderr || '').split('\n').slice(0, 5).join(' | ')); continue; }
    const r = JSON.parse(p.stdout.trim().split('\n').pop());
    results.push(r);
    console.log(JSON.stringify(r));
  }
  if (results.length === 0) return;
  const med = (k) => results.map((r) => r[k]).sort((a, b) => a - b)[Math.floor(results.length / 2)];
  const rng = (k) => Math.min(...results.map((r) => r[k])) + '-' + Math.max(...results.map((r) => r[k]));
  console.log(`median of ${results.length} (${path.basename(lib)}, ${scenario}): parse ${med('parse')} ms (${rng('parse')}), ` +
    `merge ${med('merge')} ms (${rng('merge')}), write ${med('write')} ms (${rng('write')}), total ${med('total')} ms ` +
    `(${rng('total')}), peak ${med('peakMb')} MB (${rng('peakMb')}), generation peak ${med('genPeakMb')} MB`);
}

if (args.includes('--child')) child(); else parent();
