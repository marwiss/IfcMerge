// Writes inputs for timing three-way merge tools as programs (test/bench-cli.py): one folder per model and scenario
// with base.ifc, ours.ifc and theirs.ifc, and manifest.json over them all. Nothing is written outside --out.
//
//   node test/bench-inputs.js --out DIR [--synthetic 2,6,12] [--model a.ifc ...] [--seed 20261129]
//
// Models: synthetic ones of about the given sizes in MB (storeys of walls, each wall with a property set), and real
// ones, read where they lie. A model is written in canonical form as base.ifc (one entity per line, no comments), so
// that every tool reads the same base. Real models are named m1, m2 ... in the order given, never by file name.
//
// Scenarios, with edits chosen by the seed, and ours and theirs from disjoint sets so that nothing conflicts:
//   small:     each side renames 0.1 % of the entities' count in objects with a GlobalId, moves as many cartesian
//              points, deletes half as many entities that nothing refers to, adds a property set (four entities) for
//              every fourth of that count of objects, and adds two copies of contained elements to the largest
//              containment relationship. Both sides add from the same new id, so ours is renumbered, and the
//              containment's members merge as a set.
//   large:     the same with 2 %.
//   conflicts: small, and theirs also renames three of the objects that ours renamed: three attribute conflicts.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const args = process.argv.slice(2);
const opts = (name) => args.flatMap((a, i) => (a === '--' + name ? [args[i + 1]] : []));
const out = opts('out')[0];
if (!out) {
  console.error('usage: node test/bench-inputs.js --out DIR [--synthetic 2,6,12] [--model a.ifc ...] [--seed n]');
  process.exit(2);
}
const sizes = (opts('synthetic')[0] || '2,6,12').split(',').filter(Boolean).map(Number);
const models = opts('model');
const seed = Number(opts('seed')[0] || 20261129);

const ctx = vm.createContext({});
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'ifcmerge.js'), 'utf8'), ctx);
const M = ctx.IfcMerge;

