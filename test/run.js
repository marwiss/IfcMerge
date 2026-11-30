// Runs every corpus case against src/ifc3way.js, plus property checks. Node is only a local check: the library is a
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
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', 'ifc3way.js'), 'utf8'), ctx, { filename: 'ifc3way.js' });
  return ctx.Ifc3Way;
}

const M = load(), Lib = M;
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
    if (swap) {
      x.ours = c.theirs; x.theirs = c.ours;
      if (c.deletedBy === 'ours' || c.deletedBy === 'theirs') x.deletedBy = c.deletedBy === 'ours' ? 'theirs' : 'ours';
      if (c.duplicateIfKept) x.duplicateIfKept = c.duplicateIfKept.map((d) => Object.assign({}, d, { side: d.side === 'ours' ? 'theirs' : 'ours' }));
    }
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

/**
 * What merging x against base with base or x on the other side must give, worked out here apart from the library
 * (rules 4.4, 5.1, 9.5): a conflict on the whole file when x changed FILE_SCHEMA or moved most of base's GlobalIds;
 * otherwise a conflict on each record that x changed into another instance (another GlobalId, or another class
 * without one), when the other side is base; otherwise x, with only the highest guard kept, and only where needed.
 */
function alone(base, x) {
  const gid = (r) => { const m = /^[A-Za-z0-9_]+\(('[0-9A-Za-z_$]{22}')[,)]/.exec(r); return m ? m[1] : null; };
  const cls = (r) => (r[0] === '(' ? (r.match(/(?:^\(|\))([A-Za-z0-9_]+)\(/g) || []).join('') : r.slice(0, r.indexOf('(')))
    .replace(/[a-z]+/g, (s) => s.toUpperCase());
  const schema = (m) => m.header.find((h) => /^FILE_SCHEMA\(/i.test(h)) || null;
  if (schema(base) !== schema(x)) return { file: 'schema', section: 'header' };
  const at = (m) => { const out = new Map(); for (const [id, r] of m.entities) { const g = gid(r); if (g !== null) out.set(g, id); } return out; };
  const gb = at(base), gx = at(x);
  let shared = 0, away = 0;
  for (const [g, id] of gb) if (gx.has(g)) { shared++; if (gx.get(g) !== id) away++; }
  if (away * 2 > shared && away > 0) return { file: 'rewritten', section: 'data' };
  const reborn = [];
  for (const [id, b] of base.entities) {
    const r = x.entities.get(id);
    if (r === undefined || r === b) continue;
    if (gid(b) !== null ? gid(r) !== gid(b) : cls(r) !== cls(b)) reborn.push(id);
  }
  // Guards: loose IFCDOCUMENTREFERENCE records named 'StepIdGuard' with digits as Identification.
  const guards = (m) => {
    const out = [];
    for (const [id, r] of m.entities) {
      const g = /^IFCDOCUMENTREFERENCE\([^,']*,' *([0-9]{1,15}) *','StepIdGuard'[,)]/.exec(r.replace(/^[a-z]+/i, (s) => s.toUpperCase()));
      if (g === null) continue;
      const used = Array.from(m.entities).some(([k, q]) => k !== id && new RegExp('#' + id + '(?![0-9])').test(q.replace(/'(?:[^']|'')*'/g, "''")));
      if (!used) out.push({ id, value: Number(g[1]), rec: r });
    }
    return out;
  };
  const all = guards(base).concat(guards(x));
  const own = new Set(guards(x).map((g) => g.id));
  const kept = new Map(Array.from(x.entities).filter(([id]) => !own.has(id)));
  let best = null;
  for (const g of all) {
    const key = [Math.max(g.id, g.value), g.id, g.value];
    if (best === null || key[0] > best.key[0] || (key[0] === best.key[0] && (key[1] > best.key[1] || (key[1] === best.key[1] && key[2] > best.key[2])))) best = { ...g, key };
  }
  if (best !== null) {
    const top = Math.max(0, ...kept.keys());
    if (top < best.key[0] && !kept.has(best.id)) kept.set(best.id, best.rec);
  }
  return { reborn, entities: kept };
}

/** Rules 10.3 for a file of edition 1 or 2, as all corpus files are: each run of raw characters in a string escaped. */
function escapeRaw(text) {
  return text.replace(/'(?:[^']|'')*'/g, (s) => s.replace(/[^\x00-\x7f]+/g, (run) => {
    const cps = Array.from(run, (c) => c.codePointAt(0)), wide = cps.some((c) => c > 0xffff);
    return (wide ? '\\X4\\' : '\\X2\\') + cps.map((c) => c.toString(16).toUpperCase().padStart(wide ? 8 : 4, '0')).join('') + '\\X0\\';
  }));
}

function runCase(dir) {
  const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
  const info = JSON.parse(read('case.json'));
  // The inputs as bytes, as a file is read (rules 2.6); the results' bytes as text, to compare.
  const bytes = (f) => fs.readFileSync(path.join(dir, f));
  const base = bytes('base.ifc');
  let ours = bytes('ours.ifc'), theirs = bytes('theirs.ifc');
  const asText = (x) => (x === null || typeof x === 'string' ? x : Buffer.from(x).toString('utf8'));
  const M = Object.assign({}, Lib, {
    merge(...a) {
      const r = Lib.merge(...a);
      r.text = asText(r.text);
      if (Array.isArray(r.chunks)) r.chunks = r.chunks.map(asText);
      return r;
    }
  });
  const before = failures;
  console.log(info.name);
  // A side written anew is aligned to base first (rules 14); the aligned text is then that side.
  if (info.align) {
    const a = Lib.align(base, info.align === 'ours' ? ours : theirs);
    check('align: stats as in case.json', json(a.stats) === json(info.alignStats), json(a.stats));
    check('align: bytes in give bytes', a.text instanceof Uint8Array || Object.prototype.toString.call(a.text) === '[object Uint8Array]');
    const again = Lib.align(base, info.align === 'ours' ? ours : theirs);
    check('align: deterministic', Buffer.from(again.text).equals(Buffer.from(a.text)));
    const aligned = Buffer.from(a.text);
    // The map, the model and the progress are other forms of the same result.
    const shares = [];
    const b = Lib.align(base, info.align === 'ours' ? ours : theirs, { withMap: true, asModel: true, onProgress: (s) => shares.push(s) });
    const sideIds = Array.from(Lib.parse(info.align === 'ours' ? ours : theirs).entities.keys()).sort((x, y) => x - y);
    const alignedModel = Lib.parse(aligned);
    check('align: map of every side record in ascending side ids', json(b.map.map((p) => p[0])) === json(sideIds)
      && b.map.every(([s, n]) => alignedModel.entities.has(n)), json(b.map).slice(0, 200));
    check('align: asModel gives the aligned text as a model', b.text === null && Lib.serialize(b.model) === asText(aligned));
    check('align: progress rises to 1', shares.length > 1 && shares.every((s, k) => k === 0 || s >= shares[k - 1]) && shares[shares.length - 1] === 1, json(shares));
    if (info.align === 'ours') ours = aligned; else theirs = aligned;
    const inPlace = Lib.merge(base, aligned, base);
    check('align: the aligned side is an edit in place (no conflict on the file)', !inPlace.conflicts.some((c) => c.kind === 'file'), json(inPlace.conflicts));
  }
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
    const whole = r.conflicts.some((k) => k.kind === 'file');
    check(whole ? 'partial: no text for a conflict on the file' : 'partial: text written', whole ? p.text === null : typeof p.text === 'string');
    if (typeof p.text === 'string') {
      const missing = missingBaseRefs(p.text, M.parse(base));
      check('partial: no reference to a deleted entity', missing.length === 0, missing.join(','));
    }
    const stated = fs.existsSync(path.join(dir, 'partial.ifc')) ? read('partial.ifc') : null;
    check(whole ? 'no partial.ifc for a conflict on the file' : 'partial: equals partial.ifc', whole ? stated === null
      : stated !== null && p.text === stated, stated === null ? 'partial.ifc missing' : firstDiff(p.text, stated));
  }

  check('resolved as in case.json', json(r.resolved) === json(info.resolved || []), json(r.resolved));
  // The inputs' encodings, the output's edition and the strings written again (rules 2.6, 10.2, 10.3).
  if (info.stats) {
    const got = { encodings: { base: r.stats.encodings.base.encoding, ours: r.stats.encodings.ours.encoding,
      theirs: r.stats.encodings.theirs.encoding }, edition: r.stats.edition, reencoded: r.stats.reencoded };
    check('stats as in case.json', json(got) === json(info.stats), json(got));
  }
  // Texts in give the same as bytes in, where the files are UTF-8.
  const utf8 = (b) => { try { new TextDecoder('utf-8', { fatal: true }).decode(b); return true; } catch (e) { return false; } };
  if (utf8(base) && utf8(ours) && utf8(theirs)) {
    const tx = M.merge(base.toString('utf8'), ours.toString('utf8'), theirs.toString('utf8'), Object.assign({}, info.options, { partial: true }));
    const bx = M.merge(base, ours, theirs, Object.assign({}, info.options, { partial: true }));
    check('text in gives the same as bytes', tx.text === bx.text && json(tx.conflicts) === json(bx.conflicts), firstDiff(tx.text, bx.text));
  }

  // The renumbering and its side, and the largest id: of the three files and of the new ids.
  check('renumbered as in case.json', json(r.renumbered) === json(info.renumbered), json(r.renumbered));
  const side = info.renumbered.length === 0 ? null : info.options && info.options.renumber === 'theirs' ? 'theirs' : 'ours';
  check('stats.renumberedSide', r.stats.renumberedSide === side, String(r.stats.renumberedSide));
  const top = Math.max(M.parse(base).maxId, M.parse(ours).maxId, M.parse(theirs).maxId, ...r.renumbered.map((p) => p[1]));
  check('stats.maxId', r.stats.maxId === top && r.stats.renumbered === r.renumbered.length, String(r.stats.maxId));

  // Determinism.
  const again = M.merge(base, ours, theirs, info.options);
  check('deterministic', again.text === r.text && json(again.conflicts) === json(r.conflicts));
  // Models parsed once can be passed again: merge and align leave their inputs unchanged.
  {
    const PB = Lib.parse(base), PO = Lib.parse(ours), PT = Lib.parse(theirs);
    const before = [PB, PO, PT].map((m) => Lib.serialize(m) + json(m.header) + m.maxId);
    Lib.merge(PB, PO, PT, Object.assign({}, info.options, { chunks: true, partial: true }));
    const a = Lib.align(PB, PO, { asModel: true, withMap: true });
    const again2 = M.merge(PB, PO, PT, info.options);
    const aligned = M.merge(PB, a.model, PT, Object.assign({}, info.options, { partial: true }));
    const fresh = M.merge(Lib.parse(base), Lib.align(Lib.parse(base), Lib.parse(ours), { asModel: true }).model, Lib.parse(theirs),
      Object.assign({}, info.options, { partial: true }));
    check('models passed again give the same results and stay unchanged', again2.text === r.text
      && json(again2.conflicts) === json(r.conflicts) && aligned.text === fresh.text && json(aligned.conflicts) === json(fresh.conflicts)
      && json(before) === json([PB, PO, PT].map((m) => Lib.serialize(m) + json(m.header) + m.maxId)));
  }

  // Properties: merge(base, x, base) = x, merge(base, base, x) = x, merge(base, x, x) = x (canonical, base's line breaks),
  // except where alone() says otherwise.
  const eol = M.parse(base).eol;
  const kinds = (r) => json(r.conflicts.map((k) => k.kind + ' ' + k.section + ' #' + k.id + ' ' + k.ours + ' ' + k.theirs));
  for (const [name, x] of info.forms ? [] : [['ours', ours], ['theirs', theirs]]) {
    const want = alone(M.parse(base), M.parse(x));
    const a = M.merge(base, x, base), b = M.merge(base, base, x), c = M.merge(base, x, x);
    if (want.file !== undefined) {
      const f = (o, t) => json(['file ' + want.section + ' #null ' + o + ' ' + t]);
      check('merge(base, ' + name + ', base): one conflict on the file', !a.ok && a.text === null && kinds(a) === f(want.file, null), kinds(a));
      check('merge(base, base, ' + name + '): one conflict on the file', !b.ok && b.text === null && kinds(b) === f(null, want.file), kinds(b));
      const both = json(['file ' + want.section + ' #null ' + want.file + ' null', 'file ' + want.section + ' #null null ' + want.file]);
      check('merge(base, ' + name + ', ' + name + '): a conflict on the file for each side', !c.ok && kinds(c) === both, kinds(c));
      continue;
    }
    // The output's edition is the lower of the two (rules 10.2), and below edition 3 raw characters are escaped (10.3).
    const lv = (m) => { const f = m.header.find((h) => /^FILE_DESCRIPTION\(/i.test(h)); const k = f && /'(\d+);(\d+)'\)$/.exec(f); return k ? [Number(k[1]), Number(k[2]), "'" + k[1] + ';' + k[2] + "'"] : [2, 1, null]; };
    const lb = lv(M.parse(base)), lx = lv(M.parse(x)), low = lx[0] < lb[0] || (lx[0] === lb[0] && lx[1] <= lb[1]) ? lx : lb;
    const header = M.parse(x).header.map((h) => (/^FILE_DESCRIPTION\(/i.test(h) && low[2] !== null ? h.replace(/'[^']*'\)$/, low[2] + ')') : h));
    const plain = M.serialize({ header, entities: want.entities, dataParams: M.parse(base).dataParams, eol });
    const canon = low[0] >= 4 ? plain : escapeRaw(plain);
    if (want.reborn.length === 0) {
      check('merge(base, ' + name + ', base) = ' + name, a.ok && a.text === canon, firstDiff(a.text, canon));
      check('merge(base, base, ' + name + ') = ' + name, b.ok && b.text === canon, firstDiff(b.text, canon));
    } else {
      const ids = (r) => json(r.conflicts.map((k) => k.kind + ' #' + k.id));
      const reborn = json(want.reborn.map((id) => 'entity #' + id));
      check('merge(base, ' + name + ', base): another instance on the same id is a conflict', !a.ok && ids(a) === reborn, ids(a));
      check('merge(base, base, ' + name + '): another instance on the same id is a conflict', !b.ok && ids(b) === reborn, ids(b));
    }
    check('merge(base, ' + name + ', ' + name + ') = ' + name, c.ok && c.text === canon, firstDiff(c.text, canon));
  }

  // Swapping ours and theirs gives the same set of conflicts; with renumber swapped too, the same text.
  const s = M.merge(base, theirs, ours, info.options);
  check('swapped: same conflicts', json(conflictSet(s.conflicts, true)) === json(conflictSet(r.conflicts, false)),
    json(s.conflicts));
  const flipped = info.options && info.options.renumber === 'theirs' ? 'ours' : 'theirs';
  const s2 = M.merge(base, theirs, ours, Object.assign({}, info.options, { renumber: flipped }));
  check('swapped with renumber "' + flipped + '": same text', s2.text === r.text, firstDiff(s2.text, r.text));

  // Reading in chunks gives the same model as reading at once.
  for (const size of [1, 13, 4096]) {
    const p = M.createParser();
    for (let i = 0; i < ours.length; i += size) p.push(ours.slice(i, i + size));
    check('chunked parse (' + size + ')', M.serialize(p.end()) === M.serialize(M.parse(ours)));
  }

  // Models read in chunks merge like texts, and output as chunks joins to the same text.
  const chunkedModel = (x) => { const p = M.createParser(); for (let i = 0; i < x.length; i += 13) p.push(x.slice(i, i + 13)); return p.end(); };
  const cm = M.merge(chunkedModel(base), chunkedModel(ours), chunkedModel(theirs), info.options);
  check('merge of chunk-read models', cm.text === r.text && json(cm.conflicts) === json(r.conflicts), firstDiff(cm.text, r.text));
  const ch = M.merge(base, ours, theirs, Object.assign({}, info.options, { chunks: true, partial: true }));
  const pt = M.merge(base, ours, theirs, Object.assign({}, info.options, { partial: true }));
  check('chunks join to the text', ch.text === null && (pt.text === null ? ch.chunks === null : ch.chunks.join('') === pt.text));

  // Resolved owner history turns into the same attribute conflicts with resolveOwnerHistory: false.
  if (r.resolved.length > 0) {
    const off = M.merge(base, ours, theirs, Object.assign({}, info.options, { resolveOwnerHistory: false }));
    const keys = (list) => json(list.map((c) => c.id + ' ' + c.attribute + ' ' + c.base + ' ' + c.ours + ' ' + c.theirs));
    check('resolveOwnerHistory: false gives conflicts', !off.ok && keys(off.conflicts) === keys(r.resolved),
      json(off.conflicts));
  }

  compareWithIfcmerge(dir, info, r, eol);
  console.log(failures === before ? '  ok' : '  FAILED');
}

// ---------------------------------------------------------------------------------------------------- ifcmerge

const tally = { agrees: [], differs: [], none: [] };

/** Our conflicts and ifcmerge's, both as comparable keys (its attribute index counts from 1, ours from 0). */
function oursKeys(conflicts) {
  return conflicts.map((c) => (c.kind === 'reference-to-deleted' ? 'deleted #' + c.ref
    : c.kind === 'attribute' ? 'attribute #' + c.id + ' ' + c.attribute : c.kind + ' #' + c.id)).filter((k, i, a) => a.indexOf(k) === i).sort();
}
function ifcmergeKeys(report) {
  const kind = { attribute_conflict: 'attribute', entity_deleted_and_modified: 'delete-modify', class_changed: 'entity',
    required_entity_deleted: 'deleted' };
  return report.conflicts.map((c) => (c.type === 'attribute_conflict' ? 'attribute #' + c.entity_id + ' ' + (c.attribute_index - 1)
    : (kind[c.type] || c.type) + ' #' + c.entity_id)).filter((k, i, a) => a.indexOf(k) === i).sort();
}

/**
 * Compares our result with ifcmerge's reference result, when there is one: the same merged file (after reading both
 * in canonical form), or a failure on the same conflicts. case.json says whether the case agrees or differs on purpose.
 */
function compareWithIfcmerge(dir, info, r, eol) {
  const refIfc = path.join(dir, 'reference.ifc'), refTxt = path.join(dir, 'reference.txt');
  const declared = info.ifcmerge || { agrees: null };
  let agrees = null, detail = '';
  if (fs.existsSync(refIfc)) {
    const raw = fs.readFileSync(refIfc, 'utf8');
    let canon = null;
    try { canon = M.serialize(Object.assign({}, M.parse(raw), { eol })); } catch (e) { detail = 'reference.ifc does not read: ' + e.message; }
    if (canon !== null) {
      agrees = r.ok && canon === r.text;
      detail = agrees ? (raw === r.text ? 'same file, byte for byte' : 'same file after canonical reading')
        : r.ok ? 'different file, ' + firstDiff(canon, r.text).replace(': got ', ': ifcmerge ').replace(', expected ', ', we ')
          : 'ifcmerge merges, we fail';
    } else agrees = false;
  } else if (fs.existsSync(refTxt)) {
    const txt = fs.readFileSync(refTxt, 'utf8'), at = txt.indexOf('{');
    const theirsKeys = at >= 0 ? ifcmergeKeys(JSON.parse(txt.slice(at))) : [];
    if (r.ok) { agrees = false; detail = 'ifcmerge fails (' + theirsKeys.join(', ') + '), we merge'; }
    else {
      const ourKeys = oursKeys(r.conflicts);
      agrees = json(ourKeys) === json(theirsKeys);
      detail = agrees ? 'both fail on ' + ourKeys.join(', ') : 'both fail, ifcmerge on ' + theirsKeys.join(', ') + '; we on ' + ourKeys.join(', ');
    }
  }
  if (agrees === null) {
    tally.none.push(info.name);
    console.log('  ifcmerge: no reference result' + (declared.reason ? ' (' + declared.reason + ')' : ''));
    return;
  }
  (agrees ? tally.agrees : tally.differs).push(info.name);
  if (agrees) console.log('  ifcmerge: agrees (' + detail + ')');
  else console.log('  ifcmerge: differs' + (declared.agrees === false ? ' on purpose' : '') + ' (' + detail + ')' +
    (declared.reason ? '\n    reason: ' + declared.reason : ''));
  check('ifcmerge ' + (declared.agrees ? 'agrees' : 'differs') + ' as case.json says', declared.agrees === agrees);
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

  // Sparse ids out of file order use the sorted lookup instead of the dense table.
  const sb = file('#9000000=IFCA(#3);\n#3=IFCB(1.);\n#5000000=IFCC($);');
  const so = file('#9000000=IFCA(#3);\n#3=IFCB(2.);\n#5000000=IFCC($);\n#9000001=IFCD(#5000000);');
  const st = file('#9000000=IFCA(#3);\n#3=IFCB(1.);\n#5000000=IFCC(.T.);\n#9000001=IFCE(#3);');
  const sm = M.merge(sb, so, st);
  const sx = file('#3=IFCB(2.);\n#5000000=IFCC(.T.);\n#9000000=IFCA(#3);\n#9000001=IFCE(#3);\n#9000002=IFCD(#5000000);');
  check('sparse ids: lookup', M.parse(sb).entities.get(5000000) === 'IFCC($)' && !M.parse(sb).entities.has(4));
  check('sparse ids: merge, sorted output and renumbering', sm.ok && sm.text === sx, firstDiff(sm.text, sx));
  throws('sparse ids: duplicate', file('#9000000=IFCA($);\n#3=IFCB($);\n#9000000=IFCC($);'), /Duplicate entity id #9000000/);

  // Ids have at most 15 digits, so that both versions hold them exactly (rules 2.5, 4.2).
  const big = 999999999999999, raised = (fn) => { try { fn(); return null; } catch (e) { return e; } };
  throws('id with 16 digits', file('#1000000000000000=IFCA($);'), /Entity id has more than 15 digits/);
  throws('id with 25 digits', file('#1234567890123456789012345=IFCA($);'), /Entity id has more than 15 digits/);
  check('id with 15 digits', M.parse(file('#' + big + '=IFCA($);')).entities.get(big) === 'IFCA($)');
  check('id with leading zeros past 15 digits', M.parse(file('#0000000000000000007=IFCA($);')).entities.get(7) === 'IFCA($)');
  const lb = file('#1=IFCA($);'), lo = file('#1=IFCA($);\n#2=IFCB($);'), lt = file('#1=IFCA($);\n#2=IFCC($);');
  const near = M.merge(lb, lo, lt, { idFloor: big - 9 });
  check('new ids up to 15 digits', near.ok && near.text.indexOf('#' + (big - 8) + '=IFCB($);') > 0, near.text);
  const over = raised(() => M.merge(lb, lo, lt, { idFloor: big }));
  check('new ids past 15 digits', over !== null && over.name === 'RangeError' && over.code === 'IFC3WAY_RANGE' && /New ids would have more than 15 digits/.test(over.message), String(over));
  const floor = raised(() => M.merge(lb, lo, lt, { idFloor: big + 1 }));
  check('id floor past 15 digits', floor !== null && floor.name === 'RangeError' && floor.code === 'IFC3WAY_RANGE' && /idFloor must be at most 999999999999999/.test(floor.message), String(floor));
  const handBig = raised(() => M.merge({ header: M.parse(lb).header, entities: new Map([[2 ** 60, 'IFCA()']]) }, lb, lb));
  check('hand-built id past 15 digits', handBig !== null && handBig.name === 'RangeError' && handBig.code === 'IFC3WAY_RANGE', String(handBig));
  // A side with an id far above base's dense ids merges without a table that large.
  const far = M.merge(lb, file('#1=IFCA($);\n#900000000000=IFCB($);'), lb);
  check('an added id far above the others', far.ok && far.text.indexOf('#900000000000=IFCB($);') > 0, far.text);
  // Unknown values of the options edition and strings (rules 13).
  const badEdition = raised(() => M.merge(lb, lo, lt, { edition: 'newest' }));
  check('unknown edition', badEdition !== null && badEdition.name === 'RangeError' && badEdition.code === undefined && /Unknown edition newest/.test(badEdition.message), String(badEdition));
  const badStrings = raised(() => M.merge(lb, lo, lt, { strings: 'raw' }));
  check('unknown strings', badStrings !== null && badStrings.name === 'RangeError' && badStrings.code === undefined && /Unknown strings raw/.test(badStrings.message), String(badStrings));

  // A hand-built model with a Map of records is accepted.
  const hand = { header: M.parse(sb).header, entities: new Map([[2, 'IFCB()'], [1, 'IFCA(#2)']]), dataParams: '', eol: '\n' };
  check('hand-built model', M.serialize(hand) === file('#1=IFCA(#2);\n#2=IFCB();') && M.merge(hand, hand, hand).text === M.serialize(hand));
  console.log('  ok');
}

/** Attribute names in conflicts (rules 9.1): by the schema that base names, in the header by ISO 10303-21. */
function nameChecks() {
  console.log('attribute names');
  const file = (schema, author, type, name, last) => "ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION((''),'2;1');\n" +
    "FILE_NAME('','',('" + author + "'),(''),'','','');\nFILE_SCHEMA(('" + schema + "'));\nENDSEC;\nDATA;\n#1=" + type +
    "('0aBcDeFgHiJkLmNoPqRsTu',$,'" + name + "',$,$,$,$,$," + last + ');\nENDSEC;\nEND-ISO-10303-21;\n';
  // Both sides change the author, the wall's name (2) and its last attribute (8: PredefinedType from IFC4 on;
  // IfcWall has only eight attributes in IFC2X3).
  for (const [schema, type, want] of [['IFC4', 'IFCWALL', ['Name', 'PredefinedType']],
    ['IFC4X3_ADD2', 'IFCWALL', ['Name', 'PredefinedType']], ['IFC2X3', 'IFCWALL', ['Name', null]],
    ['ifc4', 'IfcWall', ['Name', 'PredefinedType']], ['IFC4X1', 'IFCWALL', [null, null]],
    ['IFC4', 'IFCNOSUCHTYPE', [null, null]]]) {
    const r = M.merge(file(schema, '', type, 'a', '.STANDARD.'), file(schema, 'x', type, 'b', '.MOVABLE.'),
      file(schema, 'y', type, 'c', '.PARTITIONING.'));
    const got = r.conflicts.map((c) => c.attributeName);
    check('names in ' + schema + ' for ' + type, json(got) === json(['author', ...want]), json(got));
  }
  console.log('  ok');
}

parserChecks();
nameChecks();
const dirs = fs.readdirSync(CORPUS).filter((d) => fs.existsSync(path.join(CORPUS, d, 'case.json'))).sort();
for (const d of dirs) runCase(path.join(CORPUS, d));
console.log('\nifcmerge reference: ' + tally.agrees.length + ' agree, ' + tally.differs.length + ' differ on purpose (' +
  tally.differs.map((n) => n.slice(0, 2)).join(', ') + '), ' + tally.none.length + ' without a reference (' +
  tally.none.map((n) => n.slice(0, 2)).join(', ') + ')');
console.log(dirs.length + ' cases, ' + checks + ' checks, ' + failures + ' failures');
process.exit(failures === 0 ? 0 : 1);
