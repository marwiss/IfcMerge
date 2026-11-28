// Runs every corpus case against src/ifcmerge.js, plus property checks. Node is only a local check: the library is a
// classic browser script, and it is loaded here the way a page or worker would run it, as a script in its own context.
// Run with: node test/run.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const CORPUS = path.join(ROOT, 'corpus');

function load() {
  const ctx = vm.createContext({ performance });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', 'ifcmerge.js'), 'utf8'), ctx, { filename: 'ifcmerge.js' });
  return ctx.IfcMerge;
}

const M = load();
let failures = 0, checks = 0;
const json = (x) => JSON.stringify(x);

function check(name, cond, detail) {
  checks++;
  if (cond) return true;
  failures++;
  console.log('  FAIL ' + name + (detail ? ': ' + detail : ''));
  return false;
}

/** The conflicts with ours and theirs exchanged, as a sorted list of JSON strings (a set). */
function conflictSet(list, swap) {
  return list.map((c) => {
    const x = Object.assign({}, c);
    if (swap) { x.ours = c.theirs; x.theirs = c.ours; }
    return json(x);
  }).sort();
}

/** First line where two texts differ, for the report. */
function firstDiff(a, b) {
  const x = (a || '').split('\n'), y = (b || '').split('\n');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] !== y[i]) return 'line ' + (i + 1) + ': got ' + json(x[i]) + ', expected ' + json(y[i]);
  }
  return 'texts are equal';
}

/** Every reference in the text whose target is in base must be in the text too. */
function missingBaseRefs(text, base) {
  const m = M.parse(text), missing = [];
  for (const rec of m.entities.values()) {
    for (const tok of rec.replace(/'(?:[^']|'')*'/g, "''").match(/#\d+/g) || []) {
      const id = Number(tok.slice(1));
      if (!m.entities.has(id) && base.entities.has(id)) missing.push(id);
    }
  }
  return missing;
}

function runCase(dir) {
  const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
  const info = JSON.parse(read('case.json'));
  const base = read('base.ifc'), ours = read('ours.ifc'), theirs = read('theirs.ifc');
  const before = failures;
  console.log(info.name);
  const r = M.merge(base, ours, theirs, info.options);

  if (info.expected === 'merged') {
    const expected = read('expected.ifc');
    check('merges', r.ok && r.conflicts.length === 0, json(r.conflicts));
    check('equals expected.ifc', r.text === expected, firstDiff(r.text, expected));
    check('expected.ifc is canonical', M.serialize(M.parse(expected)) === expected);
  } else {
    check('fails', !r.ok && r.text === null);
    check('conflicts as in case.json', json(r.conflicts) === json(info.conflicts), json(r.conflicts));
    const p = M.merge(base, ours, theirs, Object.assign({}, info.options, { partial: true }));
    check('partial: same conflicts', json(p.conflicts) === json(r.conflicts));
    check('partial: text written', typeof p.text === 'string');
    if (typeof p.text === 'string') {
      const missing = missingBaseRefs(p.text, M.parse(base));
      check('partial: no reference to a deleted entity', missing.length === 0, missing.join(','));
    }
  }

  // Determinism.
  const again = M.merge(base, ours, theirs, info.options);
  check('deterministic', again.text === r.text && json(again.conflicts) === json(r.conflicts));

  // Properties: merge(base, x, base) = x, merge(base, base, x) = x, merge(base, x, x) = x (canonical, base's line breaks).
  const eol = M.parse(base).eol;
  for (const [name, x] of [['ours', ours], ['theirs', theirs]]) {
    const canon = M.serialize(Object.assign({}, M.parse(x), { eol }));
    const a = M.merge(base, x, base), b = M.merge(base, base, x), c = M.merge(base, x, x);
    check('merge(base, ' + name + ', base) = ' + name, a.ok && a.text === canon, firstDiff(a.text, canon));
    check('merge(base, base, ' + name + ') = ' + name, b.ok && b.text === canon, firstDiff(b.text, canon));
    check('merge(base, ' + name + ', ' + name + ') = ' + name, c.ok && c.text === canon, firstDiff(c.text, canon));
  }

  // Swapping ours and theirs gives the same set of conflicts; with renumber swapped too, the same text.
  const s = M.merge(base, theirs, ours, info.options);
  check('swapped: same conflicts', json(conflictSet(s.conflicts, true)) === json(conflictSet(r.conflicts, false)),
    json(s.conflicts));
  const s2 = M.merge(base, theirs, ours, Object.assign({}, info.options, { renumber: 'theirs' }));
  check('swapped with renumber "theirs": same text', s2.text === r.text, firstDiff(s2.text, r.text));

  // Reading in chunks gives the same model as reading at once.
  for (const size of [1, 13, 4096]) {
    const p = M.createParser();
    for (let i = 0; i < ours.length; i += size) p.push(ours.slice(i, i + size));
    check('chunked parse (' + size + ')', M.serialize(p.end()) === M.serialize(M.parse(ours)));
  }

  // Reference results from ifcmerge, when present, are reported but do not fail the run.
  const refIfc = path.join(dir, 'reference.ifc'), refTxt = path.join(dir, 'reference.txt');
  if (fs.existsSync(refIfc)) {
    const canon = M.serialize(Object.assign({}, M.parse(read('reference.ifc')), { eol }));
    const same = info.expected === 'merged' && canon === read('expected.ifc');
    console.log('  reference.ifc: ' + (same ? 'same as expected.ifc' : 'differs, ' + firstDiff(canon, info.expected === 'merged' ? read('expected.ifc') : '')));
  } else if (fs.existsSync(refTxt)) {
    console.log('  reference.txt: ifcmerge reported a failure' + (info.expected === 'conflict' ? ' (as expected)' : ' (we merge)'));
  }

  console.log(failures === before ? '  ok' : '  FAILED');
}