function prng(s) {
  return () => {
    s |= 0; s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const shuffle = (list, rnd) => {
  for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
  return list;
};
const B64 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$';
const guid = (rnd) => { let s = B64[Math.floor(rnd() * 4)]; for (let i = 1; i < 22; i++) s += B64[Math.floor(rnd() * 64)]; return s; };
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);

// ---------------------------------------------------------------------------------------------------- models

/** A synthetic IFC4 model of about mb megabytes: storeys of 200 walls, each wall with a property set. */
function synthetic(mb, rnd) {
  const L = ['ISO-10303-21;', 'HEADER;', "FILE_DESCRIPTION(('ViewDefinition [DesignTransferView]'),'2;1');",
    "FILE_NAME('bench.ifc','2026-11-29T10:00:00',('Author'),('Organisation'),'bench','bench','');",
    "FILE_SCHEMA(('IFC4'));", 'ENDSEC;', 'DATA;',
    "#1=IFCPERSON($,'Author',$,$,$,$,$,$);", "#2=IFCORGANIZATION($,'Organisation',$,$,$);",
    '#3=IFCPERSONANDORGANIZATION(#1,#2,$);', "#4=IFCAPPLICATION(#2,'0.1','bench','bench');",
    '#5=IFCOWNERHISTORY(#3,#4,$,.ADDED.,$,$,$,1793527200);', '#6=IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.);',
    '#10=IFCUNITASSIGNMENT((#6));', '#11=IFCCARTESIANPOINT((0.,0.,0.));', '#12=IFCDIRECTION((0.,0.,1.));',
    '#13=IFCDIRECTION((1.,0.,0.));', '#14=IFCAXIS2PLACEMENT3D(#11,#12,#13);',
    "#15=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#14,$);",
    "#16=IFCGEOMETRICREPRESENTATIONSUBCONTEXT('Body','Model',*,*,*,*,#15,$,.MODEL_VIEW.,$);",
    `#17=IFCPROJECT('${guid(rnd)}',#5,'Bench project',$,$,$,$,(#15),#10);`, '#20=IFCLOCALPLACEMENT($,#14);',
    `#21=IFCBUILDING('${guid(rnd)}',#5,'Building',$,$,#20,$,$,.ELEMENT.,$,$,$);`,
    `#22=IFCRELAGGREGATES('${guid(rnd)}',#5,$,$,#17,(#21));`];
  let id = 100, size = L.join('\n').length, s = 0;
  const storeys = [];
  while (size < mb * 1e6) {
    const sp = id++, st = id++, walls = [];
    const lines = [`#${sp}=IFCLOCALPLACEMENT(#20,#14);`,
      `#${st}=IFCBUILDINGSTOREY('${guid(rnd)}',#5,'Storey ${s}',$,$,#${sp},$,$,.ELEMENT.,${s * 3000}.);`];
    for (let k = 0; k < 200; k++) {
      const w = id; id += 13;
      lines.push(`#${w}=IFCCARTESIANPOINT((${k * 100}.,${s * 10}.,0.));`, `#${w + 1}=IFCAXIS2PLACEMENT3D(#${w},#12,#13);`,
        `#${w + 2}=IFCLOCALPLACEMENT(#${sp},#${w + 1});`, `#${w + 3}=IFCCARTESIANPOINT((2000.,100.));`,
        `#${w + 4}=IFCAXIS2PLACEMENT2D(#${w + 3},$);`, `#${w + 5}=IFCRECTANGLEPROFILEDEF(.AREA.,$,#${w + 4},4000.,200.);`,
        `#${w + 6}=IFCEXTRUDEDAREASOLID(#${w + 5},#14,#12,2500.);`,
        `#${w + 7}=IFCSHAPEREPRESENTATION(#16,'Body','SweptSolid',(#${w + 6}));`,
        `#${w + 8}=IFCPRODUCTDEFINITIONSHAPE($,$,(#${w + 7}));`,
        `#${w + 9}=IFCWALL('${guid(rnd)}',#5,'Wall ${s}-${k}',$,$,#${w + 2},#${w + 8},$,.STANDARD.);`,
        `#${w + 10}=IFCPROPERTYSINGLEVALUE('IsExternal',$,IFCBOOLEAN(${k % 2 ? '.T.' : '.F.'}),$);`,
        `#${w + 11}=IFCPROPERTYSET('${guid(rnd)}',#5,'Pset_WallCommon',$,(#${w + 10}));`,
        `#${w + 12}=IFCRELDEFINESBYPROPERTIES('${guid(rnd)}',#5,$,$,(#${w + 9}),#${w + 11});`);
      walls.push('#' + (w + 9));
    }
    lines.push(`#${id++}=IFCRELCONTAINEDINSPATIALSTRUCTURE('${guid(rnd)}',#5,$,$,(${walls.join(',')}),#${st});`);
    storeys.push('#' + st);
    for (const l of lines) size += l.length + 1;
    L.push(...lines);
    s++;
  }
  L.push(`#${id}=IFCRELAGGREGATES('${guid(rnd)}',#5,$,$,#21,(${storeys.join(',')}));`, 'ENDSEC;', 'END-ISO-10303-21;', '');
  return L.join('\n');
}

// ---------------------------------------------------------------------------------------------------- edits

const stripStrings = (rec) => rec.replace(/'(?:[^']|'')*'/g, "''");
const refsOf = (rec) => Array.from(stripStrings(rec).matchAll(/#(\d+)/g), (m) => Number(m[1]));
const withDot = (n) => { const s = String(n); return /[.E]/.test(s) ? s : s + '.'; };

/** The pools that edits are drawn from, read from the base model. */
function pools(model) {
  const indeg = new Map(), recs = new Map();
  let owner = null, contain = null, containLength = -1;
  for (const [id, rec] of model.entities.entries()) {
    recs.set(id, rec);
    for (const r of refsOf(rec)) indeg.set(r, (indeg.get(r) || 0) + 1);
  }
  const roots = [], points = [], loose = [];
  for (const [id, rec] of recs) {
    const sr = M.splitRecord(rec);
    if (sr === null) continue;
    if (owner === null && sr.type === 'IFCOWNERHISTORY') owner = id;
    if (sr.type === 'IFCRELCONTAINEDINSPATIALSTRUCTURE' && sr.attrs[4].length > containLength) {
      contain = id; containLength = sr.attrs[4].length;
    }
    const gid = sr.attrs.length >= 4 && /^'[0-9A-Za-z_$]{22}'$/.test(sr.attrs[0]);
    if (gid && indeg.has(id)) roots.push(id);
    if (sr.type === 'IFCCARTESIANPOINT') points.push(id);
    if (!indeg.has(id) && sr.type !== 'IFCPROJECT') loose.push(id);
  }
  return { recs, roots, points, loose: loose.filter((id) => id !== contain), owner, contain };
}

/** Ours and theirs for a scenario, as entity maps. */
function scenario(model, P, name, rnd) {
  const n = model.entities.size, f = name === 'large' ? 0.02 : 0.001;
  const count = (k) => Math.max(5, Math.round(n * f * k));
  const roots = shuffle(P.roots.slice(), rnd), points = shuffle(P.points.slice(), rnd), loose = shuffle(P.loose.slice(), rnd);
  const owner = P.owner === null ? '$' : '#' + P.owner;
  const maxId = model.maxId;
  const sides = [0, 1].map((side) => {
    const tag = side === 0 ? 'O' : 'T', e = new Map(P.recs), done = { renamed: [], moved: 0, deleted: 0, added: 0 };
    const take = (list, k) => list.slice(side * k, side * k + k);
    for (const [i, id] of take(roots, count(1)).entries()) {
      const sr = M.splitRecord(e.get(id));
      sr.attrs[2] = `'Renamed ${tag} ${i}'`;
      e.set(id, sr.type + '(' + sr.attrs.join(',') + ')');
      done.renamed.push(id);
    }
    for (const id of take(points, count(1))) {
      const sr = M.splitRecord(e.get(id)), xyz = sr.attrs[0].slice(1, -1).split(',');
      xyz[0] = withDot(Number(xyz[0]) + 0.5);
      e.set(id, sr.type + '((' + xyz.join(',') + '))');
      done.moved++;
    }
    for (const id of take(loose, count(0.5))) { e.delete(id); done.deleted++; }
    let next = maxId + 1;
    const add = (rec) => { e.set(next, rec); done.added++; return next++; };
    for (let i = 0; i < count(0.25); i++) {
      const target = roots[Math.floor(rnd() * roots.length)];
      const p1 = add("IFCPROPERTYSINGLEVALUE('Checked',$,IFCBOOLEAN(.T.),$)");
      const p2 = add(`IFCPROPERTYSINGLEVALUE('Note',$,IFCLABEL('Side ${tag} ${i}'),$)`);
      const ps = add(`IFCPROPERTYSET('${guid(rnd)}',${owner},'Pset_Review',$,(#${p1},#${p2}))`);
      add(`IFCRELDEFINESBYPROPERTIES('${guid(rnd)}',${owner},$,$,(#${target}),#${ps})`);
    }
    if (P.contain !== null) {
      const c = M.splitRecord(e.get(P.contain)), members = refsOf(c.attrs[4]), copies = [];
      for (let i = 0; i < 2 && i < members.length; i++) {
        const m = M.splitRecord(e.get(members[(side * 2 + i) % members.length]));
        m.attrs[0] = `'${guid(rnd)}'`;
        if (m.attrs.length > 2) m.attrs[2] = `'Copy ${tag} ${i}'`;
        copies.push(add(m.type + '(' + m.attrs.join(',') + ')'));
      }
      c.attrs[4] = c.attrs[4].slice(0, -1) + copies.map((id) => ',#' + id).join('') + ')';
      e.set(P.contain, c.type + '(' + c.attrs.join(',') + ')');
    }
    return { e, done };
  });
  if (name === 'conflicts') {
    for (const [i, id] of sides[0].done.renamed.slice(0, 3).entries()) {
      const sr = M.splitRecord(sides[1].e.get(id));
      sr.attrs[2] = `'Conflict T ${i}'`;
      sides[1].e.set(id, sr.type + '(' + sr.attrs.join(',') + ')');
    }
  }
  return sides;
}

// ---------------------------------------------------------------------------------------------------- main

fs.mkdirSync(out, { recursive: true });
const rnd = prng(seed);
const sources = sizes.map((mb) => ({ label: 's' + mb, text: () => synthetic(mb, rnd) }))
  .concat(models.map((file, i) => ({ label: 'm' + (i + 1), text: () => fs.readFileSync(file, 'utf8') })));
const manifest = { seed, version: M.version, cases: [] };
for (const src of sources) {
  const raw = src.text(), model = M.parse(raw), baseText = M.serialize(model);
  const P = pools(model);
  const schema = (model.header.find((h) => h.startsWith('FILE_SCHEMA')) || '').replace(/^FILE_SCHEMA\(\('?|'?\)\)$/g, '');
  for (const name of ['small', 'large', 'conflicts']) {
    const [o, t] = scenario(model, P, name, rnd);
    const text = (e) => M.serialize({ header: model.header, entities: e, dataParams: model.dataParams, eol: model.eol });
    const oursText = text(o.e), theirsText = text(t.e);
    const r = M.merge(baseText, oursText, theirsText);
    const dir = path.join(out, src.label + '-' + name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'base.ifc'), baseText);
    fs.writeFileSync(path.join(dir, 'ours.ifc'), oursText);
    fs.writeFileSync(path.join(dir, 'theirs.ifc'), theirsText);
    const c = { case: path.basename(dir), model: src.label, source: sha(raw), schema, entities: model.entities.size,
      scenario: name, mb: [baseText, oursText, theirsText].map((x) => +(x.length / 1e6).toFixed(1)),
      sha256: { base: sha(baseText), ours: sha(oursText), theirs: sha(theirsText) },
      edits: { ours: { ...o.done, renamed: o.done.renamed.length }, theirs: { ...t.done, renamed: t.done.renamed.length } },
      result: { ok: r.ok, conflicts: r.conflicts.length, renumbered: r.renumbered.length, setMerges: r.stats.setMerges,
        merged: r.ok ? sha(r.text) : null } };
    manifest.cases.push(c);
    console.log(`${c.case}: ${c.entities} entities, ${c.mb.join('/')} MB, ${r.ok ? 'merges' : r.conflicts.length + ' conflicts'}, ` +
      `${c.result.renumbered} renumbered, ${c.result.setMerges} set merges`);
  }
}
fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
