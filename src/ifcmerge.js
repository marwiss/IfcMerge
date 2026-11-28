/*
 * IfcMerge: a simple three-way merge of IFC STEP data (ISO 10303-21), entity instance by entity instance.
 *
 * A classic script: no modules, no imports, no DOM. It runs in a browser page, in a Web Worker (importScripts) and in
 * Node's vm module, and defines one global, IfcMerge, with parse, createParser, merge and serialize.
 * The rules it implements are written down in docs/rules.md; section numbers in the comments refer to that file.
 * The method follows the ifcmerge whitepaper (see README.md); no code was taken from ifcmerge.
 */
(function (root) {
  'use strict';

  const VERSION = '0.1.0';

  // Character codes.
  const HASH = 35, QUOTE = 39, OPEN = 40, CLOSE = 41, STAR = 42, COMMA = 44, SLASH = 47, SEMI = 59, EQUALS = 61;

  /** @returns {Error} a parse error that names the line. */
  function parseError(message, line) {
    const e = new Error(message + ' (line ' + line + ')');
    e.code = 'IFCMERGE_PARSE';
    e.line = line;
    return e;
  }

  /**
   * Index of the apostrophe that closes the string opened at `i`, or -1 when the text ends first (rules 2.3).
   * Two apostrophes in a row are an escaped apostrophe; backslash sequences are kept as they are.
   */
  function stringEnd(text, i, n) {
    let k = i + 1;
    for (;;) {
      k = text.indexOf("'", k);
      if (k < 0 || k + 1 >= n) return -1;
      if (text.charCodeAt(k + 1) !== QUOTE) return k;
      k += 2;
    }
  }

  let scanDirty = false;

  /**
   * Finds the semicolon that ends the statement starting at `i`, or -1 when the text ends first. Sets scanDirty when
   * the statement holds whitespace or comments outside strings, which the canonical form removes (rules 2.4).
   */
  function scanStatement(text, i, n) {
    let dirty = false;
    for (let j = i; j < n;) {
      const c = text.charCodeAt(j);
      if (c === SEMI) { scanDirty = dirty; return j; }
      if (c === QUOTE) {
        const k = stringEnd(text, j, n);
        if (k < 0) return -1;
        j = k + 1;
        continue;
      }
      if (c <= 32) dirty = true;
      else if (c === SLASH) {
        if (j + 1 >= n) return -1;
        if (text.charCodeAt(j + 1) === STAR) {
          const k = text.indexOf('*/', j + 2);
          if (k < 0) return -1;
          dirty = true;
          j = k + 2;
          continue;
        }
      }
      j++;
    }
    return -1;
  }

  /** The canonical text of text[s, e): whitespace and comments outside strings removed, strings kept as written. */
  function canonical(text, s, e) {
    let out = '', seg = s, j = s;
    while (j < e) {
      const c = text.charCodeAt(j);
      if (c === QUOTE) { j = stringEnd(text, j, e + 1) + 1; continue; }
      if (c <= 32 || (c === SLASH && text.charCodeAt(j + 1) === STAR)) {
        if (j > seg) out += text.slice(seg, j);
        j = c <= 32 ? j + 1 : text.indexOf('*/', j + 2) + 2;
        seg = j;
        continue;
      }
      j++;
    }
    if (e > seg) out += text.slice(seg, e);
    return out;
  }

  /**
   * A push parser: feed the file in chunks of any size with push(text), then call end() for the model.
   * @returns {{push: function(string): void, end: function(): Model}}
   */
  function createParser() {
    const entities = new Map();
    const header = [];
    let dataParams = null, eol = null, maxId = 0;
    // 0 before ISO-10303-21, 1 before HEADER, 2 in HEADER, 3 between sections, 4 in DATA, 5 after END-ISO-10303-21.
    let state = 0, dataSections = 0;
    let carry = '', line = 1, started = false;

    function lineAt(text, pos) {
      let l = line;
      for (let k = text.indexOf('\n'); k >= 0 && k < pos; k = text.indexOf('\n', k + 1)) l++;
      return l;
    }

    function statement(text, s, e, dirty) {
      if (state === 4 && text.charCodeAt(s) === HASH) {
        let k = s + 1, id = 0;
        for (; k < e; k++) {
          const c = text.charCodeAt(k);
          if (c < 48 || c > 57) break;
          id = id * 10 + (c - 48);
        }
        let rec;
        if (k > s + 1 && !dirty && text.charCodeAt(k) === EQUALS) rec = text.slice(k + 1, e);
        else {
          const st = canonical(text, s, e);
          const q = st.indexOf('=');
          if (k === s + 1 || q < 0 || q !== k - s) throw parseError('Bad entity instance name', lineAt(text, s));
          rec = st.slice(q + 1);
        }
        if (rec.indexOf('(') < 0 || rec.charCodeAt(rec.length - 1) !== CLOSE) {
          throw parseError('Bad record for #' + id, lineAt(text, s));
        }
        const size = entities.size;
        entities.set(id, rec);
        if (entities.size === size) throw parseError('Duplicate entity id #' + id, lineAt(text, s));
        if (id > maxId) maxId = id;
        return;
      }
      const st = dirty ? canonical(text, s, e) : text.slice(s, e);
      switch (state) {
        case 0:
          if (st !== 'ISO-10303-21') throw parseError('Expected ISO-10303-21;', lineAt(text, s));
          state = 1;
          return;
        case 1:
          if (st !== 'HEADER') throw parseError('Expected HEADER;', lineAt(text, s));
          state = 2;
          return;
        case 2:
          if (st === 'ENDSEC') { state = 3; return; }
          if (st.indexOf('(') <= 0 || st.charCodeAt(st.length - 1) !== CLOSE) {
            throw parseError('Bad header record', lineAt(text, s));
          }
          header.push(st);
          return;
        case 3:
          if (st === 'DATA' || st.startsWith('DATA(')) {
            if (dataSections++ > 0) throw parseError('Only one DATA section is supported', lineAt(text, s));
            dataParams = st.slice(4);
            state = 4;
            return;
          }
          if (st === 'END-ISO-10303-21') { state = 5; return; }
          throw parseError('Expected DATA; or END-ISO-10303-21;', lineAt(text, s));
        default:
          if (st === 'ENDSEC') { state = 3; return; }
          throw parseError('Expected an entity instance or ENDSEC;', lineAt(text, s));
      }
    }

    function push(chunk) {
      if (state === 5 || chunk === '') return;
      let text = carry === '' ? chunk : carry + chunk;
      if (!started) {
        started = true;
        if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
      }
      if (eol === null) {
        const k = text.indexOf('\n');
        if (k >= 0) eol = k > 0 && text.charCodeAt(k - 1) === 13 ? '\r\n' : '\n';
      }
      const n = text.length;
      let i = 0;
      outer: while (state !== 5) {
        while (i < n) {
          const c = text.charCodeAt(i);
          if (c <= 32) { i++; continue; }
          if (c === SLASH) {
            if (i + 1 >= n) break outer;
            if (text.charCodeAt(i + 1) === STAR) {
              const k = text.indexOf('*/', i + 2);
              if (k < 0) break outer;
              i = k + 2;
              continue;
            }
          }
          break;
        }
        if (i >= n) break;
        const e = scanStatement(text, i, n);
        if (e < 0) break;
        statement(text, i, e, scanDirty);
        i = e + 1;
      }
      if (state === 5) { carry = ''; return; }
      for (let k = text.indexOf('\n'); k >= 0 && k < i; k = text.indexOf('\n', k + 1)) line++;
      carry = i >= n ? '' : text.slice(i);
    }

    function end() {
      if (state !== 5) {
        if (carry !== '') throw parseError('Unexpected end of input inside a statement, string or comment', line);
        throw parseError('Missing END-ISO-10303-21;', line);
      }
      if (dataParams === null) throw parseError('Missing DATA section', line);
      return { header, entities, dataParams, eol: eol || '\n', maxId };
    }

    return { push, end };
  }

  /**
   * Parses a STEP file into a model (rules 2).
   * @param {string} text
   * @returns {Model} {header: string[], entities: Map<number, string>, dataParams: string, eol: string, maxId: number}
   */
  function parse(text) {
    const p = createParser();
    p.push(text);
    return p.end();
  }

  /** Splits the parenthesised list s[open] .. s[close] into its top-level items. */
  function splitTop(s, open, close) {
    const out = [];
    if (close === open + 1) return out;
    let depth = 0, start = open + 1;
    for (let j = open + 1; j < close; j++) {
      const c = s.charCodeAt(j);
      if (c === QUOTE) {
        const k = stringEnd(s, j, close + 1);
        if (k < 0) break;
        j = k;
      } else if (c === OPEN) depth++;
      else if (c === CLOSE) depth--;
      else if (c === COMMA && depth === 0) { out.push(s.slice(start, j)); start = j + 1; }
    }
    out.push(s.slice(start, close));
    return out;
  }

  /** The type name and attribute texts of a simple record, or null for a complex instance (rules 2.5). */
  function splitRecord(rec) {
    const p = rec.indexOf('(');
    if (p <= 0) return null;
    return { type: rec.slice(0, p), attrs: splitTop(rec, p, rec.length - 1) };
  }

  function typeOf(rec) {
    const p = rec.indexOf('(');
    return p > 0 ? rec.slice(0, p) : null;
  }

  /** Calls fn(id, attributeIndex) for every reference outside strings; the index is null for complex instances. */
  function forEachRef(rec, fn) {
    if (rec.indexOf('#') < 0) return;
    const n = rec.length, complex = rec.charCodeAt(0) === OPEN;
    let depth = 0, attr = 0;
    for (let j = 0; j < n; j++) {
      const c = rec.charCodeAt(j);
      if (c === QUOTE) {
        const k = stringEnd(rec, j, n);
        if (k < 0) return;
        j = k;
      } else if (c === OPEN) depth++;
      else if (c === CLOSE) depth--;
      else if (c === COMMA) { if (depth === 1) attr++; }
      else if (c === HASH) {
        let k = j + 1, id = 0;
        for (; k < n; k++) {
          const d = rec.charCodeAt(k);
          if (d < 48 || d > 57) break;
          id = id * 10 + (d - 48);
        }
        if (k > j + 1) fn(id, complex ? null : attr);
        j = k - 1;
      }
    }
  }

  /** The record with every reference #n that `map` holds replaced by #map(n); strings are left alone (rules 4.3). */
  function rewriteRefs(rec, map) {
    if (rec.indexOf('#') < 0) return rec;
    const n = rec.length;
    let out = null, seg = 0;
    for (let j = 0; j < n; j++) {
      const c = rec.charCodeAt(j);
      if (c === QUOTE) {
        const k = stringEnd(rec, j, n);
        if (k < 0) break;
        j = k;
      } else if (c === HASH) {
        let k = j + 1, id = 0;
        for (; k < n; k++) {
          const d = rec.charCodeAt(k);
          if (d < 48 || d > 57) break;
          id = id * 10 + (d - 48);
        }
        const to = k > j + 1 ? map.get(id) : undefined;
        if (to !== undefined) {
          out = (out === null ? '' : out) + rec.slice(seg, j) + '#' + to;
          seg = k;
        }
        j = k - 1;
      }
    }
    return out === null ? rec : out + rec.slice(seg);
  }

  function isRef(tok) {
    const n = tok.length;
    if (n < 2 || tok.charCodeAt(0) !== HASH) return false;
    for (let k = 1; k < n; k++) {
      const d = tok.charCodeAt(k);
      if (d < 48 || d > 57) return false;
    }
    return true;
  }

  /** The items of a list of references, [] for $, or null when the value is anything else (rules 5.4). */
  function refList(v) {
    if (v === '$') return [];
    const n = v.length;
    if (n < 2 || v.charCodeAt(0) !== OPEN || v.charCodeAt(n - 1) !== CLOSE) return null;
    const items = splitTop(v, 0, n - 1);
    for (const x of items) if (!isRef(x)) return null;
    return items;
  }

  // Attributes merged as unordered sets of references (rules 5.4).
  const SET_ATTRIBUTES = Object.assign(Object.create(null), {
    IFCPROPERTYSET: 4,
    IFCCOMPLEXPROPERTY: 3,
    IFCELEMENTQUANTITY: 5,
    IFCPRESENTATIONLAYERASSIGNMENT: 2,
    IFCPRESENTATIONLAYERWITHSTYLE: 2,
    IFCEXTERNALREFERENCERELATIONSHIP: 3
  });
  const TYPE_OBJECTS = new Set(['IFCTYPEOBJECT', 'IFCTYPEPRODUCT', 'IFCTYPEPROCESS', 'IFCTYPERESOURCE',
    'IFCDOORSTYLE', 'IFCWINDOWSTYLE']);

  function isSetAttribute(type, i) {
    const t = type.toUpperCase();
    if (t.startsWith('IFCREL')) return t !== 'IFCRELNESTS' && t !== 'IFCRELAXATION';
    if (t in SET_ATTRIBUTES) return SET_ATTRIBUTES[t] === i;
    return i === 5 && (TYPE_OBJECTS.has(t) || t.endsWith('TYPE'));
  }

  function refNumber(tok) { return Number(tok.slice(1)); }

  /** Merges three versions of a set of references, or returns null when one of them is not such a set (rules 5.4). */
  function mergeSet(b, o, t) {
    const bl = refList(b), ol = refList(o), tl = refList(t);
    if (bl === null || ol === null || tl === null) return null;
    const bs = new Set(bl), os = new Set(ol), ts = new Set(tl), seen = new Set(), out = [], added = [];
    for (const x of bl) if (os.has(x) && ts.has(x) && !seen.has(x)) { seen.add(x); out.push(x); }
    for (const x of ol) if (!bs.has(x) && !seen.has(x)) { seen.add(x); added.push(x); }
    for (const x of tl) if (!bs.has(x) && !seen.has(x)) { seen.add(x); added.push(x); }
    added.sort((x, y) => refNumber(x) - refNumber(y));
    for (const x of added) out.push(x);
    if (out.length === 0) return o === '$' || t === '$' ? '$' : '()';
    return '(' + out.join(',') + ')';
  }

  function attrOf(rec, attr) {
    if (rec === null || rec === undefined) return null;
    if (attr === null) return rec;
    const s = splitRecord(rec);
    if (s === null) return rec;
    return attr < s.attrs.length ? s.attrs[attr] : null;
  }

  function keyed(list) {
    const keys = [], map = new Map(), seen = new Map();
    for (const rec of list) {
      const name = typeOf(rec) || rec;
      const k = (seen.get(name) || 0) + 1;
      seen.set(name, k);
      const key = k === 1 ? name : name + '#' + k;
      keys.push(key);
      map.set(key, rec);
    }
    return { keys, map };
  }

  function compareConflicts(a, c) {
    if (a.section !== c.section) return a.section === 'header' ? -1 : 1;
    if (a.id !== c.id) return typeof a.id === 'number' ? a.id - c.id : (a.id < c.id ? -1 : 1);
    const aa = a.attribute === null ? -1 : a.attribute, ca = c.attribute === null ? -1 : c.attribute;
    if (aa !== ca) return aa - ca;
    if (a.kind !== c.kind) return a.kind < c.kind ? -1 : 1;
    const ar = a.ref === null ? -1 : a.ref, cr = c.ref === null ? -1 : c.ref;
    if (ar !== cr) return ar - cr;
    if ((a.ours === null) !== (c.ours === null)) return a.ours === null ? 1 : -1;
    return 0;
  }

  function now() { return typeof performance !== 'undefined' ? performance.now() : Date.now(); }

  function asModel(x, name) {
    if (typeof x === 'string') {
      try { return parse(x); } catch (e) { e.message = name + ': ' + e.message; e.input = name; throw e; }
    }
    if (x && x.entities instanceof Map && Array.isArray(x.header)) {
      if (typeof x.maxId !== 'number') {
        let m = 0;
        for (const id of x.entities.keys()) if (id > m) m = id;
        return Object.assign({}, x, { maxId: m });
      }
      return x;
    }
    throw new TypeError(name + ': expected STEP text or a parsed model');
  }

  /**
   * Three-way merge of base, ours and theirs (rules 3-10).
   * @param {string|Model} baseIn
   * @param {string|Model} oursIn
   * @param {string|Model} theirsIn
   * @param {{renumber?: 'ours'|'theirs', setMerge?: boolean, partial?: boolean}} [options]
   * @returns {{ok: boolean, text: string|null, conflicts: Conflict[], stats: object}}
   */
  function merge(baseIn, oursIn, theirsIn, options) {
    const opt = options || {};
    const t0 = now();
    const B = asModel(baseIn, 'base'), O = asModel(oursIn, 'ours'), T = asModel(theirsIn, 'theirs');
    const t1 = now();
    const setMerge = opt.setMerge !== false, partial = opt.partial === true, renumberOurs = opt.renumber !== 'theirs';
    const bE = B.entities, oE = O.entities, tE = T.entities;
    const rE = renumberOurs ? oE : tE, kE = renumberOurs ? tE : oE;
    const conflicts = [], conflictIds = new Set();
    const counts = { attributeMerges: 0, setMerges: 0 };
    const side = { ours: { entities: oE.size, added: 0, changed: 0, deleted: 0 },
      theirs: { entities: tE.size, added: 0, changed: 0, deleted: 0 } };

    function addConflict(c) {
      conflicts.push(c);
      if (c.section === 'data') conflictIds.add(c.id);
    }

    function mergeAttributes(section, id, b, o, t, oRaw, tRaw) {
      const bs = splitRecord(b), os = splitRecord(o), ts = splitRecord(t);
      if (bs === null || os === null || ts === null || bs.type !== os.type || bs.type !== ts.type ||
        bs.attrs.length !== os.attrs.length || bs.attrs.length !== ts.attrs.length) {
        addConflict({ kind: 'entity', section, id, entity: typeOf(b), attribute: null, ref: null, base: b, ours: oRaw, theirs: tRaw });
        return partial ? b : null;
      }
      const n = bs.attrs.length, attrs = new Array(n);
      let conflict = false, oAttrs = null, tAttrs = null;
      for (let i = 0; i < n; i++) {
        const bi = bs.attrs[i], oi = os.attrs[i], ti = ts.attrs[i];
        if (oi === bi || oi === ti) { attrs[i] = ti; continue; }
        if (ti === bi) { attrs[i] = oi; continue; }
        if (section === 'data' && setMerge && isSetAttribute(bs.type, i)) {
          const v = mergeSet(bi, oi, ti);
          if (v !== null) { attrs[i] = v; counts.setMerges++; continue; }
        }
        if (section === 'header' && bs.type === 'FILE_NAME' && i === 1) { attrs[i] = oi > ti ? oi : ti; continue; }
        if (oAttrs === null) {
          oAttrs = oRaw === o ? os.attrs : splitRecord(oRaw).attrs;
          tAttrs = tRaw === t ? ts.attrs : splitRecord(tRaw).attrs;
        }
        addConflict({ kind: 'attribute', section, id, entity: bs.type, attribute: i, ref: null, base: bi, ours: oAttrs[i], theirs: tAttrs[i] });
        conflict = true;
        attrs[i] = bi;
      }
      if (conflict && !partial) return null;
      if (!conflict) counts.attributeMerges++;
      return bs.type + '(' + attrs.join(',') + ')';
    }

    // The decision for one record present in base (rules 5.1 and 6); oc and tc tell whether ours and theirs changed it.
    // Returns the record to write, undefined when it is deleted, or null when it is in conflict and left out.
    function decide(section, id, b, o, t, oRaw, tRaw, oc, tc) {
      if (o === undefined || t === undefined) {
        if (o === undefined && t === undefined) return undefined;
        if (!(o === undefined ? tc : oc)) return undefined;
        addConflict({ kind: 'delete-modify', section, id, entity: typeOf(b), attribute: null, ref: null, base: b,
          ours: oRaw === undefined ? null : oRaw, theirs: tRaw === undefined ? null : tRaw });
        return partial ? b : null;
      }
      if (!oc) return t;
      if (!tc || o === t) return o;
      return mergeAttributes(section, id, b, o, t, oRaw, tRaw);
    }

    // 1. Additions, collisions and renumbering (rules 4).
    const addedO = [], addedT = [];
    for (const id of oE.keys()) if (!bE.has(id)) addedO.push(id);
    for (const id of tE.keys()) if (!bE.has(id)) addedT.push(id);
    side.ours.added = addedO.length;
    side.theirs.added = addedT.length;
    const addedR = renumberOurs ? addedO : addedT;
    let map = null, inverse = null;
    for (const id of addedR) {
      const k = kE.get(id);
      if (k !== undefined && k !== rE.get(id)) { map = new Map(); break; }
    }
    if (map !== null) {
      inverse = new Map();
      const ids = Float64Array.from(addedR).sort();
      let next = Math.max(B.maxId, (renumberOurs ? T : O).maxId) + 1;
      for (const id of ids) { map.set(id, next); inverse.set(next, id); next++; }
    }

    // 2. Records present in base (rules 5 and 6).
    const out = new Map();
    const touched = []; // ids of output records that a side added or changed (rules 7)
    let deletions = 0;
    bE.forEach((b, id) => {
      const oRaw = oE.get(id), tRaw = tE.get(id);
      const oc = oRaw !== undefined && oRaw !== b, tc = tRaw !== undefined && tRaw !== b;
      if (oRaw === undefined) side.ours.deleted++; else if (oc) side.ours.changed++;
      if (tRaw === undefined) side.theirs.deleted++; else if (tc) side.theirs.changed++;
      let o = oRaw, t = tRaw;
      if (map !== null) {
        if (renumberOurs) { if (oc) o = rewriteRefs(o, map); } else if (tc) t = rewriteRefs(t, map);
      }
      const r = decide('data', id, b, o, t, oRaw, tRaw, oc, tc);
      if (r === undefined) deletions++;
      else if (r !== null) {
        out.set(id, r);
        if (oc || tc) touched.push(id);
      }
    });

    // 3. Added records (rules 4).
    for (const id of addedO) {
      const rec = oE.get(id), to = renumberOurs && map !== null ? map.get(id) : id;
      out.set(to, to === id ? rec : rewriteRefs(rec, map));
      touched.push(to);
    }
    for (const id of addedT) {
      const rec = tE.get(id), to = !renumberOurs && map !== null ? map.get(id) : id;
      if (to === id && out.has(id)) continue; // shared identical addition, written once
      out.set(to, to === id ? rec : rewriteRefs(rec, map));
      touched.push(to);
    }

    // 4. References to deleted entities, in records that a side added or changed (rules 7).
    if (deletions > 0) {
      const seen = new Set();
      for (const id of touched) {
        if (conflictIds.has(id)) continue;
        const rec = out.get(id);
        forEachRef(rec, (ref, attr) => {
          if (out.has(ref) || !bE.has(ref) || conflictIds.has(ref)) return;
          const key = id + ' ' + attr + ' ' + ref;
          if (seen.has(key)) return;
          seen.add(key);
          let reportId = id, b = null, o = null, t = null;
          if (bE.has(id)) { b = bE.get(id); o = oE.get(id) || null; t = tE.get(id) || null; }
          else if (inverse !== null && inverse.has(id)) {
            reportId = inverse.get(id);
            if (renumberOurs) o = oE.get(reportId); else t = tE.get(reportId);
          } else if (map !== null) { if (renumberOurs) t = tE.get(id); else o = oE.get(id); }
          else { o = oE.get(id) || null; t = tE.get(id) || null; }
          conflicts.push({ kind: 'reference-to-deleted', section: 'data', id: reportId, entity: typeOf(rec), attribute: attr,
            ref, base: attrOf(b, attr), ours: attrOf(o, attr), theirs: attrOf(t, attr) });
        });
      }
    }

    // 5. Header (rules 8).
    const hb = keyed(B.header), ho = keyed(O.header), ht = keyed(T.header);
    const header = [];
    for (const key of hb.keys) {
      const b = hb.map.get(key), o = ho.map.get(key), t = ht.map.get(key);
      const r = decide('header', key, b, o, t, o, t, o !== undefined && o !== b, t !== undefined && t !== b);
      if (r !== undefined && r !== null) header.push(r);
    }
    const addedKeys = [];
    for (const key of ho.keys) if (!hb.map.has(key)) addedKeys.push(key);
    for (const key of ht.keys) if (!hb.map.has(key) && !ho.map.has(key)) addedKeys.push(key);
    addedKeys.sort();
    for (const key of addedKeys) {
      const o = ho.map.get(key), t = ht.map.get(key);
      if (o !== undefined && t !== undefined && o !== t) {
        addConflict({ kind: 'entity', section: 'header', id: key, entity: typeOf(o), attribute: null, ref: null, base: null, ours: o, theirs: t });
        continue;
      }
      header.push(o !== undefined ? o : t);
    }

    // 6. Partial output: deleted entities that conflicts still refer to are restored from base (rules 9.3).
    if (partial && conflicts.length > 0) {
      const work = [];
      const restore = (ref) => {
        if (!out.has(ref) && bE.has(ref)) { const r = bE.get(ref); out.set(ref, r); work.push(r); }
      };
      for (const id of conflictIds) { const r = out.get(id); if (r !== undefined) forEachRef(r, restore); }
      for (const c of conflicts) if (c.kind === 'reference-to-deleted') restore(c.ref);
      while (work.length > 0) forEachRef(work.pop(), restore);
    }

    conflicts.sort(compareConflicts);
    const t2 = now();
    const ok = conflicts.length === 0;
    const text = ok || partial ? serialize({ header, entities: out, dataParams: B.dataParams, eol: B.eol }) : null;
    const t3 = now();
    return {
      ok, text, conflicts,
      stats: {
        base: { entities: bE.size }, ours: side.ours, theirs: side.theirs,
        renumbered: map === null ? 0 : map.size, renumberedSide: map === null ? null : (renumberOurs ? 'ours' : 'theirs'),
        merged: { entities: out.size }, attributeMerges: counts.attributeMerges, setMerges: counts.setMerges,
        conflicts: conflicts.length,
        ms: { parse: Math.round(t1 - t0), merge: Math.round(t2 - t1), serialize: Math.round(t3 - t2) }
      }
    };
  }

  /**
   * Writes a model as STEP text in canonical form, entities in ascending id order (rules 10).
   * @param {Model} model
   * @returns {string}
   */
  function serialize(model) {
    const eol = model.eol || '\n', E = model.entities, header = model.header;
    const ids = Float64Array.from(E.keys());
    for (let i = 1; i < ids.length; i++) if (ids[i - 1] > ids[i]) { ids.sort(); break; }
    const parts = new Array(ids.length + header.length + 7);
    let p = 0;
    parts[p++] = 'ISO-10303-21;';
    parts[p++] = 'HEADER;';
    for (const h of header) parts[p++] = h + ';';
    parts[p++] = 'ENDSEC;';
    parts[p++] = 'DATA' + (model.dataParams || '') + ';';
    for (let i = 0; i < ids.length; i++) parts[p++] = '#' + ids[i] + '=' + E.get(ids[i]) + ';';
    parts[p++] = 'ENDSEC;';
    parts[p++] = 'END-ISO-10303-21;';
    parts[p++] = '';
    return parts.join(eol);
  }

  root.IfcMerge = Object.freeze({ version: VERSION, parse, createParser, merge, serialize, splitRecord });
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