function parserChecks() {
  console.log('parser');
  const head = "ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION((''),'2;1');\nFILE_NAME('','',(''),(''),'','','');\nFILE_SCHEMA(('IFC4'));\nENDSEC;\n";
  const file = (data) => head + 'DATA;\n' + data + '\nENDSEC;\nEND-ISO-10303-21;\n';
  const throws = (name, text, pattern) => {
    let msg = null;
    try { M.parse(text); } catch (e) { msg = e.message; }
    check(name, msg !== null && pattern.test(msg), msg || 'no error');
  };
  throws('duplicate id', file('#1=IFCA($);\n#1=IFCB($);'), /Duplicate entity id #1/);
  throws('unterminated string', file("#1=IFCA('abc);"), /Unexpected end of input/);
  throws('missing end', head + 'DATA;\n#1=IFCA($);\nENDSEC;\n', /Missing END-ISO-10303-21/);
  throws('second DATA section', head + 'DATA;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n', /Only one DATA section/);
  throws('bad record', file('#1=IFCA;'), /Bad record for #1/);
  const m = M.parse(file("#1 = IFCA( 'a '' b;c /*x*/' , /* note */ (#2 ,\n #3) ) ;\n#2=IFCB(.T.,$,*);#3=(IFCC()IFCD(1.));"));
  check('canonical record', m.entities.get(1) === "IFCA('a '' b;c /*x*/',(#2,#3))", m.entities.get(1));
  check('two records on one line', m.entities.get(2) === 'IFCB(.T.,$,*)' && m.entities.get(3) === '(IFCC()IFCD(1.))');
  check('text after END is ignored', M.parse(file('#1=IFCA($);') + "trailing 'garbage").entities.size === 1);
  check('byte order mark', M.parse('﻿' + file('#1=IFCA($);')).entities.size === 1);
  const crlf = M.parse(file('#1=IFCA($);').replace(/\n/g, '\r\n'));
  check('line breaks of the input', crlf.eol === '\r\n' && M.serialize(crlf).indexOf('\r\n') > 0);
  console.log('  ok');
}

parserChecks();
const dirs = fs.readdirSync(CORPUS).filter((d) => fs.existsSync(path.join(CORPUS, d, 'case.json'))).sort();
for (const d of dirs) runCase(path.join(CORPUS, d));
console.log('\n' + dirs.length + ' cases, ' + checks + ' checks, ' + failures + ' failures');
process.exit(failures === 0 ? 0 : 1);
