// Rough timing on a synthetic model of walls, generated in memory (nothing is written to disk).
// Run with: node test/bench.js [megabytes, default 50]
// Base: N walls of ten records each in one storey. Ours renames every 100th wall and adds 1000 walls; theirs changes
// the description of other walls, deletes 500 walls and adds 1000 walls with the same new ids, so ours is renumbered
// and the storey's containment list (N members) is merged as a set.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ctx = vm.createContext({ performance });
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'ifcmerge.js'), 'utf8'), ctx);
const M = ctx.IfcMerge;

const targetMb = Number(process.argv[2]) || 50;
const guid = (n) => '1Bench' + String(n).padStart(16, '0');
const HEAD = ['ISO-10303-21;', 'HEADER;', "FILE_DESCRIPTION(('ViewDefinition [DesignTransferView]'),'2;1');",
  "FILE_NAME('bench.ifc','2026-11-01T10:00:00',('Author'),('Organisation'),'bench','bench','');", "FILE_SCHEMA(('IFC4'));",
  'ENDSEC;', 'DATA;',
  "#1=IFCOWNERHISTORY($,$,$,.ADDED.,$,$,$,1793527200);", '#11=IFCCARTESIANPOINT((0.,0.,0.));',
  '#12=IFCDIRECTION((0.,0.,1.));', '#13=IFCDIRECTION((1.,0.,0.));', '#14=IFCAXIS2PLACEMENT3D(#11,#12,#13);',
  "#15=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#14,$);",
  "#16=IFCGEOMETRICREPRESENTATIONSUBCONTEXT('Body','Model',*,*,*,*,#15,$,.MODEL_VIEW.,$);",
  '#24=IFCLOCALPLACEMENT($,#14);', "#25=IFCBUILDINGSTOREY('" + guid(0) + "',#1,'Storey',$,$,#24,$,$,.ELEMENT.,0.);"];
const FIRST = 100;

function wallLines(w, k, name, desc) {
  return [
    `#${w}=IFCCARTESIANPOINT((${k % 1000 * 100}.,${Math.floor(k / 1000) * 100}.,0.));`,
    `#${w + 1}=IFCAXIS2PLACEMENT3D(#${w},#12,#13);`,
    `#${w + 2}=IFCLOCALPLACEMENT(#24,#${w + 1});`,
    `#${w + 3}=IFCCARTESIANPOINT((2000.,100.));`,
    `#${w + 4}=IFCAXIS2PLACEMENT2D(#${w + 3},$);`,
    `#${w + 5}=IFCRECTANGLEPROFILEDEF(.AREA.,$,#${w + 4},4000.,200.);`,
    `#${w + 6}=IFCEXTRUDEDAREASOLID(#${w + 5},#14,#12,2500.);`,
    `#${w + 7}=IFCSHAPEREPRESENTATION(#16,'Body','SweptSolid',(#${w + 6}));`,
    `#${w + 8}=IFCPRODUCTDEFINITIONSHAPE($,$,(#${w + 7}));`,
    `#${w + 9}=IFCWALL('${guid(k + 1)}',#1,'${name}',${desc},$,#${w + 2},#${w + 8},$,.STANDARD.);`
  ];
}

/** Builds a file: n walls, with edit(k) giving [name, desc] or null to delete, and extra walls appended. */
function build(n, edit, extra) {
  const parts = HEAD.slice(), members = [];
  for (let k = 0; k < n; k++) {
    const e = edit(k);
    if (e === null) continue;
    const w = FIRST + k * 10;
    parts.push(...wallLines(w, k, e[0], e[1]));
    members.push('#' + (w + 9));
  }
  const relId = FIRST + n * 10;
  const ex = [];
  for (let j = 0; j < extra.count; j++) {
    const w = relId + 1 + j * 10;
    ex.push(...wallLines(w, n + j + extra.offset, extra.prefix + ' ' + j, '$'));
    members.push('#' + (w + 9));
  }
  parts.push(`#${relId}=IFCRELCONTAINEDINSPATIALSTRUCTURE('${guid(999999)}',#1,$,$,(${members.join(',')}),#25);`);
  parts.push(...ex, 'ENDSEC;', 'END-ISO-10303-21;', '');
  return parts.join('\n');
}

const perWall = wallLines(FIRST, 1, 'Wall 1', '$').join('\n').length + 8;
const n = Math.round(targetMb * 1e6 / perWall);
const name = (k) => 'Wall ' + k;
let t = performance.now();
const base = build(n, (k) => [name(k), '$'], { count: 0, offset: 0, prefix: '' });
const ours = build(n, (k) => [k % 100 === 0 ? name(k) + ' (ours)' : name(k), '$'], { count: 1000, offset: 0, prefix: 'Ours' });
const theirs = build(n, (k) => (k % 100 === 7 ? null : [name(k), k % 100 === 50 ? "'Changed by theirs'" : '$']),
  { count: 1000, offset: 5000, prefix: 'Theirs' });
const gen = performance.now() - t;

const mb = (s) => (s.length / 1e6).toFixed(1) + ' MB';
const heap = () => (process.memoryUsage().heapUsed / 1e6).toFixed(0) + ' MB heap';
console.log(`walls: ${n}; base ${mb(base)}, ours ${mb(ours)}, theirs ${mb(theirs)}; generated in ${gen.toFixed(0)} ms`);

const time = (label, fn) => {
  const t0 = performance.now();
  const r = fn();
  console.log(`${label}: ${(performance.now() - t0).toFixed(0)} ms (${heap()})`);
  return r;
};

const B = time('parse base', () => M.parse(base));
const O = time('parse ours', () => M.parse(ours));
const T = time('parse theirs', () => M.parse(theirs));
console.log(`entities: base ${B.entities.size}, ours ${O.entities.size}, theirs ${T.entities.size}`);
time('parse base in 1 MB chunks', () => {
  const p = M.createParser();
  for (let i = 0; i < base.length; i += 1 << 20) p.push(base.slice(i, i + (1 << 20)));
  return p.end();
});
time('serialize base', () => M.serialize(B));
const r = time('merge parsed models (incl. serialize)', () => M.merge(B, O, T));
console.log('  stats: ' + JSON.stringify(r.stats));
const r2 = time('merge from texts (parse + merge + serialize)', () => M.merge(base, ours, theirs));
console.log(`  ok ${r2.ok}, output ${mb(r2.text || '')}, same as from models: ${r2.text === r.text}`);
