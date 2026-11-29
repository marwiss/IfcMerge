/*
 * IfcMerge: a simple three-way merge of IFC STEP data (ISO 10303-21), entity instance by entity instance.
 *
 * A classic script: no modules, no imports, no DOM. It runs in a browser page, in a Web Worker (importScripts) and in
 * Node's vm module, and defines one global, IfcMerge, with parse, createParser, merge and serialize.
 * The rules it implements are written down in docs/rules.md; section numbers in the comments refer to that file.
 * The method follows the ifcmerge whitepaper (see README.md); no code was taken from ifcmerge.
 *
 * Memory layout: a parsed model keeps the source text and, per entity, only typed-array entries (id, record offsets,
 * flags). Records are sliced from the source when compared, attributes are split only where both sides changed a
 * record, and the output is written in chunks, copying runs of unchanged lines from base as whole slices.
 */
(function (root) {
  'use strict';

  const VERSION = '0.4.0';

  // Character codes.
  const HASH = 35, QUOTE = 39, OPEN = 40, CLOSE = 41, STAR = 42, COMMA = 44, SLASH = 47, SEMI = 59, EQUALS = 61;

  // Entity flags: DIRTY when the canonical record is stored apart (the source has whitespace or comments in it);
  // TIGHT when the source statement is exactly #id=record; CLEAN when it is also followed directly by the line break
  // and the next statement, so that a run of such lines can be copied as it is.
  const DIRTY = 1, TIGHT = 2, CLEAN = 4;

  // Merge decisions per base entity.
  const BASE = 0, OURS = 1, THEIRS = 2, STRING = 3, DELETED = 4, EXCLUDED = 5;

  const CHUNK = 1 << 20;
  // The largest id, 15 digits, which every implementation holds exactly (rules 2.5).
  const MAX_ID = 999999999999999;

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

  // ------------------------------------------------------------------------------------------------ entity store

  /** The canonical record of entity i. */
  function recAt(S, i) {
    if (S.dirty !== null && (S.flags[i] & DIRTY) !== 0) return S.dirty.get(i);
    return S.srcs[S.src === null ? 0 : S.src[i]].slice(S.starts[i], S.ends[i]);
  }

  /** The store index of entity `id`, or -1. */
  function indexOf(S, id) {
    if (S.table !== null) {
      const v = S.table[id];
      return v === undefined ? -1 : v;
    }
    const ids = S.ids, perm = S.perm;
    let lo = 0, hi = S.count - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1, at = perm === null ? mid : perm[mid], v = ids[at];
      if (v === id) return S.skip !== undefined && S.skip.has(at) ? -1 : at;
      if (v < id) lo = mid + 1; else hi = mid - 1;
    }
    return -1;
  }

  /** Builds the id index of a store: a dense table when ids are dense, otherwise a sorted permutation. */
  function finishStore(S, lineOf) {
    const n = S.count, ids = S.ids;
    if (S.maxId <= n * 4 + 1048576) {
      const table = new Int32Array(S.maxId + 1).fill(-1);
      for (let i = 0; i < n; i++) {
        if (table[ids[i]] !== -1) throw parseError('Duplicate entity id #' + ids[i], lineOf(i));
        table[ids[i]] = i;
      }
      S.table = table;
      return S;
    }
    let sorted = true;
    for (let i = 1; i < n; i++) if (ids[i - 1] >= ids[i]) { sorted = false; break; }
    if (!sorted) {
      const perm = new Uint32Array(n);
      for (let i = 0; i < n; i++) perm[i] = i;
      perm.sort((a, b) => ids[a] - ids[b]);
      for (let k = 1; k < n; k++) if (ids[perm[k - 1]] === ids[perm[k]]) throw parseError('Duplicate entity id #' + ids[perm[k]], lineOf(perm[k]));
      S.perm = perm;
    }
    return S;
  }

  /** A read-only Map-like view of the entities (id -> canonical record), in file order. */
  function entityView(S) {
    return {
      get size() { return S.count; },
      has(id) { return indexOf(S, id) >= 0; },
      get(id) { const i = indexOf(S, id); return i < 0 ? undefined : recAt(S, i); },
      * keys() { for (let i = 0; i < S.count; i++) yield S.ids[i]; },
      * values() { for (let i = 0; i < S.count; i++) yield recAt(S, i); },
      * entries() { for (let i = 0; i < S.count; i++) yield [S.ids[i], recAt(S, i)]; },
      [Symbol.iterator]() { return this.entries(); },
      forEach(fn) { for (let i = 0; i < S.count; i++) fn(recAt(S, i), S.ids[i]); }
    };
  }

  /** A model from a hand-built {header, entities: Map<number, string>} object. */
  function fromMap(m) {
    const n = m.entities.size, parts = [];
    const S = { srcs: null, src: null, ids: new Float64Array(n), starts: new Uint32Array(n), ends: new Uint32Array(n),
      flags: new Uint8Array(n), dirty: null, table: null, perm: null, count: n, eol: null, maxId: 0 };
    let i = 0, pos = 0;
    for (const [id, rec] of m.entities) {
      if (!(Number.isInteger(id) && id >= 0 && id <= MAX_ID)) throw new RangeError('Entity ids must be whole numbers from 0 to ' + MAX_ID);
      S.ids[i] = id; S.starts[i] = pos; S.ends[i] = pos + rec.length;
      pos += rec.length + 1;
      parts.push(rec);
      if (id > S.maxId) S.maxId = id;
      i++;
    }
    S.srcs = [parts.join('\n')];
    S.mayGuard = true;
    finishStore(S, () => 0);
    return { header: m.header.slice(), dataParams: m.dataParams || '', eol: m.eol || '\n', maxId: S.maxId, store: S, entities: entityView(S) };
  }

  // ------------------------------------------------------------------------------------------------ parser

  /**
   * A push parser: feed the file in chunks of any size with push(text), then call end() for the model.
   * @returns {{push: function(string): void, end: function(): Model}}
   */
  function createParser() {
    const header = [];
    let dataParams = null, eol = null;
    // 0 before ISO-10303-21, 1 before HEADER, 2 in HEADER, 3 between sections, 4 in DATA, 5 after END-ISO-10303-21.
    let state = 0, dataSections = 0;
    let carry = '', line = 1, started = false, pushNo = 0;
    const srcs = [], srcLines = [];
    let curText = null, curSrc = -1, curLine = 1;
    let cap = 0, count = 0, maxId = 0, ids = null, starts = null, ends = null, flags = null, src = null, dirty = null;
    let prev = -1, prevEnd = 0, prevPush = -1;

    function lineAt(text, pos, first) {
      let l = first;
      for (let k = text.indexOf('\n'); k >= 0 && k < pos; k = text.indexOf('\n', k + 1)) l++;
      return l;
    }

    function grow(hint) {
      const n = cap === 0 ? Math.max(1024, hint) : cap * 2;
      const g = (A, old) => { const a = new A(n); if (old !== null) a.set(old.subarray(0, count)); return a; };
      ids = g(Float64Array, ids); starts = g(Uint32Array, starts); ends = g(Uint32Array, ends); flags = g(Uint8Array, flags);
      if (src !== null) src = g(Uint32Array, src);
      cap = n;
    }

    function entity(text, s, e, dirtyStmt) {
      let k = s + 1, id = 0;
      for (; k < e; k++) {
        const c = text.charCodeAt(k);
        if (c < 48 || c > 57) break;
        id = id * 10 + (c - 48);
      }
      const digits = k - s - 1;
      if (id > MAX_ID) throw parseError('Entity id has more than 15 digits', lineAt(text, s, curLine));
      let rs = 0, re = 0, canon = null, flag = 0;
      if (digits > 0 && !dirtyStmt && text.charCodeAt(k) === EQUALS) {
        rs = k + 1;
        re = e;
        const p = text.indexOf('(', rs);
        if (p < 0 || p >= re || text.charCodeAt(re - 1) !== CLOSE) throw parseError('Bad record for #' + id, lineAt(text, s, curLine));
        if (digits === 1 || text.charCodeAt(s + 1) !== 48) flag = TIGHT;
      } else {
        const st = canonical(text, s, e);
        const q = st.indexOf('=');
        if (digits === 0 || q !== digits + 1) throw parseError('Bad entity instance name', lineAt(text, s, curLine));
        canon = st.slice(q + 1);
        if (canon.indexOf('(') < 0 || canon.charCodeAt(canon.length - 1) !== CLOSE) {
          throw parseError('Bad record for #' + id, lineAt(text, s, curLine));
        }
        rs = s;
        flag = DIRTY;
      }
      if (curSrc < 0) {
        srcs.push(curText);
        srcLines.push(curLine);
        curSrc = srcs.length - 1;
        if (curSrc > 0 && src === null) src = new Uint32Array(cap);
      }
      if (count === cap) grow(Math.ceil(text.length / 48));
      ids[count] = id; starts[count] = rs; ends[count] = re; flags[count] = flag;
      if (src !== null) src[count] = curSrc;
      if (canon !== null) (dirty === null ? (dirty = new Map()) : dirty).set(count, canon);
      if (id > maxId) maxId = id;
      if (flag === TIGHT) { prev = count; prevEnd = e; prevPush = pushNo; }
      count++;
    }

    function statement(text, s, e, dirtyStmt) {
      if (state === 4 && prev >= 0) {
        if (prevPush === pushNo && eol !== null && s === prevEnd + 1 + eol.length && text.startsWith(eol, prevEnd + 1)) flags[prev] |= CLEAN;
        prev = -1;
      }
      if (state === 4 && text.charCodeAt(s) === HASH) { entity(text, s, e, dirtyStmt); return; }
      const st = dirtyStmt ? canonical(text, s, e) : text.slice(s, e);
      const where = () => lineAt(text, s, curLine);
      switch (state) {
        case 0:
          if (st !== 'ISO-10303-21') throw parseError('Expected ISO-10303-21;', where());
          state = 1;
          return;
        case 1:
          if (st !== 'HEADER') throw parseError('Expected HEADER;', where());
          state = 2;
          return;
        case 2:
          if (st === 'ENDSEC') { state = 3; return; }
          if (st.indexOf('(') <= 0 || st.charCodeAt(st.length - 1) !== CLOSE) throw parseError('Bad header record', where());
          header.push(st);
          return;
        case 3:
          if (st === 'DATA' || st.startsWith('DATA(')) {
            if (dataSections++ > 0) throw parseError('Only one DATA section is supported', where());
            dataParams = st.slice(4);
            state = 4;
            return;
          }
          if (st === 'END-ISO-10303-21') { state = 5; return; }
          throw parseError('Expected DATA; or END-ISO-10303-21;', where());
        default:
          if (st === 'ENDSEC') { state = 3; return; }
          throw parseError('Expected an entity instance or ENDSEC;', where());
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
      pushNo++;
      curText = text; curSrc = -1; curLine = line;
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
      curText = null;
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
      if (cap === 0) grow(0);
      const fit = (a) => (a.length > count * 1.1 + 1024 ? a.slice(0, count) : a.subarray(0, count));
      const S = { srcs, src: src === null ? null : fit(src), ids: fit(ids), starts: fit(starts), ends: fit(ends),
        flags: fit(flags), dirty, table: null, perm: null, count, eol: eol || '\n', maxId,
        mayGuard: srcs.some((t) => t.indexOf("'StepIdGuard'") >= 0) };
      finishStore(S, (i) => {
        const k = S.src === null ? 0 : S.src[i];
        return srcs.length === 0 ? line : lineAt(srcs[k], S.starts[i], srcLines[k]);
      });
      return { header, dataParams, eol: S.eol, maxId, store: S, entities: entityView(S) };
    }

    return { push, end };
  }

  /**
   * Parses a STEP file into a model (rules 2).
   * @param {string} text
   * @returns {Model} {header: string[], dataParams, eol, maxId, store, entities}; `entities` is a read-only Map-like
   *   view (get, has, size, keys, values, entries, forEach) from id to canonical record.
   */
  function parse(text) {
    const p = createParser();
    p.push(text);
    return p.end();
  }

  // ------------------------------------------------------------------------------------------------ records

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

  /** The text with its ASCII letters in upper case and every other character as it is (rules 5.1, 5.4). */
  function upper(s) { return s.replace(/[a-z]+/g, (m) => m.toUpperCase()); }

  /**
   * The class of a record: its type name in upper case, or for a complex record the type names of its parts in upper
   * case, written "(A,B)" (rules 5.1).
   */
  function className(rec) {
    if (rec.charCodeAt(0) !== OPEN) { const p = rec.indexOf('('); return p > 0 ? upper(rec.slice(0, p)) : null; }
    const names = [];
    let depth = 0, last = 0;
    for (let j = 0; j < rec.length; j++) {
      const c = rec.charCodeAt(j);
      if (c === QUOTE) {
        const k = stringEnd(rec, j, rec.length);
        if (k < 0) break;
        j = k;
        last = j + 1;
      } else if (c === OPEN) {
        if (depth === 1) names.push(upper(rec.slice(last, j)));
        depth++;
        last = j + 1;
      } else if (c === CLOSE || c === COMMA) {
        if (c === CLOSE) depth--;
        last = j + 1;
      }
    }
    return '(' + names.join(',') + ')';
  }

  const GLOBAL_ID = /^'[0-9A-Za-z_$]{22}'$/;

  /**
   * The GlobalId a simple record begins with: a first attribute that is a string of 22 characters of IFC's base-64
   * alphabet (rules 5.1), or null.
   */
  function gidOf(rec) {
    const p = rec.indexOf('(');
    if (p <= 0 || rec.charCodeAt(p + 1) !== QUOTE || rec.charCodeAt(p + 24) !== QUOTE) return null;
    const c = rec.charCodeAt(p + 25);
    if (c !== COMMA && c !== CLOSE) return null;
    const g = rec.slice(p + 1, p + 25);
    return GLOBAL_ID.test(g) ? g : null;
  }

  /**
   * Whether a record that one side changed reads as another instance on the same id (rules 5.1): base's record
   * begins with a GlobalId that the side's does not begin with, or base's has none and the class changed.
   */
  function reborn(b, r) {
    const g = gidOf(b);
    return g !== null ? gidOf(r) !== g : className(r) !== className(b);
  }

  const GUARD_VALUE = /^' *([0-9]{1,15}) *'$/;

  /**
   * The guards for STEP ids in a store (rules 4.4): loose IFCDOCUMENTREFERENCE records named 'StepIdGuard' with
   * digits as their Identification, that no other record refers to; [{i, id, value}] in file order, kept on the store.
   */
  function guardsOf(S) {
    if (S.guards !== undefined) return S.guards;
    const found = [];
    if (S.mayGuard) {
      for (let i = 0; i < S.count; i++) {
        const rec = recAt(S, i);
        if (rec.indexOf("'StepIdGuard'") < 0) continue;
        const s = splitRecord(rec);
        if (s === null || upper(s.type) !== 'IFCDOCUMENTREFERENCE' || s.attrs.length < 3 || s.attrs[2] !== "'StepIdGuard'") continue;
        const m = GUARD_VALUE.exec(s.attrs[1]);
        if (m !== null) found.push({ i, id: S.ids[i], value: Number(m[1]) });
      }
    }
    let out = found;
    if (found.length > 0) {
      const ids = new Set(found.map((g) => g.id)), marks = found.map((g) => '#' + g.id), referred = new Set();
      for (let i = 0; i < S.count; i++) {
        const rec = recAt(S, i);
        if (!marks.some((m) => rec.indexOf(m) >= 0)) continue;
        forEachRef(rec, (ref) => { if (ids.has(ref) && ref !== S.ids[i]) referred.add(ref); });
      }
      out = found.filter((g) => !referred.has(g.id));
    }
    S.guards = out;
    return out;
  }

  /** The store with its guards taken out: they are not found by id and are passed over when the store is walked. */
  function hideGuards(S, guards) {
    if (guards.length === 0) return S;
    const H = Object.assign({}, S, { skip: new Set(guards.map((g) => g.i)) });
    if (S.table !== null) {
      H.table = S.table.slice();
      for (const g of guards) H.table[g.id] = -1;
    }
    return H;
  }

  const hidden = (S, j) => S.skip !== undefined && S.skip.has(j);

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

  let rewrote = false;

  /**
   * The record with every reference #n that `map` holds replaced by #map(n); strings are left alone (rules 4.3).
   * Sets `rewrote` when anything was replaced.
   */
  function rewriteRefs(rec, map) {
    rewrote = false;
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
    if (out === null) return rec;
    rewrote = true;
    return out + rec.slice(seg);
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

  // The membership sets and attribute names of IFC2X3, IFC4 and IFC4X3, as the schemas declare them (rules 5.4, 9.1).
  // BEGIN SCHEMA TABLES
  // Generated by tools/schema_tables.py from buildingSMART's EXPRESS schemas; do not edit by hand.
  // SET_TABLES lists, per entity, the indexes of its membership sets (docs/rules.md 5.4); ATTRIBUTE_NAMES
  // lists, per entity, its parent and the names of its own explicit attributes, after a digit for the
  // schemas that have that line: 1 IFC2X3, 2 IFC4, 4 IFC4X3, added up (docs/rules.md 9.1). Sources,
  // (c) buildingSMART International Limited, used in software development with attribution: IFC2X3 and
  // IFC4 from reference_schemas/ in github.com/buildingSMART/IFC4.3.x-development, IFC4X3 from annex A
  // of the IFC 4.3 documentation.
  //   IFC2X3: schema IFC2X3, file IFC2X3_TC1.exp
  //   IFC4: schema IFC4, file IFC4_ADD2_TC1.exp
  //   IFC4X3: schema IFC4X3_ADD2, file IFC4X3_ADD2.exp
  const SET_TABLES = {
    IFC2X3:
      'IFCACTUATORTYPE:5;IFCAIRTERMINALBOXTYPE:5;IFCAIRTERMINALTYPE:5;IFCAIRTOAIRHEATRECOVERYTYPE:5;' +
      'IFCALARMTYPE:5;IFCAPPLIEDVALUERELATIONSHIP:1;IFCAPPROVALPROPERTYRELATIONSHIP:0;IFCBEAMTYPE:5;' +
      'IFCBOILERTYPE:5;IFCBUILDINGELEMENTPROXYTYPE:5;IFCCABLECARRIERFITTINGTYPE:5;' +
      'IFCCABLECARRIERSEGMENTTYPE:5;IFCCABLESEGMENTTYPE:5;IFCCHILLERTYPE:5;' +
      'IFCCLASSIFICATIONITEMRELATIONSHIP:1;IFCCOILTYPE:5;IFCCOLUMNTYPE:5;IFCCOMPLEXPROPERTY:3;' +
      'IFCCOMPRESSORTYPE:5;IFCCONDENSERTYPE:5;IFCCONSTRAINTCLASSIFICATIONRELATIONSHIP:1;' +
      'IFCCONSTRAINTRELATIONSHIP:3;IFCCONTROLLERTYPE:5;IFCCOOLEDBEAMTYPE:5;IFCCOOLINGTOWERTYPE:5;' +
      'IFCCOVERINGTYPE:5;IFCCURTAINWALLTYPE:5;IFCDAMPERTYPE:5;IFCDISCRETEACCESSORYTYPE:5;' +
      'IFCDISTRIBUTIONCHAMBERELEMENTTYPE:5;IFCDISTRIBUTIONELEMENTTYPE:5;' +
      'IFCDOCUMENTINFORMATIONRELATIONSHIP:1;IFCDOORSTYLE:5;IFCDUCTFITTINGTYPE:5;IFCDUCTSEGMENTTYPE:5;' +
      'IFCDUCTSILENCERTYPE:5;IFCELECTRICAPPLIANCETYPE:5;IFCELECTRICFLOWSTORAGEDEVICETYPE:5;' +
      'IFCELECTRICGENERATORTYPE:5;IFCELECTRICHEATERTYPE:5;IFCELECTRICMOTORTYPE:5;' +
      'IFCELECTRICTIMECONTROLTYPE:5;IFCELEMENTQUANTITY:5;IFCEVAPORATIVECOOLERTYPE:5;IFCEVAPORATORTYPE:5;' +
      'IFCEXTENDEDMATERIALPROPERTIES:1;IFCFANTYPE:5;IFCFASTENERTYPE:5;IFCFILTERTYPE:5;' +
      'IFCFIRESUPPRESSIONTERMINALTYPE:5;IFCFLOWINSTRUMENTTYPE:5;IFCFLOWMETERTYPE:5;' +
      'IFCFURNISHINGELEMENTTYPE:5;IFCFURNITURETYPE:5;IFCGASTERMINALTYPE:5;IFCHEATEXCHANGERTYPE:5;' +
      'IFCHUMIDIFIERTYPE:5;IFCJUNCTIONBOXTYPE:5;IFCLAMPTYPE:5;IFCLIGHTFIXTURETYPE:5;' +
      'IFCMATERIALCLASSIFICATIONRELATIONSHIP:0;IFCMECHANICALFASTENERTYPE:5;IFCMEMBERTYPE:5;' +
      'IFCMOTORCONNECTIONTYPE:5;IFCORGANIZATIONRELATIONSHIP:3;IFCOUTLETTYPE:5;IFCPHYSICALCOMPLEXQUANTITY:2;' +
      'IFCPIPEFITTINGTYPE:5;IFCPIPESEGMENTTYPE:5;IFCPLATETYPE:5;IFCPRESENTATIONLAYERASSIGNMENT:2;' +
      'IFCPRESENTATIONLAYERWITHSTYLE:2;IFCPROPERTYCONSTRAINTRELATIONSHIP:1;IFCPROPERTYSET:4;' +
      'IFCPROTECTIVEDEVICETYPE:5;IFCPUMPTYPE:5;IFCRAILINGTYPE:5;IFCRAMPFLIGHTTYPE:5;IFCRELAGGREGATES:5;' +
      'IFCRELASSIGNSTASKS:4;IFCRELASSIGNSTOACTOR:4;IFCRELASSIGNSTOCONTROL:4;IFCRELASSIGNSTOGROUP:4;' +
      'IFCRELASSIGNSTOPROCESS:4;IFCRELASSIGNSTOPRODUCT:4;IFCRELASSIGNSTOPROJECTORDER:4;' +
      'IFCRELASSIGNSTORESOURCE:4;IFCRELASSOCIATES:4;IFCRELASSOCIATESAPPLIEDVALUE:4;' +
      'IFCRELASSOCIATESAPPROVAL:4;IFCRELASSOCIATESCLASSIFICATION:4;IFCRELASSOCIATESCONSTRAINT:4;' +
      'IFCRELASSOCIATESDOCUMENT:4;IFCRELASSOCIATESLIBRARY:4;IFCRELASSOCIATESMATERIAL:4;' +
      'IFCRELASSOCIATESPROFILEPROPERTIES:4;IFCRELCONNECTSWITHREALIZINGELEMENTS:7;' +
      'IFCRELCONTAINEDINSPATIALSTRUCTURE:4;IFCRELCOVERSBLDGELEMENTS:5;IFCRELCOVERSSPACES:5;' +
      'IFCRELDEFINESBYPROPERTIES:4;IFCRELDEFINESBYTYPE:4;IFCRELFLOWCONTROLELEMENTS:4;IFCRELNESTS:5;' +
      'IFCRELOCCUPIESSPACES:4;IFCRELOVERRIDESPROPERTIES:4,6;IFCRELREFERENCEDINSPATIALSTRUCTURE:4;' +
      'IFCRELSCHEDULESCOSTITEMS:4;IFCRELSERVICESBUILDINGS:5;IFCSANITARYTERMINALTYPE:5;IFCSENSORTYPE:5;' +
      'IFCSLABTYPE:5;IFCSPACEHEATERTYPE:5;IFCSPACETYPE:5;IFCSTACKTERMINALTYPE:5;IFCSTAIRFLIGHTTYPE:5;' +
      'IFCSWITCHINGDEVICETYPE:5;IFCSYSTEMFURNITUREELEMENTTYPE:5;IFCTANKTYPE:5;' +
      'IFCTIMESERIESREFERENCERELATIONSHIP:1;IFCTRANSFORMERTYPE:5;IFCTRANSPORTELEMENTTYPE:5;' +
      'IFCTUBEBUNDLETYPE:5;IFCTYPEOBJECT:5;IFCTYPEPRODUCT:5;IFCUNITARYEQUIPMENTTYPE:5;IFCVALVETYPE:5;' +
      'IFCVIBRATIONISOLATORTYPE:5;IFCWALLTYPE:5;IFCWASTETERMINALTYPE:5;IFCWINDOWSTYLE:5',
    IFC4:
      'IFCACTUATORTYPE:5;IFCAIRTERMINALBOXTYPE:5;IFCAIRTERMINALTYPE:5;IFCAIRTOAIRHEATRECOVERYTYPE:5;' +
      'IFCALARMTYPE:5;IFCAPPROVALRELATIONSHIP:3;IFCAUDIOVISUALAPPLIANCETYPE:5;IFCBEAMTYPE:5;' +
      'IFCBOILERTYPE:5;IFCBUILDINGELEMENTPARTTYPE:5;IFCBUILDINGELEMENTPROXYTYPE:5;IFCBURNERTYPE:5;' +
      'IFCCABLECARRIERFITTINGTYPE:5;IFCCABLECARRIERSEGMENTTYPE:5;IFCCABLEFITTINGTYPE:5;' +
      'IFCCABLESEGMENTTYPE:5;IFCCHILLERTYPE:5;IFCCHIMNEYTYPE:5;IFCCIVILELEMENTTYPE:5;IFCCOILTYPE:5;' +
      'IFCCOLUMNTYPE:5;IFCCOMMUNICATIONSAPPLIANCETYPE:5;IFCCOMPLEXPROPERTY:3;IFCCOMPLEXPROPERTYTEMPLATE:6;' +
      'IFCCOMPRESSORTYPE:5;IFCCONDENSERTYPE:5;IFCCONSTRUCTIONEQUIPMENTRESOURCETYPE:5;' +
      'IFCCONSTRUCTIONMATERIALRESOURCETYPE:5;IFCCONSTRUCTIONPRODUCTRESOURCETYPE:5;IFCCONTROLLERTYPE:5;' +
      'IFCCOOLEDBEAMTYPE:5;IFCCOOLINGTOWERTYPE:5;IFCCOVERINGTYPE:5;IFCCREWRESOURCETYPE:5;' +
      'IFCCURTAINWALLTYPE:5;IFCDAMPERTYPE:5;IFCDISCRETEACCESSORYTYPE:5;IFCDISTRIBUTIONCHAMBERELEMENTTYPE:5;' +
      'IFCDISTRIBUTIONELEMENTTYPE:5;IFCDOCUMENTINFORMATIONRELATIONSHIP:3;IFCDOORSTYLE:5;IFCDOORTYPE:5;' +
      'IFCDUCTFITTINGTYPE:5;IFCDUCTSEGMENTTYPE:5;IFCDUCTSILENCERTYPE:5;IFCELECTRICAPPLIANCETYPE:5;' +
      'IFCELECTRICDISTRIBUTIONBOARDTYPE:5;IFCELECTRICFLOWSTORAGEDEVICETYPE:5;IFCELECTRICGENERATORTYPE:5;' +
      'IFCELECTRICMOTORTYPE:5;IFCELECTRICTIMECONTROLTYPE:5;IFCELEMENTASSEMBLYTYPE:5;IFCELEMENTQUANTITY:5;' +
      'IFCENGINETYPE:5;IFCEVAPORATIVECOOLERTYPE:5;IFCEVAPORATORTYPE:5;IFCEVENTTYPE:5;' +
      'IFCEXTERNALREFERENCERELATIONSHIP:3;IFCFANTYPE:5;IFCFASTENERTYPE:5;IFCFILTERTYPE:5;' +
      'IFCFIRESUPPRESSIONTERMINALTYPE:5;IFCFLOWINSTRUMENTTYPE:5;IFCFLOWMETERTYPE:5;IFCFOOTINGTYPE:5;' +
      'IFCFURNISHINGELEMENTTYPE:5;IFCFURNITURETYPE:5;IFCGEOGRAPHICELEMENTTYPE:5;IFCHEATEXCHANGERTYPE:5;' +
      'IFCHUMIDIFIERTYPE:5;IFCINTERCEPTORTYPE:5;IFCJUNCTIONBOXTYPE:5;IFCLABORRESOURCETYPE:5;IFCLAMPTYPE:5;' +
      'IFCLIGHTFIXTURETYPE:5;IFCMATERIALCLASSIFICATIONRELATIONSHIP:0;IFCMATERIALCONSTITUENTSET:2;' +
      'IFCMATERIALPROPERTIES:2;IFCMATERIALRELATIONSHIP:3;IFCMECHANICALFASTENERTYPE:5;' +
      'IFCMEDICALDEVICETYPE:5;IFCMEMBERTYPE:5;IFCMOTORCONNECTIONTYPE:5;IFCORGANIZATIONRELATIONSHIP:3;' +
      'IFCOUTLETTYPE:5;IFCPHYSICALCOMPLEXQUANTITY:2;IFCPILETYPE:5;IFCPIPEFITTINGTYPE:5;' +
      'IFCPIPESEGMENTTYPE:5;IFCPLATETYPE:5;IFCPRESENTATIONLAYERASSIGNMENT:2;' +
      'IFCPRESENTATIONLAYERWITHSTYLE:2;IFCPROCEDURETYPE:5;IFCPROFILEPROPERTIES:2;IFCPROPERTYSET:4;' +
      'IFCPROPERTYSETTEMPLATE:6;IFCPROTECTIVEDEVICETRIPPINGUNITTYPE:5;IFCPROTECTIVEDEVICETYPE:5;' +
      'IFCPUMPTYPE:5;IFCRAILINGTYPE:5;IFCRAMPFLIGHTTYPE:5;IFCRAMPTYPE:5;IFCREINFORCINGBARTYPE:5;' +
      'IFCREINFORCINGMESHTYPE:5;IFCRELAGGREGATES:5;IFCRELASSIGNSTOACTOR:4;IFCRELASSIGNSTOCONTROL:4;' +
      'IFCRELASSIGNSTOGROUP:4;IFCRELASSIGNSTOGROUPBYFACTOR:4;IFCRELASSIGNSTOPROCESS:4;' +
      'IFCRELASSIGNSTOPRODUCT:4;IFCRELASSIGNSTORESOURCE:4;IFCRELASSOCIATESAPPROVAL:4;' +
      'IFCRELASSOCIATESCLASSIFICATION:4;IFCRELASSOCIATESCONSTRAINT:4;IFCRELASSOCIATESDOCUMENT:4;' +
      'IFCRELASSOCIATESLIBRARY:4;IFCRELASSOCIATESMATERIAL:4;IFCRELCONNECTSWITHREALIZINGELEMENTS:7;' +
      'IFCRELCONTAINEDINSPATIALSTRUCTURE:4;IFCRELCOVERSBLDGELEMENTS:5;IFCRELCOVERSSPACES:5;' +
      'IFCRELDECLARES:5;IFCRELDEFINESBYOBJECT:4;IFCRELDEFINESBYPROPERTIES:4,5;IFCRELDEFINESBYTEMPLATE:4;' +
      'IFCRELDEFINESBYTYPE:4;IFCRELFLOWCONTROLELEMENTS:4;IFCRELREFERENCEDINSPATIALSTRUCTURE:4;' +
      'IFCRELSERVICESBUILDINGS:5;IFCRESOURCEAPPROVALRELATIONSHIP:2;IFCRESOURCECONSTRAINTRELATIONSHIP:3;' +
      'IFCROOFTYPE:5;IFCSANITARYTERMINALTYPE:5;IFCSENSORTYPE:5;IFCSHADINGDEVICETYPE:5;IFCSLABTYPE:5;' +
      'IFCSOLARDEVICETYPE:5;IFCSPACEHEATERTYPE:5;IFCSPACETYPE:5;IFCSPATIALZONETYPE:5;' +
      'IFCSTACKTERMINALTYPE:5;IFCSTAIRFLIGHTTYPE:5;IFCSTAIRTYPE:5;IFCSUBCONTRACTRESOURCETYPE:5;' +
      'IFCSWITCHINGDEVICETYPE:5;IFCSYSTEMFURNITUREELEMENTTYPE:5;IFCTANKTYPE:5;IFCTASKTYPE:5;' +
      'IFCTENDONANCHORTYPE:5;IFCTENDONTYPE:5;IFCTRANSFORMERTYPE:5;IFCTRANSPORTELEMENTTYPE:5;' +
      'IFCTUBEBUNDLETYPE:5;IFCTYPEOBJECT:5;IFCTYPEPRODUCT:5;IFCUNITARYCONTROLELEMENTTYPE:5;' +
      'IFCUNITARYEQUIPMENTTYPE:5;IFCVALVETYPE:5;IFCVIBRATIONISOLATORTYPE:5;IFCWALLTYPE:5;' +
      'IFCWASTETERMINALTYPE:5;IFCWINDOWSTYLE:5;IFCWINDOWTYPE:5',
    IFC4X3:
      'IFCACTUATORTYPE:5;IFCAIRTERMINALBOXTYPE:5;IFCAIRTERMINALTYPE:5;IFCAIRTOAIRHEATRECOVERYTYPE:5;' +
      'IFCALARMTYPE:5;IFCAPPROVALRELATIONSHIP:3;IFCAUDIOVISUALAPPLIANCETYPE:5;IFCBEAMTYPE:5;' +
      'IFCBEARINGTYPE:5;IFCBOILERTYPE:5;IFCBUILDINGELEMENTPARTTYPE:5;IFCBUILDINGELEMENTPROXYTYPE:5;' +
      'IFCBUILTELEMENTTYPE:5;IFCBURNERTYPE:5;IFCCABLECARRIERFITTINGTYPE:5;IFCCABLECARRIERSEGMENTTYPE:5;' +
      'IFCCABLEFITTINGTYPE:5;IFCCABLESEGMENTTYPE:5;IFCCAISSONFOUNDATIONTYPE:5;IFCCHILLERTYPE:5;' +
      'IFCCHIMNEYTYPE:5;IFCCIVILELEMENTTYPE:5;IFCCOILTYPE:5;IFCCOLUMNTYPE:5;' +
      'IFCCOMMUNICATIONSAPPLIANCETYPE:5;IFCCOMPLEXPROPERTY:3;IFCCOMPLEXPROPERTYTEMPLATE:6;' +
      'IFCCOMPRESSORTYPE:5;IFCCONDENSERTYPE:5;IFCCONSTRUCTIONEQUIPMENTRESOURCETYPE:5;' +
      'IFCCONSTRUCTIONMATERIALRESOURCETYPE:5;IFCCONSTRUCTIONPRODUCTRESOURCETYPE:5;IFCCONTROLLERTYPE:5;' +
      'IFCCONVEYORSEGMENTTYPE:5;IFCCOOLEDBEAMTYPE:5;IFCCOOLINGTOWERTYPE:5;IFCCOURSETYPE:5;' +
      'IFCCOVERINGTYPE:5;IFCCREWRESOURCETYPE:5;IFCCURTAINWALLTYPE:5;IFCDAMPERTYPE:5;' +
      'IFCDEEPFOUNDATIONTYPE:5;IFCDISCRETEACCESSORYTYPE:5;IFCDISTRIBUTIONBOARDTYPE:5;' +
      'IFCDISTRIBUTIONCHAMBERELEMENTTYPE:5;IFCDISTRIBUTIONELEMENTTYPE:5;' +
      'IFCDOCUMENTINFORMATIONRELATIONSHIP:3;IFCDOORTYPE:5;IFCDUCTFITTINGTYPE:5;IFCDUCTSEGMENTTYPE:5;' +
      'IFCDUCTSILENCERTYPE:5;IFCELECTRICAPPLIANCETYPE:5;IFCELECTRICDISTRIBUTIONBOARDTYPE:5;' +
      'IFCELECTRICFLOWSTORAGEDEVICETYPE:5;IFCELECTRICFLOWTREATMENTDEVICETYPE:5;IFCELECTRICGENERATORTYPE:5;' +
      'IFCELECTRICMOTORTYPE:5;IFCELECTRICTIMECONTROLTYPE:5;IFCELEMENTASSEMBLYTYPE:5;IFCELEMENTQUANTITY:5;' +
      'IFCENGINETYPE:5;IFCEVAPORATIVECOOLERTYPE:5;IFCEVAPORATORTYPE:5;IFCEVENTTYPE:5;' +
      'IFCEXTERNALREFERENCERELATIONSHIP:3;IFCFANTYPE:5;IFCFASTENERTYPE:5;IFCFILTERTYPE:5;' +
      'IFCFIRESUPPRESSIONTERMINALTYPE:5;IFCFLOWINSTRUMENTTYPE:5;IFCFLOWMETERTYPE:5;IFCFOOTINGTYPE:5;' +
      'IFCFURNISHINGELEMENTTYPE:5;IFCFURNITURETYPE:5;IFCGEOGRAPHICELEMENTTYPE:5;IFCHEATEXCHANGERTYPE:5;' +
      'IFCHUMIDIFIERTYPE:5;IFCIMPACTPROTECTIONDEVICETYPE:5;IFCINTERCEPTORTYPE:5;IFCJUNCTIONBOXTYPE:5;' +
      'IFCKERBTYPE:5;IFCLABORRESOURCETYPE:5;IFCLAMPTYPE:5;IFCLIGHTFIXTURETYPE:5;IFCLIQUIDTERMINALTYPE:5;' +
      'IFCMATERIALCLASSIFICATIONRELATIONSHIP:0;IFCMATERIALCONSTITUENTSET:2;IFCMATERIALPROPERTIES:2;' +
      'IFCMATERIALRELATIONSHIP:3;IFCMECHANICALFASTENERTYPE:5;IFCMEDICALDEVICETYPE:5;IFCMEMBERTYPE:5;' +
      'IFCMOBILETELECOMMUNICATIONSAPPLIANCETYPE:5;IFCMOORINGDEVICETYPE:5;IFCMOTORCONNECTIONTYPE:5;' +
      'IFCNAVIGATIONELEMENTTYPE:5;IFCORGANIZATIONRELATIONSHIP:3;IFCOUTLETTYPE:5;IFCPAVEMENTTYPE:5;' +
      'IFCPHYSICALCOMPLEXQUANTITY:2;IFCPILETYPE:5;IFCPIPEFITTINGTYPE:5;IFCPIPESEGMENTTYPE:5;IFCPLATETYPE:5;' +
      'IFCPRESENTATIONLAYERASSIGNMENT:2;IFCPRESENTATIONLAYERWITHSTYLE:2;IFCPROCEDURETYPE:5;' +
      'IFCPROFILEPROPERTIES:2;IFCPROPERTYSET:4;IFCPROPERTYSETTEMPLATE:6;' +
      'IFCPROTECTIVEDEVICETRIPPINGUNITTYPE:5;IFCPROTECTIVEDEVICETYPE:5;IFCPUMPTYPE:5;IFCRAILINGTYPE:5;' +
      'IFCRAILTYPE:5;IFCRAMPFLIGHTTYPE:5;IFCRAMPTYPE:5;IFCREINFORCINGBARTYPE:5;IFCREINFORCINGMESHTYPE:5;' +
      'IFCRELADHERESTOELEMENT:5;IFCRELAGGREGATES:5;IFCRELASSIGNSTOACTOR:4;IFCRELASSIGNSTOCONTROL:4;' +
      'IFCRELASSIGNSTOGROUP:4;IFCRELASSIGNSTOGROUPBYFACTOR:4;IFCRELASSIGNSTOPROCESS:4;' +
      'IFCRELASSIGNSTOPRODUCT:4;IFCRELASSIGNSTORESOURCE:4;IFCRELASSOCIATESAPPROVAL:4;' +
      'IFCRELASSOCIATESCLASSIFICATION:4;IFCRELASSOCIATESCONSTRAINT:4;IFCRELASSOCIATESDOCUMENT:4;' +
      'IFCRELASSOCIATESLIBRARY:4;IFCRELASSOCIATESMATERIAL:4;IFCRELASSOCIATESPROFILEDEF:4;' +
      'IFCRELCONNECTSWITHREALIZINGELEMENTS:7;IFCRELCONTAINEDINSPATIALSTRUCTURE:4;' +
      'IFCRELCOVERSBLDGELEMENTS:5;IFCRELCOVERSSPACES:5;IFCRELDECLARES:5;IFCRELDEFINESBYOBJECT:4;' +
      'IFCRELDEFINESBYPROPERTIES:4,5;IFCRELDEFINESBYTEMPLATE:4;IFCRELDEFINESBYTYPE:4;' +
      'IFCRELFLOWCONTROLELEMENTS:4;IFCRELPOSITIONS:5;IFCRELREFERENCEDINSPATIALSTRUCTURE:4;' +
      'IFCRELSERVICESBUILDINGS:5;IFCRESOURCEAPPROVALRELATIONSHIP:2;IFCRESOURCECONSTRAINTRELATIONSHIP:3;' +
      'IFCROOFTYPE:5;IFCSANITARYTERMINALTYPE:5;IFCSENSORTYPE:5;IFCSHADINGDEVICETYPE:5;IFCSIGNALTYPE:5;' +
      'IFCSIGNTYPE:5;IFCSLABTYPE:5;IFCSOLARDEVICETYPE:5;IFCSPACEHEATERTYPE:5;IFCSPACETYPE:5;' +
      'IFCSPATIALZONETYPE:5;IFCSTACKTERMINALTYPE:5;IFCSTAIRFLIGHTTYPE:5;IFCSTAIRTYPE:5;' +
      'IFCSUBCONTRACTRESOURCETYPE:5;IFCSWITCHINGDEVICETYPE:5;IFCSYSTEMFURNITUREELEMENTTYPE:5;IFCTANKTYPE:5;' +
      'IFCTASKTYPE:5;IFCTENDONANCHORTYPE:5;IFCTENDONCONDUITTYPE:5;IFCTENDONTYPE:5;IFCTRACKELEMENTTYPE:5;' +
      'IFCTRANSFORMERTYPE:5;IFCTRANSPORTELEMENTTYPE:5;IFCTUBEBUNDLETYPE:5;IFCTYPEOBJECT:5;IFCTYPEPRODUCT:5;' +
      'IFCUNITARYCONTROLELEMENTTYPE:5;IFCUNITARYEQUIPMENTTYPE:5;IFCVALVETYPE:5;IFCVEHICLETYPE:5;' +
      'IFCVIBRATIONDAMPERTYPE:5;IFCVIBRATIONISOLATORTYPE:5;IFCWALLTYPE:5;IFCWASTETERMINALTYPE:5;' +
      'IFCWINDOWTYPE:5'
  };
  const ATTRIBUTE_NAMES =
    '1IFC2DCOMPOSITECURVE:IFCCOMPOSITECURVE:;' +
    '6IFCACTIONREQUEST:IFCCONTROL:PredefinedType,Status,LongDescription;' +
    '1IFCACTIONREQUEST:IFCCONTROL:RequestID;7IFCACTOR:IFCOBJECT:TheActor;' +
    '7IFCACTORROLE::Role,UserDefinedRole,Description;' +
    '6IFCACTUATOR:IFCDISTRIBUTIONCONTROLELEMENT:PredefinedType;' +
    '7IFCACTUATORTYPE:IFCDISTRIBUTIONCONTROLELEMENTTYPE:PredefinedType;' +
    '7IFCADDRESS::Purpose,Description,UserDefinedPurpose;6IFCADVANCEDBREP:IFCMANIFOLDSOLIDBREP:;' +
    '6IFCADVANCEDBREPWITHVOIDS:IFCADVANCEDBREP:Voids;6IFCADVANCEDFACE:IFCFACESURFACE:;' +
    '6IFCAIRTERMINAL:IFCFLOWTERMINAL:PredefinedType;6IFCAIRTERMINALBOX:IFCFLOWCONTROLLER:PredefinedType;' +
    '7IFCAIRTERMINALBOXTYPE:IFCFLOWCONTROLLERTYPE:PredefinedType;' +
    '7IFCAIRTERMINALTYPE:IFCFLOWTERMINALTYPE:PredefinedType;' +
    '6IFCAIRTOAIRHEATRECOVERY:IFCENERGYCONVERSIONDEVICE:PredefinedType;' +
    '7IFCAIRTOAIRHEATRECOVERYTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;' +
    '6IFCALARM:IFCDISTRIBUTIONCONTROLELEMENT:PredefinedType;' +
    '7IFCALARMTYPE:IFCDISTRIBUTIONCONTROLELEMENTTYPE:PredefinedType;' +
    '4IFCALIGNMENT:IFCLINEARPOSITIONINGELEMENT:PredefinedType;' +
    '4IFCALIGNMENTCANT:IFCLINEARELEMENT:RailHeadDistance;' +
    '4IFCALIGNMENTCANTSEGMENT:IFCALIGNMENTPARAMETERSEGMENT:StartDistAlong,HorizontalLength,StartCantLeft,EndCantLeft,StartCantRight,EndCantRight,PredefinedType;' +
    '4IFCALIGNMENTHORIZONTAL:IFCLINEARELEMENT:;' +
    '4IFCALIGNMENTHORIZONTALSEGMENT:IFCALIGNMENTPARAMETERSEGMENT:StartPoint,StartDirection,StartRadiusOfCurvature,EndRadiusOfCurvature,SegmentLength,GravityCenterLineHeight,PredefinedType;' +
    '4IFCALIGNMENTPARAMETERSEGMENT::StartTag,EndTag;' +
    '4IFCALIGNMENTSEGMENT:IFCLINEARELEMENT:DesignParameters;4IFCALIGNMENTVERTICAL:IFCLINEARELEMENT:;' +
    '4IFCALIGNMENTVERTICALSEGMENT:IFCALIGNMENTPARAMETERSEGMENT:StartDistAlong,HorizontalLength,StartHeight,StartGradient,EndGradient,RadiusOfCurvature,PredefinedType;' +
    '1IFCANGULARDIMENSION:IFCDIMENSIONCURVEDIRECTEDCALLOUT:;3IFCANNOTATION:IFCPRODUCT:;' +
    '4IFCANNOTATION:IFCPRODUCT:PredefinedType;1IFCANNOTATIONCURVEOCCURRENCE:IFCANNOTATIONOCCURRENCE:;' +
    '7IFCANNOTATIONFILLAREA:IFCGEOMETRICREPRESENTATIONITEM:OuterBoundary,InnerBoundaries;' +
    '1IFCANNOTATIONFILLAREAOCCURRENCE:IFCANNOTATIONOCCURRENCE:FillStyleTarget,GlobalOrLocal;' +
    '1IFCANNOTATIONOCCURRENCE:IFCSTYLEDITEM:;' +
    '1IFCANNOTATIONSURFACE:IFCGEOMETRICREPRESENTATIONITEM:Item,TextureCoordinates;' +
    '1IFCANNOTATIONSURFACEOCCURRENCE:IFCANNOTATIONOCCURRENCE:;' +
    '1IFCANNOTATIONSYMBOLOCCURRENCE:IFCANNOTATIONOCCURRENCE:;' +
    '1IFCANNOTATIONTEXTOCCURRENCE:IFCANNOTATIONOCCURRENCE:;' +
    '7IFCAPPLICATION::ApplicationDeveloper,Version,ApplicationFullName,ApplicationIdentifier;' +
    '1IFCAPPLIEDVALUE::Name,Description,AppliedValue,UnitBasis,ApplicableDate,FixedUntilDate;' +
    '6IFCAPPLIEDVALUE::Name,Description,AppliedValue,UnitBasis,ApplicableDate,FixedUntilDate,Category,Condition,ArithmeticOperator,Components;' +
    '1IFCAPPLIEDVALUERELATIONSHIP::ComponentOfTotal,Components,ArithmeticOperator,Name,Description;' +
    '1IFCAPPROVAL::Description,ApprovalDateTime,ApprovalStatus,ApprovalLevel,ApprovalQualifier,Name,Identifier;' +
    '6IFCAPPROVAL::Identifier,Name,Description,TimeOfApproval,Status,Level,Qualifier,RequestingApproval,GivingApproval;' +
    '1IFCAPPROVALACTORRELATIONSHIP::Actor,Approval,Role;' +
    '1IFCAPPROVALPROPERTYRELATIONSHIP::ApprovedProperties,Approval;' +
    '1IFCAPPROVALRELATIONSHIP::RelatedApproval,RelatingApproval,Description,Name;' +
    '6IFCAPPROVALRELATIONSHIP:IFCRESOURCELEVELRELATIONSHIP:RelatingApproval,RelatedApprovals;' +
    '7IFCARBITRARYCLOSEDPROFILEDEF:IFCPROFILEDEF:OuterCurve;' +
    '7IFCARBITRARYOPENPROFILEDEF:IFCPROFILEDEF:Curve;' +
    '7IFCARBITRARYPROFILEDEFWITHVOIDS:IFCARBITRARYCLOSEDPROFILEDEF:InnerCurves;' +
    '1IFCASSET:IFCGROUP:AssetID,OriginalValue,CurrentValue,TotalReplacementCost,Owner,User,ResponsiblePerson,IncorporationDate,DepreciatedValue;' +
    '6IFCASSET:IFCGROUP:Identification,OriginalValue,CurrentValue,TotalReplacementCost,Owner,User,ResponsiblePerson,IncorporationDate,DepreciatedValue;' +
    '1IFCASYMMETRICISHAPEPROFILEDEF:IFCISHAPEPROFILEDEF:TopFlangeWidth,TopFlangeThickness,TopFlangeFilletRadius,CentreOfGravityInY;' +
    '6IFCASYMMETRICISHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:BottomFlangeWidth,OverallDepth,WebThickness,BottomFlangeThickness,BottomFlangeFilletRadius,TopFlangeWidth,TopFlangeThickness,TopFlangeFilletRadius,BottomFlangeEdgeRadius,BottomFlangeSlope,TopFlangeEdgeRadius,TopFlangeSlope;' +
    '6IFCAUDIOVISUALAPPLIANCE:IFCFLOWTERMINAL:PredefinedType;' +
    '6IFCAUDIOVISUALAPPLIANCETYPE:IFCFLOWTERMINALTYPE:PredefinedType;' +
    '7IFCAXIS1PLACEMENT:IFCPLACEMENT:Axis;7IFCAXIS2PLACEMENT2D:IFCPLACEMENT:RefDirection;' +
    '7IFCAXIS2PLACEMENT3D:IFCPLACEMENT:Axis,RefDirection;' +
    '4IFCAXIS2PLACEMENTLINEAR:IFCPLACEMENT:Axis,RefDirection;1IFCBEAM:IFCBUILDINGELEMENT:;' +
    '2IFCBEAM:IFCBUILDINGELEMENT:PredefinedType;4IFCBEAM:IFCBUILTELEMENT:PredefinedType;' +
    '2IFCBEAMSTANDARDCASE:IFCBEAM:;3IFCBEAMTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;' +
    '4IFCBEAMTYPE:IFCBUILTELEMENTTYPE:PredefinedType;4IFCBEARING:IFCBUILTELEMENT:PredefinedType;' +
    '4IFCBEARINGTYPE:IFCBUILTELEMENTTYPE:PredefinedType;1IFCBEZIERCURVE:IFCBSPLINECURVE:;' +
    '7IFCBLOBTEXTURE:IFCSURFACETEXTURE:RasterFormat,RasterCode;' +
    '7IFCBLOCK:IFCCSGPRIMITIVE3D:XLength,YLength,ZLength;' +
    '6IFCBOILER:IFCENERGYCONVERSIONDEVICE:PredefinedType;' +
    '7IFCBOILERTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;' +
    '7IFCBOOLEANCLIPPINGRESULT:IFCBOOLEANRESULT:;' +
    '7IFCBOOLEANRESULT:IFCGEOMETRICREPRESENTATIONITEM:Operator,FirstOperand,SecondOperand;' +
    '4IFCBOREHOLE:IFCGEOTECHNICALASSEMBLY:;7IFCBOUNDARYCONDITION::Name;' +
    '6IFCBOUNDARYCURVE:IFCCOMPOSITECURVEONSURFACE:;' +
    '1IFCBOUNDARYEDGECONDITION:IFCBOUNDARYCONDITION:LinearStiffnessByLengthX,LinearStiffnessByLengthY,LinearStiffnessByLengthZ,RotationalStiffnessByLengthX,RotationalStiffnessByLengthY,RotationalStiffnessByLengthZ;' +
    '6IFCBOUNDARYEDGECONDITION:IFCBOUNDARYCONDITION:TranslationalStiffnessByLengthX,TranslationalStiffnessByLengthY,TranslationalStiffnessByLengthZ,RotationalStiffnessByLengthX,RotationalStiffnessByLengthY,RotationalStiffnessByLengthZ;' +
    '1IFCBOUNDARYFACECONDITION:IFCBOUNDARYCONDITION:LinearStiffnessByAreaX,LinearStiffnessByAreaY,LinearStiffnessByAreaZ;' +
    '6IFCBOUNDARYFACECONDITION:IFCBOUNDARYCONDITION:TranslationalStiffnessByAreaX,TranslationalStiffnessByAreaY,TranslationalStiffnessByAreaZ;' +
    '1IFCBOUNDARYNODECONDITION:IFCBOUNDARYCONDITION:LinearStiffnessX,LinearStiffnessY,LinearStiffnessZ,RotationalStiffnessX,RotationalStiffnessY,RotationalStiffnessZ;' +
    '6IFCBOUNDARYNODECONDITION:IFCBOUNDARYCONDITION:TranslationalStiffnessX,TranslationalStiffnessY,TranslationalStiffnessZ,RotationalStiffnessX,RotationalStiffnessY,RotationalStiffnessZ;' +
    '7IFCBOUNDARYNODECONDITIONWARPING:IFCBOUNDARYNODECONDITION:WarpingStiffness;' +
    '7IFCBOUNDEDCURVE:IFCCURVE:;7IFCBOUNDEDSURFACE:IFCSURFACE:;' +
    '7IFCBOUNDINGBOX:IFCGEOMETRICREPRESENTATIONITEM:Corner,XDim,YDim,ZDim;' +
    '7IFCBOXEDHALFSPACE:IFCHALFSPACESOLID:Enclosure;4IFCBRIDGE:IFCFACILITY:PredefinedType;' +
    '4IFCBRIDGEPART:IFCFACILITYPART:PredefinedType;' +
    '7IFCBSPLINECURVE:IFCBOUNDEDCURVE:Degree,ControlPointsList,CurveForm,ClosedCurve,SelfIntersect;' +
    '6IFCBSPLINECURVEWITHKNOTS:IFCBSPLINECURVE:KnotMultiplicities,Knots,KnotSpec;' +
    '6IFCBSPLINESURFACE:IFCBOUNDEDSURFACE:UDegree,VDegree,ControlPointsList,SurfaceForm,UClosed,VClosed,SelfIntersect;' +
    '6IFCBSPLINESURFACEWITHKNOTS:IFCBSPLINESURFACE:UMultiplicities,VMultiplicities,UKnots,VKnots,KnotSpec;' +
    '4IFCBUILDING:IFCFACILITY:ElevationOfRefHeight,ElevationOfTerrain,BuildingAddress;' +
    '3IFCBUILDING:IFCSPATIALSTRUCTUREELEMENT:ElevationOfRefHeight,ElevationOfTerrain,BuildingAddress;' +
    '3IFCBUILDINGELEMENT:IFCELEMENT:;1IFCBUILDINGELEMENTCOMPONENT:IFCBUILDINGELEMENT:;' +
    '1IFCBUILDINGELEMENTPART:IFCBUILDINGELEMENTCOMPONENT:;' +
    '6IFCBUILDINGELEMENTPART:IFCELEMENTCOMPONENT:PredefinedType;' +
    '6IFCBUILDINGELEMENTPARTTYPE:IFCELEMENTCOMPONENTTYPE:PredefinedType;' +
    '1IFCBUILDINGELEMENTPROXY:IFCBUILDINGELEMENT:CompositionType;' +
    '2IFCBUILDINGELEMENTPROXY:IFCBUILDINGELEMENT:PredefinedType;' +
    '4IFCBUILDINGELEMENTPROXY:IFCBUILTELEMENT:PredefinedType;' +
    '3IFCBUILDINGELEMENTPROXYTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;' +
    '4IFCBUILDINGELEMENTPROXYTYPE:IFCBUILTELEMENTTYPE:PredefinedType;' +
    '3IFCBUILDINGELEMENTTYPE:IFCELEMENTTYPE:;7IFCBUILDINGSTOREY:IFCSPATIALSTRUCTUREELEMENT:Elevation;' +
    '6IFCBUILDINGSYSTEM:IFCSYSTEM:PredefinedType,LongName;4IFCBUILTELEMENT:IFCELEMENT:;' +
    '4IFCBUILTELEMENTTYPE:IFCELEMENTTYPE:;4IFCBUILTSYSTEM:IFCSYSTEM:PredefinedType,LongName;' +
    '6IFCBURNER:IFCENERGYCONVERSIONDEVICE:PredefinedType;' +
    '6IFCBURNERTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;' +
    '6IFCCABLECARRIERFITTING:IFCFLOWFITTING:PredefinedType;' +
    '7IFCCABLECARRIERFITTINGTYPE:IFCFLOWFITTINGTYPE:PredefinedType;' +
    '6IFCCABLECARRIERSEGMENT:IFCFLOWSEGMENT:PredefinedType;' +
    '7IFCCABLECARRIERSEGMENTTYPE:IFCFLOWSEGMENTTYPE:PredefinedType;' +
    '6IFCCABLEFITTING:IFCFLOWFITTING:PredefinedType;' +
    '6IFCCABLEFITTINGTYPE:IFCFLOWFITTINGTYPE:PredefinedType;' +
    '6IFCCABLESEGMENT:IFCFLOWSEGMENT:PredefinedType;' +
    '7IFCCABLESEGMENTTYPE:IFCFLOWSEGMENTTYPE:PredefinedType;' +
    '4IFCCAISSONFOUNDATION:IFCDEEPFOUNDATION:PredefinedType;' +
    '4IFCCAISSONFOUNDATIONTYPE:IFCDEEPFOUNDATIONTYPE:PredefinedType;' +
    '1IFCCALENDARDATE::DayComponent,MonthComponent,YearComponent;7IFCCARTESIANPOINT:IFCPOINT:Coordinates;' +
    '2IFCCARTESIANPOINTLIST2D:IFCCARTESIANPOINTLIST:CoordList;' +
    '4IFCCARTESIANPOINTLIST2D:IFCCARTESIANPOINTLIST:CoordList,TagList;' +
    '2IFCCARTESIANPOINTLIST3D:IFCCARTESIANPOINTLIST:CoordList;' +
    '4IFCCARTESIANPOINTLIST3D:IFCCARTESIANPOINTLIST:CoordList,TagList;' +
    '6IFCCARTESIANPOINTLIST:IFCGEOMETRICREPRESENTATIONITEM:;' +
    '7IFCCARTESIANTRANSFORMATIONOPERATOR2D:IFCCARTESIANTRANSFORMATIONOPERATOR:;' +
    '7IFCCARTESIANTRANSFORMATIONOPERATOR2DNONUNIFORM:IFCCARTESIANTRANSFORMATIONOPERATOR2D:Scale2;' +
    '7IFCCARTESIANTRANSFORMATIONOPERATOR3D:IFCCARTESIANTRANSFORMATIONOPERATOR:Axis3;' +
    '7IFCCARTESIANTRANSFORMATIONOPERATOR3DNONUNIFORM:IFCCARTESIANTRANSFORMATIONOPERATOR3D:Scale2,Scale3;' +
    '7IFCCARTESIANTRANSFORMATIONOPERATOR:IFCGEOMETRICREPRESENTATIONITEM:Axis1,Axis2,LocalOrigin,Scale;' +
    '7IFCCENTERLINEPROFILEDEF:IFCARBITRARYOPENPROFILEDEF:Thickness;' +
    '1IFCCHAMFEREDGEFEATURE:IFCEDGEFEATURE:Width,Height;' +
    '6IFCCHILLER:IFCENERGYCONVERSIONDEVICE:PredefinedType;' +
    '7IFCCHILLERTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;' +
    '2IFCCHIMNEY:IFCBUILDINGELEMENT:PredefinedType;4IFCCHIMNEY:IFCBUILTELEMENT:PredefinedType;' +
    '2IFCCHIMNEYTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;' +
    '4IFCCHIMNEYTYPE:IFCBUILTELEMENTTYPE:PredefinedType;7IFCCIRCLE:IFCCONIC:Radius;' +
    '7IFCCIRCLEHOLLOWPROFILEDEF:IFCCIRCLEPROFILEDEF:WallThickness;' +
    '7IFCCIRCLEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:Radius;6IFCCIVILELEMENT:IFCELEMENT:;' +
    '6IFCCIVILELEMENTTYPE:IFCELEMENTTYPE:;1IFCCLASSIFICATION::Source,Edition,EditionDate,Name;' +
    '2IFCCLASSIFICATION:IFCEXTERNALINFORMATION:Source,Edition,EditionDate,Name,Description,Location,ReferenceTokens;' +
    '4IFCCLASSIFICATION:IFCEXTERNALINFORMATION:Source,Edition,EditionDate,Name,Description,Specification,ReferenceTokens;' +
    '1IFCCLASSIFICATIONITEM::Notation,ItemOf,Title;' +
    '1IFCCLASSIFICATIONITEMRELATIONSHIP::RelatingItem,RelatedItems;' +
    '1IFCCLASSIFICATIONNOTATION::NotationFacets;1IFCCLASSIFICATIONNOTATIONFACET::NotationValue;' +
    '1IFCCLASSIFICATIONREFERENCE:IFCEXTERNALREFERENCE:ReferencedSource;' +
    '6IFCCLASSIFICATIONREFERENCE:IFCEXTERNALREFERENCE:ReferencedSource,Description,Sort;' +
    '7IFCCLOSEDSHELL:IFCCONNECTEDFACESET:;4IFCCLOTHOID:IFCSPIRAL:ClothoidConstant;' +
    '6IFCCOIL:IFCENERGYCONVERSIONDEVICE:PredefinedType;' +
    '7IFCCOILTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;' +
    '7IFCCOLOURRGB:IFCCOLOURSPECIFICATION:Red,Green,Blue;' +
    '6IFCCOLOURRGBLIST:IFCPRESENTATIONITEM:ColourList;1IFCCOLOURSPECIFICATION::Name;' +
    '6IFCCOLOURSPECIFICATION:IFCPRESENTATIONITEM:Name;1IFCCOLUMN:IFCBUILDINGELEMENT:;' +
    '2IFCCOLUMN:IFCBUILDINGELEMENT:PredefinedType;4IFCCOLUMN:IFCBUILTELEMENT:PredefinedType;' +
    '2IFCCOLUMNSTANDARDCASE:IFCCOLUMN:;3IFCCOLUMNTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;' +
    '4IFCCOLUMNTYPE:IFCBUILTELEMENTTYPE:PredefinedType;' +
    '6IFCCOMMUNICATIONSAPPLIANCE:IFCFLOWTERMINAL:PredefinedType;' +
    '6IFCCOMMUNICATIONSAPPLIANCETYPE:IFCFLOWTERMINALTYPE:PredefinedType;' +
    '7IFCCOMPLEXPROPERTY:IFCPROPERTY:UsageName,HasProperties;' +
    '6IFCCOMPLEXPROPERTYTEMPLATE:IFCPROPERTYTEMPLATE:UsageName,TemplateType,HasPropertyTemplates;' +
    '7IFCCOMPOSITECURVE:IFCBOUNDEDCURVE:Segments,SelfIntersect;' +
    '6IFCCOMPOSITECURVEONSURFACE:IFCCOMPOSITECURVE:;' +
    '3IFCCOMPOSITECURVESEGMENT:IFCGEOMETRICREPRESENTATIONITEM:Transition,SameSense,ParentCurve;' +
    '4IFCCOMPOSITECURVESEGMENT:IFCSEGMENT:SameSense,ParentCurve;' +
    '7IFCCOMPOSITEPROFILEDEF:IFCPROFILEDEF:Profiles,Label;' +
    '6IFCCOMPRESSOR:IFCFLOWMOVINGDEVICE:PredefinedType;' +
    '7IFCCOMPRESSORTYPE:IFCFLOWMOVINGDEVICETYPE:PredefinedType;' +
    '6IFCCONDENSER:IFCENERGYCONVERSIONDEVICE:PredefinedType;' +
    '7IFCCONDENSERTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;1IFCCONDITION:IFCGROUP:;' +
    '1IFCCONDITIONCRITERION:IFCCONTROL:Criterion,CriterionDateTime;7IFCCONIC:IFCCURVE:Position;' +
    '7IFCCONNECTEDFACESET:IFCTOPOLOGICALREPRESENTATIONITEM:CfsFaces;' +
    '7IFCCONNECTIONCURVEGEOMETRY:IFCCONNECTIONGEOMETRY:CurveOnRelatingElement,CurveOnRelatedElement;' +
    '7IFCCONNECTIONGEOMETRY::;' +
    '7IFCCONNECTIONPOINTECCENTRICITY:IFCCONNECTIONPOINTGEOMETRY:EccentricityInX,EccentricityInY,EccentricityInZ;' +
    '7IFCCONNECTIONPOINTGEOMETRY:IFCCONNECTIONGEOMETRY:PointOnRelatingElement,PointOnRelatedElement;' +
    '1IFCCONNECTIONPORTGEOMETRY:IFCCONNECTIONGEOMETRY:LocationAtRelatingElement,LocationAtRelatedElement,ProfileOfPort;' +
    '7IFCCONNECTIONSURFACEGEOMETRY:IFCCONNECTIONGEOMETRY:SurfaceOnRelatingElement,SurfaceOnRelatedElement;' +
    '6IFCCONNECTIONVOLUMEGEOMETRY:IFCCONNECTIONGEOMETRY:VolumeOnRelatingElement,VolumeOnRelatedElement;' +
    '7IFCCONSTRAINT::Name,Description,ConstraintGrade,ConstraintSource,CreatingActor,CreationTime,UserDefinedGrade;' +
    '1IFCCONSTRAINTAGGREGATIONRELATIONSHIP::Name,Description,RelatingConstraint,RelatedConstraints,LogicalAggregator;' +
    '1IFCCONSTRAINTCLASSIFICATIONRELATIONSHIP::ClassifiedConstraint,RelatedClassifications;' +
    '1IFCCONSTRAINTRELATIONSHIP::Name,Description,RelatingConstraint,RelatedConstraints;' +
    '1IFCCONSTRUCTIONEQUIPMENTRESOURCE:IFCCONSTRUCTIONRESOURCE:;' +
    '6IFCCONSTRUCTIONEQUIPMENTRESOURCE:IFCCONSTRUCTIONRESOURCE:PredefinedType;' +
    '6IFCCONSTRUCTIONEQUIPMENTRESOURCETYPE:IFCCONSTRUCTIONRESOURCETYPE:PredefinedType;' +
    '6IFCCONSTRUCTIONMATERIALRESOURCE:IFCCONSTRUCTIONRESOURCE:PredefinedType;' +
    '1IFCCONSTRUCTIONMATERIALRESOURCE:IFCCONSTRUCTIONRESOURCE:Suppliers,UsageRatio;' +
    '6IFCCONSTRUCTIONMATERIALRESOURCETYPE:IFCCONSTRUCTIONRESOURCETYPE:PredefinedType;' +
    '1IFCCONSTRUCTIONPRODUCTRESOURCE:IFCCONSTRUCTIONRESOURCE:;' +
    '6IFCCONSTRUCTIONPRODUCTRESOURCE:IFCCONSTRUCTIONRESOURCE:PredefinedType;' +
    '6IFCCONSTRUCTIONPRODUCTRESOURCETYPE:IFCCONSTRUCTIONRESOURCETYPE:PredefinedType;' +
    '1IFCCONSTRUCTIONRESOURCE:IFCRESOURCE:ResourceIdentifier,ResourceGroup,ResourceConsumption,BaseQuantity;' +
    '6IFCCONSTRUCTIONRESOURCE:IFCRESOURCE:Usage,BaseCosts,BaseQuantity;' +
    '6IFCCONSTRUCTIONRESOURCETYPE:IFCTYPERESOURCE:BaseCosts,BaseQuantity;' +
    '6IFCCONTEXT:IFCOBJECTDEFINITION:ObjectType,LongName,Phase,RepresentationContexts,UnitsInContext;' +
    '7IFCCONTEXTDEPENDENTUNIT:IFCNAMEDUNIT:Name;1IFCCONTROL:IFCOBJECT:;' +
    '6IFCCONTROL:IFCOBJECT:Identification;6IFCCONTROLLER:IFCDISTRIBUTIONCONTROLELEMENT:PredefinedType;' +
    '7IFCCONTROLLERTYPE:IFCDISTRIBUTIONCONTROLELEMENTTYPE:PredefinedType;' +
    '7IFCCONVERSIONBASEDUNIT:IFCNAMEDUNIT:Name,ConversionFactor;' +
    '6IFCCONVERSIONBASEDUNITWITHOFFSET:IFCCONVERSIONBASEDUNIT:ConversionOffset;' +
    '4IFCCONVEYORSEGMENT:IFCFLOWSEGMENT:PredefinedType;' +
    '4IFCCONVEYORSEGMENTTYPE:IFCFLOWSEGMENTTYPE:PredefinedType;' +
    '6IFCCOOLEDBEAM:IFCENERGYCONVERSIONDEVICE:PredefinedType;' +
    '7IFCCOOLEDBEAMTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;' +
    '6IFCCOOLINGTOWER:IFCENERGYCONVERSIONDEVICE:PredefinedType;' +
    '7IFCCOOLINGTOWERTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;' +
    '1IFCCOORDINATEDUNIVERSALTIMEOFFSET::HourOffset,MinuteOffset,Sense;' +
    '6IFCCOORDINATEOPERATION::SourceCRS,TargetCRS;' +
    '4IFCCOORDINATEREFERENCESYSTEM::Name,Description,GeodeticDatum;' +
    '2IFCCOORDINATEREFERENCESYSTEM::Name,Description,GeodeticDatum,VerticalDatum;' +
    '4IFCCOSINESPIRAL:IFCSPIRAL:CosineTerm,ConstantTerm;1IFCCOSTITEM:IFCCONTROL:;' +
    '6IFCCOSTITEM:IFCCONTROL:PredefinedType,CostValues,CostQuantities;' +
    '6IFCCOSTSCHEDULE:IFCCONTROL:PredefinedType,Status,SubmittedOn,UpdateDate;' +
    '1IFCCOSTSCHEDULE:IFCCONTROL:SubmittedBy,PreparedBy,SubmittedOn,Status,TargetUsers,UpdateDate,ID,PredefinedType;' +
    '6IFCCOSTVALUE:IFCAPPLIEDVALUE:;1IFCCOSTVALUE:IFCAPPLIEDVALUE:CostType,Condition;' +
    '4IFCCOURSE:IFCBUILTELEMENT:PredefinedType;4IFCCOURSETYPE:IFCBUILTELEMENTTYPE:PredefinedType;' +
    '3IFCCOVERING:IFCBUILDINGELEMENT:PredefinedType;4IFCCOVERING:IFCBUILTELEMENT:PredefinedType;' +
    '3IFCCOVERINGTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;' +
    '4IFCCOVERINGTYPE:IFCBUILTELEMENTTYPE:PredefinedType;' +
    '1IFCCRANERAILASHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:OverallHeight,BaseWidth2,Radius,HeadWidth,HeadDepth2,HeadDepth3,WebThickness,BaseWidth4,BaseDepth1,BaseDepth2,BaseDepth3,CentreOfGravityInY;' +
    '1IFCCRANERAILFSHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:OverallHeight,HeadWidth,Radius,HeadDepth2,HeadDepth3,WebThickness,BaseDepth1,BaseDepth2,CentreOfGravityInY;' +
    '1IFCCREWRESOURCE:IFCCONSTRUCTIONRESOURCE:;6IFCCREWRESOURCE:IFCCONSTRUCTIONRESOURCE:PredefinedType;' +
    '6IFCCREWRESOURCETYPE:IFCCONSTRUCTIONRESOURCETYPE:PredefinedType;' +
    '7IFCCSGPRIMITIVE3D:IFCGEOMETRICREPRESENTATIONITEM:Position;' +
    '7IFCCSGSOLID:IFCSOLIDMODEL:TreeRootExpression;' +
    '6IFCCSHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:Depth,Width,WallThickness,Girth,InternalFilletRadius;' +
    '1IFCCSHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:Depth,Width,WallThickness,Girth,InternalFilletRadius,CentreOfGravityInX;' +
    '1IFCCURRENCYRELATIONSHIP::RelatingMonetaryUnit,RelatedMonetaryUnit,ExchangeRate,RateDateTime,RateSource;' +
    '6IFCCURRENCYRELATIONSHIP:IFCRESOURCELEVELRELATIONSHIP:RelatingMonetaryUnit,RelatedMonetaryUnit,ExchangeRate,RateDateTime,RateSource;' +
    '1IFCCURTAINWALL:IFCBUILDINGELEMENT:;2IFCCURTAINWALL:IFCBUILDINGELEMENT:PredefinedType;' +
    '4IFCCURTAINWALL:IFCBUILTELEMENT:PredefinedType;' +
    '3IFCCURTAINWALLTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;' +
    '4IFCCURTAINWALLTYPE:IFCBUILTELEMENTTYPE:PredefinedType;7IFCCURVE:IFCGEOMETRICREPRESENTATIONITEM:;' +
    '7IFCCURVEBOUNDEDPLANE:IFCBOUNDEDSURFACE:BasisSurface,OuterBoundary,InnerBoundaries;' +
    '6IFCCURVEBOUNDEDSURFACE:IFCBOUNDEDSURFACE:BasisSurface,Boundaries,ImplicitOuter;' +
    '4IFCCURVESEGMENT:IFCSEGMENT:Placement,SegmentStart,SegmentLength,ParentCurve;' +
    '1IFCCURVESTYLE:IFCPRESENTATIONSTYLE:CurveFont,CurveWidth,CurveColour;' +
    '6IFCCURVESTYLE:IFCPRESENTATIONSTYLE:CurveFont,CurveWidth,CurveColour,ModelOrDraughting;' +
    '1IFCCURVESTYLEFONT::Name,PatternList;6IFCCURVESTYLEFONT:IFCPRESENTATIONITEM:Name,PatternList;' +
    '1IFCCURVESTYLEFONTANDSCALING::Name,CurveFont,CurveFontScaling;' +
    '2IFCCURVESTYLEFONTANDSCALING:IFCPRESENTATIONITEM:Name,CurveFont,CurveFontScaling;' +
    '4IFCCURVESTYLEFONTANDSCALING:IFCPRESENTATIONITEM:Name,CurveStyleFont,CurveFontScaling;' +
    '1IFCCURVESTYLEFONTPATTERN::VisibleSegmentLength,InvisibleSegmentLength;' +
    '6IFCCURVESTYLEFONTPATTERN:IFCPRESENTATIONITEM:VisibleSegmentLength,InvisibleSegmentLength;' +
    '6IFCCYLINDRICALSURFACE:IFCELEMENTARYSURFACE:Radius;6IFCDAMPER:IFCFLOWCONTROLLER:PredefinedType;' +
    '7IFCDAMPERTYPE:IFCFLOWCONTROLLERTYPE:PredefinedType;1IFCDATEANDTIME::DateComponent,TimeComponent;' +
    '4IFCDEEPFOUNDATION:IFCBUILTELEMENT:;4IFCDEEPFOUNDATIONTYPE:IFCBUILTELEMENTTYPE:;' +
    '1IFCDEFINEDSYMBOL:IFCGEOMETRICREPRESENTATIONITEM:Definition,Target;' +
    '7IFCDERIVEDPROFILEDEF:IFCPROFILEDEF:ParentProfile,Operator,Label;' +
    '3IFCDERIVEDUNIT::Elements,UnitType,UserDefinedType;' +
    '4IFCDERIVEDUNIT::Elements,UnitType,UserDefinedType,Name;7IFCDERIVEDUNITELEMENT::Unit,Exponent;' +
    '1IFCDIAMETERDIMENSION:IFCDIMENSIONCURVEDIRECTEDCALLOUT:;' +
    '7IFCDIMENSIONALEXPONENTS::LengthExponent,MassExponent,TimeExponent,ElectricCurrentExponent,ThermodynamicTemperatureExponent,AmountOfSubstanceExponent,LuminousIntensityExponent;' +
    '1IFCDIMENSIONCALLOUTRELATIONSHIP:IFCDRAUGHTINGCALLOUTRELATIONSHIP:;' +
    '1IFCDIMENSIONCURVE:IFCANNOTATIONCURVEOCCURRENCE:;' +
    '1IFCDIMENSIONCURVEDIRECTEDCALLOUT:IFCDRAUGHTINGCALLOUT:;' +
    '1IFCDIMENSIONCURVETERMINATOR:IFCTERMINATORSYMBOL:Role;' +
    '1IFCDIMENSIONPAIR:IFCDRAUGHTINGCALLOUTRELATIONSHIP:;' +
    '7IFCDIRECTION:IFCGEOMETRICREPRESENTATIONITEM:DirectionRatios;' +
    '4IFCDIRECTRIXCURVESWEPTAREASOLID:IFCSWEPTAREASOLID:Directrix,StartParam,EndParam;' +
    '4IFCDIRECTRIXDERIVEDREFERENCESWEPTAREASOLID:IFCFIXEDREFERENCESWEPTAREASOLID:;' +
    '1IFCDISCRETEACCESSORY:IFCELEMENTCOMPONENT:;6IFCDISCRETEACCESSORY:IFCELEMENTCOMPONENT:PredefinedType;' +
    '1IFCDISCRETEACCESSORYTYPE:IFCELEMENTCOMPONENTTYPE:;' +
    '6IFCDISCRETEACCESSORYTYPE:IFCELEMENTCOMPONENTTYPE:PredefinedType;' +
    '4IFCDISTRIBUTIONBOARD:IFCFLOWCONTROLLER:PredefinedType;' +
    '4IFCDISTRIBUTIONBOARDTYPE:IFCFLOWCONTROLLERTYPE:PredefinedType;' +
    '1IFCDISTRIBUTIONCHAMBERELEMENT:IFCDISTRIBUTIONFLOWELEMENT:;' +
    '6IFCDISTRIBUTIONCHAMBERELEMENT:IFCDISTRIBUTIONFLOWELEMENT:PredefinedType;' +
    '7IFCDISTRIBUTIONCHAMBERELEMENTTYPE:IFCDISTRIBUTIONFLOWELEMENTTYPE:PredefinedType;' +
    '6IFCDISTRIBUTIONCIRCUIT:IFCDISTRIBUTIONSYSTEM:;' +
    '6IFCDISTRIBUTIONCONTROLELEMENT:IFCDISTRIBUTIONELEMENT:;' +
    '1IFCDISTRIBUTIONCONTROLELEMENT:IFCDISTRIBUTIONELEMENT:ControlElementId;' +
    '7IFCDISTRIBUTIONCONTROLELEMENTTYPE:IFCDISTRIBUTIONELEMENTTYPE:;7IFCDISTRIBUTIONELEMENT:IFCELEMENT:;' +
    '7IFCDISTRIBUTIONELEMENTTYPE:IFCELEMENTTYPE:;7IFCDISTRIBUTIONFLOWELEMENT:IFCDISTRIBUTIONELEMENT:;' +
    '7IFCDISTRIBUTIONFLOWELEMENTTYPE:IFCDISTRIBUTIONELEMENTTYPE:;' +
    '1IFCDISTRIBUTIONPORT:IFCPORT:FlowDirection;' +
    '6IFCDISTRIBUTIONPORT:IFCPORT:FlowDirection,PredefinedType,SystemType;' +
    '6IFCDISTRIBUTIONSYSTEM:IFCSYSTEM:LongName,PredefinedType;' +
    '1IFCDOCUMENTELECTRONICFORMAT::FileExtension,MimeContentType,MimeSubtype;' +
    '1IFCDOCUMENTINFORMATION::DocumentId,Name,Description,DocumentReferences,Purpose,IntendedUse,Scope,Revision,DocumentOwner,Editors,CreationTime,LastRevisionTime,ElectronicFormat,ValidFrom,ValidUntil,Confidentiality,Status;' +
    '6IFCDOCUMENTINFORMATION:IFCEXTERNALINFORMATION:Identification,Name,Description,Location,Purpose,IntendedUse,Scope,Revision,DocumentOwner,Editors,CreationTime,LastRevisionTime,ElectronicFormat,ValidFrom,ValidUntil,Confidentiality,Status;' +
    '1IFCDOCUMENTINFORMATIONRELATIONSHIP::RelatingDocument,RelatedDocuments,RelationshipType;' +
    '6IFCDOCUMENTINFORMATIONRELATIONSHIP:IFCRESOURCELEVELRELATIONSHIP:RelatingDocument,RelatedDocuments,RelationshipType;' +
    '1IFCDOCUMENTREFERENCE:IFCEXTERNALREFERENCE:;' +
    '6IFCDOCUMENTREFERENCE:IFCEXTERNALREFERENCE:Description,ReferencedDocument;' +
    '1IFCDOOR:IFCBUILDINGELEMENT:OverallHeight,OverallWidth;' +
    '2IFCDOOR:IFCBUILDINGELEMENT:OverallHeight,OverallWidth,PredefinedType,OperationType,UserDefinedOperationType;' +
    '4IFCDOOR:IFCBUILTELEMENT:OverallHeight,OverallWidth,PredefinedType,OperationType,UserDefinedOperationType;' +
    '6IFCDOORLININGPROPERTIES:IFCPREDEFINEDPROPERTYSET:LiningDepth,LiningThickness,ThresholdDepth,ThresholdThickness,TransomThickness,TransomOffset,LiningOffset,ThresholdOffset,CasingThickness,CasingDepth,ShapeAspectStyle,LiningToPanelOffsetX,LiningToPanelOffsetY;' +
    '1IFCDOORLININGPROPERTIES:IFCPROPERTYSETDEFINITION:LiningDepth,LiningThickness,ThresholdDepth,ThresholdThickness,TransomThickness,TransomOffset,LiningOffset,ThresholdOffset,CasingThickness,CasingDepth,ShapeAspectStyle;' +
    '6IFCDOORPANELPROPERTIES:IFCPREDEFINEDPROPERTYSET:PanelDepth,PanelOperation,PanelWidth,PanelPosition,ShapeAspectStyle;' +
    '1IFCDOORPANELPROPERTIES:IFCPROPERTYSETDEFINITION:PanelDepth,PanelOperation,PanelWidth,PanelPosition,ShapeAspectStyle;' +
    '2IFCDOORSTANDARDCASE:IFCDOOR:;' +
    '3IFCDOORSTYLE:IFCTYPEPRODUCT:OperationType,ConstructionType,ParameterTakesPrecedence,Sizeable;' +
    '2IFCDOORTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType,OperationType,ParameterTakesPrecedence,UserDefinedOperationType;' +
    '4IFCDOORTYPE:IFCBUILTELEMENTTYPE:PredefinedType,OperationType,ParameterTakesPrecedence,UserDefinedOperationType;' +
    '1IFCDRAUGHTINGCALLOUT:IFCGEOMETRICREPRESENTATIONITEM:Contents;' +
    '1IFCDRAUGHTINGCALLOUTRELATIONSHIP::Name,Description,RelatingDraughtingCallout,RelatedDraughtingCallout;' +
    '7IFCDRAUGHTINGPREDEFINEDCOLOUR:IFCPREDEFINEDCOLOUR:;' +
    '7IFCDRAUGHTINGPREDEFINEDCURVEFONT:IFCPREDEFINEDCURVEFONT:;' +
    '1IFCDRAUGHTINGPREDEFINEDTEXTFONT:IFCPREDEFINEDTEXTFONT:;' +
    '6IFCDUCTFITTING:IFCFLOWFITTING:PredefinedType;7IFCDUCTFITTINGTYPE:IFCFLOWFITTINGTYPE:PredefinedType;' +
    '6IFCDUCTSEGMENT:IFCFLOWSEGMENT:PredefinedType;7IFCDUCTSEGMENTTYPE:IFCFLOWSEGMENTTYPE:PredefinedType;' +
    '6IFCDUCTSILENCER:IFCFLOWTREATMENTDEVICE:PredefinedType;' +
    '7IFCDUCTSILENCERTYPE:IFCFLOWTREATMENTDEVICETYPE:PredefinedType;' +
    '4IFCEARTHWORKSCUT:IFCFEATUREELEMENTSUBTRACTION:PredefinedType;' +
    '4IFCEARTHWORKSELEMENT:IFCBUILTELEMENT:;4IFCEARTHWORKSFILL:IFCEARTHWORKSELEMENT:PredefinedType;' +
    '7IFCEDGE:IFCTOPOLOGICALREPRESENTATIONITEM:EdgeStart,EdgeEnd;' +
    '7IFCEDGECURVE:IFCEDGE:EdgeGeometry,SameSense;' +
    '1IFCEDGEFEATURE:IFCFEATUREELEMENTSUBTRACTION:FeatureLength;7IFCEDGELOOP:IFCLOOP:EdgeList;' +
    '1IFCELECTRICALBASEPROPERTIES:IFCENERGYPROPERTIES:ElectricCurrentType,InputVoltage,InputFrequency,FullLoadCurrent,MinimumCircuitCurrent,MaximumPowerInput,RatedPowerInput,InputPhase;' +
    '1IFCELECTRICALCIRCUIT:IFCSYSTEM:;1IFCELECTRICALELEMENT:IFCELEMENT:;' +
    '6IFCELECTRICAPPLIANCE:IFCFLOWTERMINAL:PredefinedType;' +
    '7IFCELECTRICAPPLIANCETYPE:IFCFLOWTERMINALTYPE:PredefinedType;' +
    '6IFCELECTRICDISTRIBUTIONBOARD:IFCFLOWCONTROLLER:PredefinedType;' +
    '6IFCELECTRICDISTRIBUTIONBOARDTYPE:IFCFLOWCONTROLLERTYPE:PredefinedType;' +
    '1IFCELECTRICDISTRIBUTIONPOINT:IFCFLOWCONTROLLER:DistributionPointFunction,UserDefinedFunction;' +
    '6IFCELECTRICFLOWSTORAGEDEVICE:IFCFLOWSTORAGEDEVICE:PredefinedType;' +
    '7IFCELECTRICFLOWSTORAGEDEVICETYPE:IFCFLOWSTORAGEDEVICETYPE:PredefinedType;' +
    '4IFCELECTRICFLOWTREATMENTDEVICE:IFCFLOWTREATMENTDEVICE:PredefinedType;' +
    '4IFCELECTRICFLOWTREATMENTDEVICETYPE:IFCFLOWTREATMENTDEVICETYPE:PredefinedType;' +
    '6IFCELECTRICGENERATOR:IFCENERGYCONVERSIONDEVICE:PredefinedType;' +
    '7IFCELECTRICGENERATORTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;' +
    '1IFCELECTRICHEATERTYPE:IFCFLOWTERMINALTYPE:PredefinedType;' +
    '6IFCELECTRICMOTOR:IFCENERGYCONVERSIONDEVICE:PredefinedType;' +
    '7IFCELECTRICMOTORTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;' +
    '6IFCELECTRICTIMECONTROL:IFCFLOWCONTROLLER:PredefinedType;' +
    '7IFCELECTRICTIMECONTROLTYPE:IFCFLOWCONTROLLERTYPE:PredefinedType;7IFCELEMENT:IFCPRODUCT:Tag;' +
    '7IFCELEMENTARYSURFACE:IFCSURFACE:Position;' +
    '7IFCELEMENTASSEMBLY:IFCELEMENT:AssemblyPlace,PredefinedType;' +
    '6IFCELEMENTASSEMBLYTYPE:IFCELEMENTTYPE:PredefinedType;7IFCELEMENTCOMPONENT:IFCELEMENT:;' +
    '7IFCELEMENTCOMPONENTTYPE:IFCELEMENTTYPE:;' +
    '1IFCELEMENTQUANTITY:IFCPROPERTYSETDEFINITION:MethodOfMeasurement,Quantities;' +
    '6IFCELEMENTQUANTITY:IFCQUANTITYSET:MethodOfMeasurement,Quantities;' +
    '7IFCELEMENTTYPE:IFCTYPEPRODUCT:ElementType;7IFCELLIPSE:IFCCONIC:SemiAxis1,SemiAxis2;' +
    '7IFCELLIPSEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:SemiAxis1,SemiAxis2;' +
    '7IFCENERGYCONVERSIONDEVICE:IFCDISTRIBUTIONFLOWELEMENT:;' +
    '7IFCENERGYCONVERSIONDEVICETYPE:IFCDISTRIBUTIONFLOWELEMENTTYPE:;' +
    '1IFCENERGYPROPERTIES:IFCPROPERTYSETDEFINITION:EnergySequence,UserDefinedEnergySequence;' +
    '6IFCENGINE:IFCENERGYCONVERSIONDEVICE:PredefinedType;' +
    '6IFCENGINETYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;' +
    '1IFCENVIRONMENTALIMPACTVALUE:IFCAPPLIEDVALUE:ImpactType,Category,UserDefinedCategory;' +
    '1IFCEQUIPMENTELEMENT:IFCELEMENT:;1IFCEQUIPMENTSTANDARD:IFCCONTROL:;' +
    '6IFCEVAPORATIVECOOLER:IFCENERGYCONVERSIONDEVICE:PredefinedType;' +
    '7IFCEVAPORATIVECOOLERTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;' +
    '6IFCEVAPORATOR:IFCENERGYCONVERSIONDEVICE:PredefinedType;' +
    '7IFCEVAPORATORTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;' +
    '6IFCEVENT:IFCPROCESS:PredefinedType,EventTriggerType,UserDefinedEventTriggerType,EventOccurenceTime;' +
    '6IFCEVENTTIME:IFCSCHEDULINGTIME:ActualDate,EarlyDate,LateDate,ScheduleDate;' +
    '6IFCEVENTTYPE:IFCTYPEPROCESS:PredefinedType,EventTriggerType,UserDefinedEventTriggerType;' +
    '1IFCEXTENDEDMATERIALPROPERTIES:IFCMATERIALPROPERTIES:ExtendedProperties,Description,Name;' +
    '6IFCEXTENDEDPROPERTIES:IFCPROPERTYABSTRACTION:Name,Description,Properties;6IFCEXTERNALINFORMATION::;' +
    '7IFCEXTERNALLYDEFINEDHATCHSTYLE:IFCEXTERNALREFERENCE:;' +
    '7IFCEXTERNALLYDEFINEDSURFACESTYLE:IFCEXTERNALREFERENCE:;' +
    '1IFCEXTERNALLYDEFINEDSYMBOL:IFCEXTERNALREFERENCE:;' +
    '7IFCEXTERNALLYDEFINEDTEXTFONT:IFCEXTERNALREFERENCE:;' +
    '6IFCEXTERNALREFERENCE::Location,Identification,Name;' +
    '1IFCEXTERNALREFERENCE::Location,ItemReference,Name;' +
    '6IFCEXTERNALREFERENCERELATIONSHIP:IFCRESOURCELEVELRELATIONSHIP:RelatingReference,RelatedResourceObjects;' +
    '6IFCEXTERNALSPATIALELEMENT:IFCEXTERNALSPATIALSTRUCTUREELEMENT:PredefinedType;' +
    '6IFCEXTERNALSPATIALSTRUCTUREELEMENT:IFCSPATIALELEMENT:;' +
    '7IFCEXTRUDEDAREASOLID:IFCSWEPTAREASOLID:ExtrudedDirection,Depth;' +
    '6IFCEXTRUDEDAREASOLIDTAPERED:IFCEXTRUDEDAREASOLID:EndSweptArea;' +
    '7IFCFACE:IFCTOPOLOGICALREPRESENTATIONITEM:Bounds;' +
    '7IFCFACEBASEDSURFACEMODEL:IFCGEOMETRICREPRESENTATIONITEM:FbsmFaces;' +
    '7IFCFACEBOUND:IFCTOPOLOGICALREPRESENTATIONITEM:Bound,Orientation;7IFCFACEOUTERBOUND:IFCFACEBOUND:;' +
    '7IFCFACESURFACE:IFCFACE:FaceSurface,SameSense;7IFCFACETEDBREP:IFCMANIFOLDSOLIDBREP:;' +
    '6IFCFACETEDBREPWITHVOIDS:IFCFACETEDBREP:Voids;1IFCFACETEDBREPWITHVOIDS:IFCMANIFOLDSOLIDBREP:Voids;' +
    '4IFCFACILITY:IFCSPATIALSTRUCTUREELEMENT:;4IFCFACILITYPART:IFCSPATIALSTRUCTUREELEMENT:UsageType;' +
    '4IFCFACILITYPARTCOMMON:IFCFACILITYPART:PredefinedType;' +
    '7IFCFAILURECONNECTIONCONDITION:IFCSTRUCTURALCONNECTIONCONDITION:TensionFailureX,TensionFailureY,TensionFailureZ,CompressionFailureX,CompressionFailureY,CompressionFailureZ;' +
    '6IFCFAN:IFCFLOWMOVINGDEVICE:PredefinedType;7IFCFANTYPE:IFCFLOWMOVINGDEVICETYPE:PredefinedType;' +
    '1IFCFASTENER:IFCELEMENTCOMPONENT:;6IFCFASTENER:IFCELEMENTCOMPONENT:PredefinedType;' +
    '1IFCFASTENERTYPE:IFCELEMENTCOMPONENTTYPE:;6IFCFASTENERTYPE:IFCELEMENTCOMPONENTTYPE:PredefinedType;' +
    '7IFCFEATUREELEMENT:IFCELEMENT:;7IFCFEATUREELEMENTADDITION:IFCFEATUREELEMENT:;' +
    '7IFCFEATUREELEMENTSUBTRACTION:IFCFEATUREELEMENT:;1IFCFILLAREASTYLE:IFCPRESENTATIONSTYLE:FillStyles;' +
    '4IFCFILLAREASTYLE:IFCPRESENTATIONSTYLE:FillStyles,ModelOrDraughting;' +
    '2IFCFILLAREASTYLE:IFCPRESENTATIONSTYLE:FillStyles,ModelorDraughting;' +
    '7IFCFILLAREASTYLEHATCHING:IFCGEOMETRICREPRESENTATIONITEM:HatchLineAppearance,StartOfNextHatchLine,PointOfReferenceHatchLine,PatternStart,HatchLineAngle;' +
    '7IFCFILLAREASTYLETILES:IFCGEOMETRICREPRESENTATIONITEM:TilingPattern,Tiles,TilingScale;' +
    '1IFCFILLAREASTYLETILESYMBOLWITHSTYLE:IFCGEOMETRICREPRESENTATIONITEM:Symbol;' +
    '6IFCFILTER:IFCFLOWTREATMENTDEVICE:PredefinedType;' +
    '7IFCFILTERTYPE:IFCFLOWTREATMENTDEVICETYPE:PredefinedType;' +
    '6IFCFIRESUPPRESSIONTERMINAL:IFCFLOWTERMINAL:PredefinedType;' +
    '7IFCFIRESUPPRESSIONTERMINALTYPE:IFCFLOWTERMINALTYPE:PredefinedType;' +
    '4IFCFIXEDREFERENCESWEPTAREASOLID:IFCDIRECTRIXCURVESWEPTAREASOLID:FixedReference;' +
    '2IFCFIXEDREFERENCESWEPTAREASOLID:IFCSWEPTAREASOLID:Directrix,StartParam,EndParam,FixedReference;' +
    '7IFCFLOWCONTROLLER:IFCDISTRIBUTIONFLOWELEMENT:;' +
    '7IFCFLOWCONTROLLERTYPE:IFCDISTRIBUTIONFLOWELEMENTTYPE:;7IFCFLOWFITTING:IFCDISTRIBUTIONFLOWELEMENT:;' +
    '7IFCFLOWFITTINGTYPE:IFCDISTRIBUTIONFLOWELEMENTTYPE:;' +
    '6IFCFLOWINSTRUMENT:IFCDISTRIBUTIONCONTROLELEMENT:PredefinedType;' +
    '7IFCFLOWINSTRUMENTTYPE:IFCDISTRIBUTIONCONTROLELEMENTTYPE:PredefinedType;' +
    '6IFCFLOWMETER:IFCFLOWCONTROLLER:PredefinedType;' +
    '7IFCFLOWMETERTYPE:IFCFLOWCONTROLLERTYPE:PredefinedType;' +
    '7IFCFLOWMOVINGDEVICE:IFCDISTRIBUTIONFLOWELEMENT:;' +
    '7IFCFLOWMOVINGDEVICETYPE:IFCDISTRIBUTIONFLOWELEMENTTYPE:;' +
    '7IFCFLOWSEGMENT:IFCDISTRIBUTIONFLOWELEMENT:;7IFCFLOWSEGMENTTYPE:IFCDISTRIBUTIONFLOWELEMENTTYPE:;' +
    '7IFCFLOWSTORAGEDEVICE:IFCDISTRIBUTIONFLOWELEMENT:;' +
    '7IFCFLOWSTORAGEDEVICETYPE:IFCDISTRIBUTIONFLOWELEMENTTYPE:;' +
    '7IFCFLOWTERMINAL:IFCDISTRIBUTIONFLOWELEMENT:;7IFCFLOWTERMINALTYPE:IFCDISTRIBUTIONFLOWELEMENTTYPE:;' +
    '7IFCFLOWTREATMENTDEVICE:IFCDISTRIBUTIONFLOWELEMENT:;' +
    '7IFCFLOWTREATMENTDEVICETYPE:IFCDISTRIBUTIONFLOWELEMENTTYPE:;' +
    '1IFCFLUIDFLOWPROPERTIES:IFCPROPERTYSETDEFINITION:PropertySource,FlowConditionTimeSeries,VelocityTimeSeries,FlowrateTimeSeries,Fluid,PressureTimeSeries,UserDefinedPropertySource,TemperatureSingleValue,WetBulbTemperatureSingleValue,WetBulbTemperatureTimeSeries,TemperatureTimeSeries,FlowrateSingleValue,FlowConditionSingleValue,VelocitySingleValue,PressureSingleValue;' +
    '3IFCFOOTING:IFCBUILDINGELEMENT:PredefinedType;4IFCFOOTING:IFCBUILTELEMENT:PredefinedType;' +
    '2IFCFOOTINGTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;' +
    '4IFCFOOTINGTYPE:IFCBUILTELEMENTTYPE:PredefinedType;' +
    '1IFCFUELPROPERTIES:IFCMATERIALPROPERTIES:CombustionTemperature,CarbonContent,LowerHeatingValue,HigherHeatingValue;' +
    '7IFCFURNISHINGELEMENT:IFCELEMENT:;7IFCFURNISHINGELEMENTTYPE:IFCELEMENTTYPE:;' +
    '6IFCFURNITURE:IFCFURNISHINGELEMENT:PredefinedType;1IFCFURNITURESTANDARD:IFCCONTROL:;' +
    '1IFCFURNITURETYPE:IFCFURNISHINGELEMENTTYPE:AssemblyPlace;' +
    '6IFCFURNITURETYPE:IFCFURNISHINGELEMENTTYPE:AssemblyPlace,PredefinedType;' +
    '1IFCGASTERMINALTYPE:IFCFLOWTERMINALTYPE:PredefinedType;' +
    '1IFCGENERALMATERIALPROPERTIES:IFCMATERIALPROPERTIES:MolecularWeight,Porosity,MassDensity;' +
    '1IFCGENERALPROFILEPROPERTIES:IFCPROFILEPROPERTIES:PhysicalWeight,Perimeter,MinimumPlateThickness,MaximumPlateThickness,CrossSectionArea;' +
    '4IFCGEOGRAPHICCRS:IFCCOORDINATEREFERENCESYSTEM:PrimeMeridian,AngleUnit,HeightUnit;' +
    '6IFCGEOGRAPHICELEMENT:IFCELEMENT:PredefinedType;' +
    '6IFCGEOGRAPHICELEMENTTYPE:IFCELEMENTTYPE:PredefinedType;7IFCGEOMETRICCURVESET:IFCGEOMETRICSET:;' +
    '7IFCGEOMETRICREPRESENTATIONCONTEXT:IFCREPRESENTATIONCONTEXT:CoordinateSpaceDimension,Precision,WorldCoordinateSystem,TrueNorth;' +
    '7IFCGEOMETRICREPRESENTATIONITEM:IFCREPRESENTATIONITEM:;' +
    '7IFCGEOMETRICREPRESENTATIONSUBCONTEXT:IFCGEOMETRICREPRESENTATIONCONTEXT:ParentContext,TargetScale,TargetView,UserDefinedTargetView;' +
    '7IFCGEOMETRICSET:IFCGEOMETRICREPRESENTATIONITEM:Elements;4IFCGEOMODEL:IFCGEOTECHNICALASSEMBLY:;' +
    '4IFCGEOSLICE:IFCGEOTECHNICALASSEMBLY:;4IFCGEOTECHNICALASSEMBLY:IFCGEOTECHNICALELEMENT:;' +
    '4IFCGEOTECHNICALELEMENT:IFCELEMENT:;4IFCGEOTECHNICALSTRATUM:IFCGEOTECHNICALELEMENT:PredefinedType;' +
    '4IFCGRADIENTCURVE:IFCCOMPOSITECURVE:BaseCurve,EndPoint;' +
    '4IFCGRID:IFCPOSITIONINGELEMENT:UAxes,VAxes,WAxes,PredefinedType;' +
    '1IFCGRID:IFCPRODUCT:UAxes,VAxes,WAxes;2IFCGRID:IFCPRODUCT:UAxes,VAxes,WAxes,PredefinedType;' +
    '7IFCGRIDAXIS::AxisTag,AxisCurve,SameSense;' +
    '7IFCGRIDPLACEMENT:IFCOBJECTPLACEMENT:PlacementLocation,PlacementRefDirection;7IFCGROUP:IFCOBJECT:;' +
    '7IFCHALFSPACESOLID:IFCGEOMETRICREPRESENTATIONITEM:BaseSurface,AgreementFlag;' +
    '6IFCHEATEXCHANGER:IFCENERGYCONVERSIONDEVICE:PredefinedType;' +
    '7IFCHEATEXCHANGERTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;' +
    '6IFCHUMIDIFIER:IFCENERGYCONVERSIONDEVICE:PredefinedType;' +
    '7IFCHUMIDIFIERTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;' +
    '1IFCHYGROSCOPICMATERIALPROPERTIES:IFCMATERIALPROPERTIES:UpperVaporResistanceFactor,LowerVaporResistanceFactor,IsothermalMoistureCapacity,VaporPermeability,MoistureDiffusivity;' +
    '6IFCIMAGETEXTURE:IFCSURFACETEXTURE:URLReference;1IFCIMAGETEXTURE:IFCSURFACETEXTURE:UrlReference;' +
    '4IFCIMPACTPROTECTIONDEVICE:IFCELEMENTCOMPONENT:PredefinedType;' +
    '4IFCIMPACTPROTECTIONDEVICETYPE:IFCELEMENTCOMPONENTTYPE:PredefinedType;' +
    '6IFCINDEXEDCOLOURMAP:IFCPRESENTATIONITEM:MappedTo,Opacity,Colours,ColourIndex;' +
    '6IFCINDEXEDPOLYCURVE:IFCBOUNDEDCURVE:Points,Segments,SelfIntersect;' +
    '6IFCINDEXEDPOLYGONALFACE:IFCTESSELLATEDITEM:CoordIndex;' +
    '6IFCINDEXEDPOLYGONALFACEWITHVOIDS:IFCINDEXEDPOLYGONALFACE:InnerCoordIndices;' +
    '4IFCINDEXEDPOLYGONALTEXTUREMAP:IFCINDEXEDTEXTUREMAP:TexCoordIndices;' +
    '6IFCINDEXEDTEXTUREMAP:IFCTEXTURECOORDINATE:MappedTo,TexCoords;' +
    '6IFCINDEXEDTRIANGLETEXTUREMAP:IFCINDEXEDTEXTUREMAP:TexCoordIndex;' +
    '6IFCINTERCEPTOR:IFCFLOWTREATMENTDEVICE:PredefinedType;' +
    '6IFCINTERCEPTORTYPE:IFCFLOWTREATMENTDEVICETYPE:PredefinedType;' +
    '6IFCINTERSECTIONCURVE:IFCSURFACECURVE:;' +
    '1IFCINVENTORY:IFCGROUP:InventoryType,Jurisdiction,ResponsiblePersons,LastUpdateDate,CurrentValue,OriginalValue;' +
    '6IFCINVENTORY:IFCGROUP:PredefinedType,Jurisdiction,ResponsiblePersons,LastUpdateDate,CurrentValue,OriginalValue;' +
    '7IFCIRREGULARTIMESERIES:IFCTIMESERIES:Values;7IFCIRREGULARTIMESERIESVALUE::TimeStamp,ListValues;' +
    '1IFCISHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:OverallWidth,OverallDepth,WebThickness,FlangeThickness,FilletRadius;' +
    '6IFCISHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:OverallWidth,OverallDepth,WebThickness,FlangeThickness,FilletRadius,FlangeEdgeRadius,FlangeSlope;' +
    '6IFCJUNCTIONBOX:IFCFLOWFITTING:PredefinedType;7IFCJUNCTIONBOXTYPE:IFCFLOWFITTINGTYPE:PredefinedType;' +
    '4IFCKERB:IFCBUILTELEMENT:PredefinedType;4IFCKERBTYPE:IFCBUILTELEMENTTYPE:PredefinedType;' +
    '6IFCLABORRESOURCE:IFCCONSTRUCTIONRESOURCE:PredefinedType;' +
    '1IFCLABORRESOURCE:IFCCONSTRUCTIONRESOURCE:SkillSet;' +
    '6IFCLABORRESOURCETYPE:IFCCONSTRUCTIONRESOURCETYPE:PredefinedType;' +
    '6IFCLAGTIME:IFCSCHEDULINGTIME:LagValue,DurationType;6IFCLAMP:IFCFLOWTERMINAL:PredefinedType;' +
    '7IFCLAMPTYPE:IFCFLOWTERMINALTYPE:PredefinedType;' +
    '1IFCLIBRARYINFORMATION::Name,Version,Publisher,VersionDate,LibraryReference;' +
    '6IFCLIBRARYINFORMATION:IFCEXTERNALINFORMATION:Name,Version,Publisher,VersionDate,Location,Description;' +
    '1IFCLIBRARYREFERENCE:IFCEXTERNALREFERENCE:;' +
    '6IFCLIBRARYREFERENCE:IFCEXTERNALREFERENCE:Description,Language,ReferencedLibrary;' +
    '7IFCLIGHTDISTRIBUTIONDATA::MainPlaneAngle,SecondaryPlaneAngle,LuminousIntensity;' +
    '6IFCLIGHTFIXTURE:IFCFLOWTERMINAL:PredefinedType;' +
    '7IFCLIGHTFIXTURETYPE:IFCFLOWTERMINALTYPE:PredefinedType;' +
    '7IFCLIGHTINTENSITYDISTRIBUTION::LightDistributionCurve,DistributionData;' +
    '7IFCLIGHTSOURCE:IFCGEOMETRICREPRESENTATIONITEM:Name,LightColour,AmbientIntensity,Intensity;' +
    '7IFCLIGHTSOURCEAMBIENT:IFCLIGHTSOURCE:;7IFCLIGHTSOURCEDIRECTIONAL:IFCLIGHTSOURCE:Orientation;' +
    '7IFCLIGHTSOURCEGONIOMETRIC:IFCLIGHTSOURCE:Position,ColourAppearance,ColourTemperature,LuminousFlux,LightEmissionSource,LightDistributionDataSource;' +
    '7IFCLIGHTSOURCEPOSITIONAL:IFCLIGHTSOURCE:Position,Radius,ConstantAttenuation,DistanceAttenuation,QuadricAttenuation;' +
    '7IFCLIGHTSOURCESPOT:IFCLIGHTSOURCEPOSITIONAL:Orientation,ConcentrationExponent,SpreadAngle,BeamWidthAngle;' +
    '7IFCLINE:IFCCURVE:Pnt,Dir;1IFCLINEARDIMENSION:IFCDIMENSIONCURVEDIRECTEDCALLOUT:;' +
    '4IFCLINEARELEMENT:IFCPRODUCT:;' +
    '4IFCLINEARPLACEMENT:IFCOBJECTPLACEMENT:RelativePlacement,CartesianPosition;' +
    '4IFCLINEARPOSITIONINGELEMENT:IFCPOSITIONINGELEMENT:;' +
    '4IFCLIQUIDTERMINAL:IFCFLOWTERMINAL:PredefinedType;' +
    '4IFCLIQUIDTERMINALTYPE:IFCFLOWTERMINALTYPE:PredefinedType;' +
    '3IFCLOCALPLACEMENT:IFCOBJECTPLACEMENT:PlacementRelTo,RelativePlacement;' +
    '4IFCLOCALPLACEMENT:IFCOBJECTPLACEMENT:RelativePlacement;' +
    '1IFCLOCALTIME::HourComponent,MinuteComponent,SecondComponent,Zone,DaylightSavingOffset;' +
    '7IFCLOOP:IFCTOPOLOGICALREPRESENTATIONITEM:;' +
    '6IFCLSHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:Depth,Width,Thickness,FilletRadius,EdgeRadius,LegSlope;' +
    '1IFCLSHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:Depth,Width,Thickness,FilletRadius,EdgeRadius,LegSlope,CentreOfGravityInX,CentreOfGravityInY;' +
    '7IFCMANIFOLDSOLIDBREP:IFCSOLIDMODEL:Outer;' +
    '6IFCMAPCONVERSION:IFCCOORDINATEOPERATION:Eastings,Northings,OrthogonalHeight,XAxisAbscissa,XAxisOrdinate,Scale;' +
    '4IFCMAPCONVERSIONSCALED:IFCMAPCONVERSION:FactorX,FactorY,FactorZ;' +
    '7IFCMAPPEDITEM:IFCREPRESENTATIONITEM:MappingSource,MappingTarget;' +
    '4IFCMARINEFACILITY:IFCFACILITY:PredefinedType;4IFCMARINEPART:IFCFACILITYPART:PredefinedType;' +
    '1IFCMATERIAL::Name;6IFCMATERIAL:IFCMATERIALDEFINITION:Name,Description,Category;' +
    '7IFCMATERIALCLASSIFICATIONRELATIONSHIP::MaterialClassifications,ClassifiedMaterial;' +
    '6IFCMATERIALCONSTITUENT:IFCMATERIALDEFINITION:Name,Description,Material,Fraction,Category;' +
    '6IFCMATERIALCONSTITUENTSET:IFCMATERIALDEFINITION:Name,Description,MaterialConstituents;' +
    '6IFCMATERIALDEFINITION::;' +
    '7IFCMATERIALDEFINITIONREPRESENTATION:IFCPRODUCTREPRESENTATION:RepresentedMaterial;' +
    '1IFCMATERIALLAYER::Material,LayerThickness,IsVentilated;' +
    '6IFCMATERIALLAYER:IFCMATERIALDEFINITION:Material,LayerThickness,IsVentilated,Name,Description,Category,Priority;' +
    '1IFCMATERIALLAYERSET::MaterialLayers,LayerSetName;' +
    '6IFCMATERIALLAYERSET:IFCMATERIALDEFINITION:MaterialLayers,LayerSetName,Description;' +
    '1IFCMATERIALLAYERSETUSAGE::ForLayerSet,LayerSetDirection,DirectionSense,OffsetFromReferenceLine;' +
    '6IFCMATERIALLAYERSETUSAGE:IFCMATERIALUSAGEDEFINITION:ForLayerSet,LayerSetDirection,DirectionSense,OffsetFromReferenceLine,ReferenceExtent;' +
    '6IFCMATERIALLAYERWITHOFFSETS:IFCMATERIALLAYER:OffsetDirection,OffsetValues;' +
    '7IFCMATERIALLIST::Materials;' +
    '6IFCMATERIALPROFILE:IFCMATERIALDEFINITION:Name,Description,Material,Profile,Priority,Category;' +
    '6IFCMATERIALPROFILESET:IFCMATERIALDEFINITION:Name,Description,MaterialProfiles,CompositeProfile;' +
    '6IFCMATERIALPROFILESETUSAGE:IFCMATERIALUSAGEDEFINITION:ForProfileSet,CardinalPoint,ReferenceExtent;' +
    '6IFCMATERIALPROFILESETUSAGETAPERING:IFCMATERIALPROFILESETUSAGE:ForProfileEndSet,CardinalEndPoint;' +
    '6IFCMATERIALPROFILEWITHOFFSETS:IFCMATERIALPROFILE:OffsetValues;1IFCMATERIALPROPERTIES::Material;' +
    '6IFCMATERIALPROPERTIES:IFCEXTENDEDPROPERTIES:Material;' +
    '2IFCMATERIALRELATIONSHIP:IFCRESOURCELEVELRELATIONSHIP:RelatingMaterial,RelatedMaterials,Expression;' +
    '4IFCMATERIALRELATIONSHIP:IFCRESOURCELEVELRELATIONSHIP:RelatingMaterial,RelatedMaterials,MaterialExpression;' +
    '6IFCMATERIALUSAGEDEFINITION::;7IFCMEASUREWITHUNIT::ValueComponent,UnitComponent;' +
    '1IFCMECHANICALCONCRETEMATERIALPROPERTIES:IFCMECHANICALMATERIALPROPERTIES:CompressiveStrength,MaxAggregateSize,AdmixturesDescription,Workability,ProtectivePoreRatio,WaterImpermeability;' +
    '6IFCMECHANICALFASTENER:IFCELEMENTCOMPONENT:NominalDiameter,NominalLength,PredefinedType;' +
    '1IFCMECHANICALFASTENER:IFCFASTENER:NominalDiameter,NominalLength;' +
    '6IFCMECHANICALFASTENERTYPE:IFCELEMENTCOMPONENTTYPE:PredefinedType,NominalDiameter,NominalLength;' +
    '1IFCMECHANICALFASTENERTYPE:IFCFASTENERTYPE:;' +
    '1IFCMECHANICALMATERIALPROPERTIES:IFCMATERIALPROPERTIES:DynamicViscosity,YoungModulus,ShearModulus,PoissonRatio,ThermalExpansionCoefficient;' +
    '1IFCMECHANICALSTEELMATERIALPROPERTIES:IFCMECHANICALMATERIALPROPERTIES:YieldStress,UltimateStress,UltimateStrain,HardeningModule,ProportionalStress,PlasticStrain,Relaxations;' +
    '6IFCMEDICALDEVICE:IFCFLOWTERMINAL:PredefinedType;' +
    '6IFCMEDICALDEVICETYPE:IFCFLOWTERMINALTYPE:PredefinedType;1IFCMEMBER:IFCBUILDINGELEMENT:;' +
    '2IFCMEMBER:IFCBUILDINGELEMENT:PredefinedType;4IFCMEMBER:IFCBUILTELEMENT:PredefinedType;' +
    '2IFCMEMBERSTANDARDCASE:IFCMEMBER:;3IFCMEMBERTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;' +
    '4IFCMEMBERTYPE:IFCBUILTELEMENTTYPE:PredefinedType;' +
    '1IFCMETRIC:IFCCONSTRAINT:Benchmark,ValueSource,DataValue;' +
    '6IFCMETRIC:IFCCONSTRAINT:Benchmark,ValueSource,DataValue,ReferencePath;' +
    '6IFCMIRROREDPROFILEDEF:IFCDERIVEDPROFILEDEF:;' +
    '4IFCMOBILETELECOMMUNICATIONSAPPLIANCE:IFCFLOWTERMINAL:PredefinedType;' +
    '4IFCMOBILETELECOMMUNICATIONSAPPLIANCETYPE:IFCFLOWTERMINALTYPE:PredefinedType;' +
    '7IFCMONETARYUNIT::Currency;4IFCMOORINGDEVICE:IFCBUILTELEMENT:PredefinedType;' +
    '4IFCMOORINGDEVICETYPE:IFCBUILTELEMENTTYPE:PredefinedType;' +
    '6IFCMOTORCONNECTION:IFCENERGYCONVERSIONDEVICE:PredefinedType;' +
    '7IFCMOTORCONNECTIONTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;' +
    '1IFCMOVE:IFCTASK:MoveFrom,MoveTo,PunchList;7IFCNAMEDUNIT::Dimensions,UnitType;' +
    '4IFCNAVIGATIONELEMENT:IFCBUILTELEMENT:PredefinedType;' +
    '4IFCNAVIGATIONELEMENTTYPE:IFCBUILTELEMENTTYPE:PredefinedType;' +
    '7IFCOBJECT:IFCOBJECTDEFINITION:ObjectType;7IFCOBJECTDEFINITION:IFCROOT:;' +
    '6IFCOBJECTIVE:IFCCONSTRAINT:BenchmarkValues,LogicalAggregator,ObjectiveQualifier,UserDefinedQualifier;' +
    '1IFCOBJECTIVE:IFCCONSTRAINT:BenchmarkValues,ResultValues,ObjectiveQualifier,UserDefinedQualifier;' +
    '3IFCOBJECTPLACEMENT::;4IFCOBJECTPLACEMENT::PlacementRelTo;7IFCOCCUPANT:IFCACTOR:PredefinedType;' +
    '3IFCOFFSETCURVE2D:IFCCURVE:BasisCurve,Distance,SelfIntersect;' +
    '4IFCOFFSETCURVE2D:IFCOFFSETCURVE:Distance,SelfIntersect;' +
    '3IFCOFFSETCURVE3D:IFCCURVE:BasisCurve,Distance,SelfIntersect,RefDirection;' +
    '4IFCOFFSETCURVE3D:IFCOFFSETCURVE:Distance,SelfIntersect,RefDirection;' +
    '4IFCOFFSETCURVE:IFCCURVE:BasisCurve;4IFCOFFSETCURVEBYDISTANCES:IFCOFFSETCURVE:OffsetValues,Tag;' +
    '1IFCONEDIRECTIONREPEATFACTOR:IFCGEOMETRICREPRESENTATIONITEM:RepeatFactor;' +
    '4IFCOPENCROSSPROFILEDEF:IFCPROFILEDEF:HorizontalWidths,Widths,Slopes,Tags,OffsetPoint;' +
    '1IFCOPENINGELEMENT:IFCFEATUREELEMENTSUBTRACTION:;' +
    '6IFCOPENINGELEMENT:IFCFEATUREELEMENTSUBTRACTION:PredefinedType;' +
    '2IFCOPENINGSTANDARDCASE:IFCOPENINGELEMENT:;7IFCOPENSHELL:IFCCONNECTEDFACESET:;' +
    '1IFCOPTICALMATERIALPROPERTIES:IFCMATERIALPROPERTIES:VisibleTransmittance,SolarTransmittance,ThermalIrTransmittance,ThermalIrEmissivityBack,ThermalIrEmissivityFront,VisibleReflectanceBack,VisibleReflectanceFront,SolarReflectanceFront,SolarReflectanceBack;' +
    '1IFCORDERACTION:IFCTASK:ActionID;1IFCORGANIZATION::Id,Name,Description,Roles,Addresses;' +
    '6IFCORGANIZATION::Identification,Name,Description,Roles,Addresses;' +
    '1IFCORGANIZATIONRELATIONSHIP::Name,Description,RelatingOrganization,RelatedOrganizations;' +
    '6IFCORGANIZATIONRELATIONSHIP:IFCRESOURCELEVELRELATIONSHIP:RelatingOrganization,RelatedOrganizations;' +
    '7IFCORIENTEDEDGE:IFCEDGE:EdgeElement,Orientation;6IFCOUTERBOUNDARYCURVE:IFCBOUNDARYCURVE:;' +
    '6IFCOUTLET:IFCFLOWTERMINAL:PredefinedType;7IFCOUTLETTYPE:IFCFLOWTERMINALTYPE:PredefinedType;' +
    '7IFCOWNERHISTORY::OwningUser,OwningApplication,State,ChangeAction,LastModifiedDate,LastModifyingUser,LastModifyingApplication,CreationDate;' +
    '7IFCPARAMETERIZEDPROFILEDEF:IFCPROFILEDEF:Position;' +
    '7IFCPATH:IFCTOPOLOGICALREPRESENTATIONITEM:EdgeList;4IFCPAVEMENT:IFCBUILTELEMENT:PredefinedType;' +
    '4IFCPAVEMENTTYPE:IFCBUILTELEMENTTYPE:PredefinedType;6IFCPCURVE:IFCCURVE:BasisSurface,ReferenceCurve;' +
    '1IFCPERFORMANCEHISTORY:IFCCONTROL:LifeCyclePhase;' +
    '6IFCPERFORMANCEHISTORY:IFCCONTROL:LifeCyclePhase,PredefinedType;' +
    '6IFCPERMEABLECOVERINGPROPERTIES:IFCPREDEFINEDPROPERTYSET:OperationType,PanelPosition,FrameDepth,FrameThickness,ShapeAspectStyle;' +
    '1IFCPERMEABLECOVERINGPROPERTIES:IFCPROPERTYSETDEFINITION:OperationType,PanelPosition,FrameDepth,FrameThickness,ShapeAspectStyle;' +
    '1IFCPERMIT:IFCCONTROL:PermitID;6IFCPERMIT:IFCCONTROL:PredefinedType,Status,LongDescription;' +
    '1IFCPERSON::Id,FamilyName,GivenName,MiddleNames,PrefixTitles,SuffixTitles,Roles,Addresses;' +
    '6IFCPERSON::Identification,FamilyName,GivenName,MiddleNames,PrefixTitles,SuffixTitles,Roles,Addresses;' +
    '7IFCPERSONANDORGANIZATION::ThePerson,TheOrganization,Roles;' +
    '7IFCPHYSICALCOMPLEXQUANTITY:IFCPHYSICALQUANTITY:HasQuantities,Discrimination,Quality,Usage;' +
    '7IFCPHYSICALQUANTITY::Name,Description;7IFCPHYSICALSIMPLEQUANTITY:IFCPHYSICALQUANTITY:Unit;' +
    '3IFCPILE:IFCBUILDINGELEMENT:PredefinedType,ConstructionType;' +
    '4IFCPILE:IFCDEEPFOUNDATION:PredefinedType,ConstructionType;' +
    '2IFCPILETYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;' +
    '4IFCPILETYPE:IFCDEEPFOUNDATIONTYPE:PredefinedType;6IFCPIPEFITTING:IFCFLOWFITTING:PredefinedType;' +
    '7IFCPIPEFITTINGTYPE:IFCFLOWFITTINGTYPE:PredefinedType;6IFCPIPESEGMENT:IFCFLOWSEGMENT:PredefinedType;' +
    '7IFCPIPESEGMENTTYPE:IFCFLOWSEGMENTTYPE:PredefinedType;' +
    '7IFCPIXELTEXTURE:IFCSURFACETEXTURE:Width,Height,ColourComponents,Pixel;' +
    '7IFCPLACEMENT:IFCGEOMETRICREPRESENTATIONITEM:Location;7IFCPLANARBOX:IFCPLANAREXTENT:Placement;' +
    '7IFCPLANAREXTENT:IFCGEOMETRICREPRESENTATIONITEM:SizeInX,SizeInY;7IFCPLANE:IFCELEMENTARYSURFACE:;' +
    '1IFCPLATE:IFCBUILDINGELEMENT:;2IFCPLATE:IFCBUILDINGELEMENT:PredefinedType;' +
    '4IFCPLATE:IFCBUILTELEMENT:PredefinedType;2IFCPLATESTANDARDCASE:IFCPLATE:;' +
    '3IFCPLATETYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;' +
    '4IFCPLATETYPE:IFCBUILTELEMENTTYPE:PredefinedType;7IFCPOINT:IFCGEOMETRICREPRESENTATIONITEM:;' +
    '4IFCPOINTBYDISTANCEEXPRESSION:IFCPOINT:DistanceAlong,OffsetLateral,OffsetVertical,OffsetLongitudinal,BasisCurve;' +
    '7IFCPOINTONCURVE:IFCPOINT:BasisCurve,PointParameter;' +
    '7IFCPOINTONSURFACE:IFCPOINT:BasisSurface,PointParameterU,PointParameterV;' +
    '7IFCPOLYGONALBOUNDEDHALFSPACE:IFCHALFSPACESOLID:Position,PolygonalBoundary;' +
    '6IFCPOLYGONALFACESET:IFCTESSELLATEDFACESET:Closed,Faces,PnIndex;7IFCPOLYLINE:IFCBOUNDEDCURVE:Points;' +
    '7IFCPOLYLOOP:IFCLOOP:Polygon;' +
    '4IFCPOLYNOMIALCURVE:IFCCURVE:Position,CoefficientsX,CoefficientsY,CoefficientsZ;' +
    '7IFCPORT:IFCPRODUCT:;4IFCPOSITIONINGELEMENT:IFCPRODUCT:;' +
    '7IFCPOSTALADDRESS:IFCADDRESS:InternalLocation,AddressLines,PostalBox,Town,Region,PostalCode,Country;' +
    '7IFCPREDEFINEDCOLOUR:IFCPREDEFINEDITEM:;7IFCPREDEFINEDCURVEFONT:IFCPREDEFINEDITEM:;' +
    '1IFCPREDEFINEDDIMENSIONSYMBOL:IFCPREDEFINEDSYMBOL:;1IFCPREDEFINEDITEM::Name;' +
    '6IFCPREDEFINEDITEM:IFCPRESENTATIONITEM:Name;1IFCPREDEFINEDPOINTMARKERSYMBOL:IFCPREDEFINEDSYMBOL:;' +
    '6IFCPREDEFINEDPROPERTIES:IFCPROPERTYABSTRACTION:;' +
    '6IFCPREDEFINEDPROPERTYSET:IFCPROPERTYSETDEFINITION:;1IFCPREDEFINEDSYMBOL:IFCPREDEFINEDITEM:;' +
    '1IFCPREDEFINEDTERMINATORSYMBOL:IFCPREDEFINEDSYMBOL:;7IFCPREDEFINEDTEXTFONT:IFCPREDEFINEDITEM:;' +
    '6IFCPRESENTATIONITEM::;7IFCPRESENTATIONLAYERASSIGNMENT::Name,Description,AssignedItems,Identifier;' +
    '7IFCPRESENTATIONLAYERWITHSTYLE:IFCPRESENTATIONLAYERASSIGNMENT:LayerOn,LayerFrozen,LayerBlocked,LayerStyles;' +
    '7IFCPRESENTATIONSTYLE::Name;3IFCPRESENTATIONSTYLEASSIGNMENT::Styles;' +
    '6IFCPROCEDURE:IFCPROCESS:PredefinedType;' +
    '1IFCPROCEDURE:IFCPROCESS:ProcedureID,ProcedureType,UserDefinedProcedureType;' +
    '6IFCPROCEDURETYPE:IFCTYPEPROCESS:PredefinedType;1IFCPROCESS:IFCOBJECT:;' +
    '6IFCPROCESS:IFCOBJECT:Identification,LongDescription;' +
    '7IFCPRODUCT:IFCOBJECT:ObjectPlacement,Representation;' +
    '7IFCPRODUCTDEFINITIONSHAPE:IFCPRODUCTREPRESENTATION:;' +
    '7IFCPRODUCTREPRESENTATION::Name,Description,Representations;' +
    '1IFCPRODUCTSOFCOMBUSTIONPROPERTIES:IFCMATERIALPROPERTIES:SpecificHeatCapacity,N20Content,COContent,CO2Content;' +
    '7IFCPROFILEDEF::ProfileType,ProfileName;1IFCPROFILEPROPERTIES::ProfileName,ProfileDefinition;' +
    '6IFCPROFILEPROPERTIES:IFCEXTENDEDPROPERTIES:ProfileDefinition;6IFCPROJECT:IFCCONTEXT:;' +
    '1IFCPROJECT:IFCOBJECT:LongName,Phase,RepresentationContexts,UnitsInContext;' +
    '2IFCPROJECTEDCRS:IFCCOORDINATEREFERENCESYSTEM:MapProjection,MapZone,MapUnit;' +
    '4IFCPROJECTEDCRS:IFCCOORDINATEREFERENCESYSTEM:VerticalDatum,MapProjection,MapZone,MapUnit;' +
    '1IFCPROJECTIONCURVE:IFCANNOTATIONCURVEOCCURRENCE:;1IFCPROJECTIONELEMENT:IFCFEATUREELEMENTADDITION:;' +
    '6IFCPROJECTIONELEMENT:IFCFEATUREELEMENTADDITION:PredefinedType;6IFCPROJECTLIBRARY:IFCCONTEXT:;' +
    '1IFCPROJECTORDER:IFCCONTROL:ID,PredefinedType,Status;' +
    '6IFCPROJECTORDER:IFCCONTROL:PredefinedType,Status,LongDescription;' +
    '1IFCPROJECTORDERRECORD:IFCCONTROL:Records,PredefinedType;1IFCPROPERTY::Name,Description;' +
    '2IFCPROPERTY:IFCPROPERTYABSTRACTION:Name,Description;' +
    '4IFCPROPERTY:IFCPROPERTYABSTRACTION:Name,Specification;6IFCPROPERTYABSTRACTION::;' +
    '1IFCPROPERTYBOUNDEDVALUE:IFCSIMPLEPROPERTY:UpperBoundValue,LowerBoundValue,Unit;' +
    '6IFCPROPERTYBOUNDEDVALUE:IFCSIMPLEPROPERTY:UpperBoundValue,LowerBoundValue,Unit,SetPointValue;' +
    '1IFCPROPERTYCONSTRAINTRELATIONSHIP::RelatingConstraint,RelatedProperties,Name,Description;' +
    '7IFCPROPERTYDEFINITION:IFCROOT:;' +
    '1IFCPROPERTYDEPENDENCYRELATIONSHIP::DependingProperty,DependantProperty,Name,Description,Expression;' +
    '6IFCPROPERTYDEPENDENCYRELATIONSHIP:IFCRESOURCELEVELRELATIONSHIP:DependingProperty,DependantProperty,Expression;' +
    '7IFCPROPERTYENUMERATEDVALUE:IFCSIMPLEPROPERTY:EnumerationValues,EnumerationReference;' +
    '1IFCPROPERTYENUMERATION::Name,EnumerationValues,Unit;' +
    '6IFCPROPERTYENUMERATION:IFCPROPERTYABSTRACTION:Name,EnumerationValues,Unit;' +
    '7IFCPROPERTYLISTVALUE:IFCSIMPLEPROPERTY:ListValues,Unit;' +
    '7IFCPROPERTYREFERENCEVALUE:IFCSIMPLEPROPERTY:UsageName,PropertyReference;' +
    '7IFCPROPERTYSET:IFCPROPERTYSETDEFINITION:HasProperties;' +
    '7IFCPROPERTYSETDEFINITION:IFCPROPERTYDEFINITION:;' +
    '6IFCPROPERTYSETTEMPLATE:IFCPROPERTYTEMPLATEDEFINITION:TemplateType,ApplicableEntity,HasPropertyTemplates;' +
    '7IFCPROPERTYSINGLEVALUE:IFCSIMPLEPROPERTY:NominalValue,Unit;' +
    '1IFCPROPERTYTABLEVALUE:IFCSIMPLEPROPERTY:DefiningValues,DefinedValues,Expression,DefiningUnit,DefinedUnit;' +
    '6IFCPROPERTYTABLEVALUE:IFCSIMPLEPROPERTY:DefiningValues,DefinedValues,Expression,DefiningUnit,DefinedUnit,CurveInterpolation;' +
    '6IFCPROPERTYTEMPLATE:IFCPROPERTYTEMPLATEDEFINITION:;' +
    '6IFCPROPERTYTEMPLATEDEFINITION:IFCPROPERTYDEFINITION:;' +
    '6IFCPROTECTIVEDEVICE:IFCFLOWCONTROLLER:PredefinedType;' +
    '6IFCPROTECTIVEDEVICETRIPPINGUNIT:IFCDISTRIBUTIONCONTROLELEMENT:PredefinedType;' +
    '6IFCPROTECTIVEDEVICETRIPPINGUNITTYPE:IFCDISTRIBUTIONCONTROLELEMENTTYPE:PredefinedType;' +
    '7IFCPROTECTIVEDEVICETYPE:IFCFLOWCONTROLLERTYPE:PredefinedType;3IFCPROXY:IFCPRODUCT:ProxyType,Tag;' +
    '6IFCPUMP:IFCFLOWMOVINGDEVICE:PredefinedType;7IFCPUMPTYPE:IFCFLOWMOVINGDEVICETYPE:PredefinedType;' +
    '1IFCQUANTITYAREA:IFCPHYSICALSIMPLEQUANTITY:AreaValue;' +
    '6IFCQUANTITYAREA:IFCPHYSICALSIMPLEQUANTITY:AreaValue,Formula;' +
    '1IFCQUANTITYCOUNT:IFCPHYSICALSIMPLEQUANTITY:CountValue;' +
    '6IFCQUANTITYCOUNT:IFCPHYSICALSIMPLEQUANTITY:CountValue,Formula;' +
    '1IFCQUANTITYLENGTH:IFCPHYSICALSIMPLEQUANTITY:LengthValue;' +
    '6IFCQUANTITYLENGTH:IFCPHYSICALSIMPLEQUANTITY:LengthValue,Formula;' +
    '4IFCQUANTITYNUMBER:IFCPHYSICALSIMPLEQUANTITY:NumberValue,Formula;' +
    '6IFCQUANTITYSET:IFCPROPERTYSETDEFINITION:;1IFCQUANTITYTIME:IFCPHYSICALSIMPLEQUANTITY:TimeValue;' +
    '6IFCQUANTITYTIME:IFCPHYSICALSIMPLEQUANTITY:TimeValue,Formula;' +
    '1IFCQUANTITYVOLUME:IFCPHYSICALSIMPLEQUANTITY:VolumeValue;' +
    '6IFCQUANTITYVOLUME:IFCPHYSICALSIMPLEQUANTITY:VolumeValue,Formula;' +
    '1IFCQUANTITYWEIGHT:IFCPHYSICALSIMPLEQUANTITY:WeightValue;' +
    '6IFCQUANTITYWEIGHT:IFCPHYSICALSIMPLEQUANTITY:WeightValue,Formula;' +
    '1IFCRADIUSDIMENSION:IFCDIMENSIONCURVEDIRECTEDCALLOUT:;4IFCRAIL:IFCBUILTELEMENT:PredefinedType;' +
    '3IFCRAILING:IFCBUILDINGELEMENT:PredefinedType;4IFCRAILING:IFCBUILTELEMENT:PredefinedType;' +
    '3IFCRAILINGTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;' +
    '4IFCRAILINGTYPE:IFCBUILTELEMENTTYPE:PredefinedType;4IFCRAILTYPE:IFCBUILTELEMENTTYPE:PredefinedType;' +
    '4IFCRAILWAY:IFCFACILITY:PredefinedType;4IFCRAILWAYPART:IFCFACILITYPART:PredefinedType;' +
    '2IFCRAMP:IFCBUILDINGELEMENT:PredefinedType;1IFCRAMP:IFCBUILDINGELEMENT:ShapeType;' +
    '4IFCRAMP:IFCBUILTELEMENT:PredefinedType;1IFCRAMPFLIGHT:IFCBUILDINGELEMENT:;' +
    '2IFCRAMPFLIGHT:IFCBUILDINGELEMENT:PredefinedType;4IFCRAMPFLIGHT:IFCBUILTELEMENT:PredefinedType;' +
    '3IFCRAMPFLIGHTTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;' +
    '4IFCRAMPFLIGHTTYPE:IFCBUILTELEMENTTYPE:PredefinedType;' +
    '2IFCRAMPTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;4IFCRAMPTYPE:IFCBUILTELEMENTTYPE:PredefinedType;' +
    '1IFCRATIONALBEZIERCURVE:IFCBEZIERCURVE:WeightsData;' +
    '6IFCRATIONALBSPLINECURVEWITHKNOTS:IFCBSPLINECURVEWITHKNOTS:WeightsData;' +
    '6IFCRATIONALBSPLINESURFACEWITHKNOTS:IFCBSPLINESURFACEWITHKNOTS:WeightsData;' +
    '7IFCRECTANGLEHOLLOWPROFILEDEF:IFCRECTANGLEPROFILEDEF:WallThickness,InnerFilletRadius,OuterFilletRadius;' +
    '7IFCRECTANGLEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:XDim,YDim;' +
    '7IFCRECTANGULARPYRAMID:IFCCSGPRIMITIVE3D:XLength,YLength,Height;' +
    '7IFCRECTANGULARTRIMMEDSURFACE:IFCBOUNDEDSURFACE:BasisSurface,U1,V1,U2,V2,Usense,Vsense;' +
    '6IFCRECURRENCEPATTERN::RecurrenceType,DayComponent,WeekdayComponent,MonthComponent,Position,Interval,Occurrences,TimePeriods;' +
    '6IFCREFERENCE::TypeIdentifier,AttributeIdentifier,InstanceName,ListPositions,InnerReference;' +
    '1IFCREFERENCESVALUEDOCUMENT::ReferencedDocument,ReferencingValues,Name,Description;' +
    '4IFCREFERENT:IFCPOSITIONINGELEMENT:PredefinedType;' +
    '7IFCREGULARTIMESERIES:IFCTIMESERIES:TimeStep,Values;' +
    '4IFCREINFORCEDSOIL:IFCEARTHWORKSELEMENT:PredefinedType;' +
    '1IFCREINFORCEMENTBARPROPERTIES::TotalCrossSectionArea,SteelGrade,BarSurface,EffectiveDepth,NominalBarDiameter,BarCount;' +
    '6IFCREINFORCEMENTBARPROPERTIES:IFCPREDEFINEDPROPERTIES:TotalCrossSectionArea,SteelGrade,BarSurface,EffectiveDepth,NominalBarDiameter,BarCount;' +
    '6IFCREINFORCEMENTDEFINITIONPROPERTIES:IFCPREDEFINEDPROPERTYSET:DefinitionType,ReinforcementSectionDefinitions;' +
    '1IFCREINFORCEMENTDEFINITIONPROPERTIES:IFCPROPERTYSETDEFINITION:DefinitionType,ReinforcementSectionDefinitions;' +
    '1IFCREINFORCINGBAR:IFCREINFORCINGELEMENT:NominalDiameter,CrossSectionArea,BarLength,BarRole,BarSurface;' +
    '6IFCREINFORCINGBAR:IFCREINFORCINGELEMENT:NominalDiameter,CrossSectionArea,BarLength,PredefinedType,BarSurface;' +
    '6IFCREINFORCINGBARTYPE:IFCREINFORCINGELEMENTTYPE:PredefinedType,NominalDiameter,CrossSectionArea,BarLength,BarSurface,BendingShapeCode,BendingParameters;' +
    '1IFCREINFORCINGELEMENT:IFCBUILDINGELEMENTCOMPONENT:SteelGrade;' +
    '6IFCREINFORCINGELEMENT:IFCELEMENTCOMPONENT:SteelGrade;' +
    '6IFCREINFORCINGELEMENTTYPE:IFCELEMENTCOMPONENTTYPE:;' +
    '1IFCREINFORCINGMESH:IFCREINFORCINGELEMENT:MeshLength,MeshWidth,LongitudinalBarNominalDiameter,TransverseBarNominalDiameter,LongitudinalBarCrossSectionArea,TransverseBarCrossSectionArea,LongitudinalBarSpacing,TransverseBarSpacing;' +
    '6IFCREINFORCINGMESH:IFCREINFORCINGELEMENT:MeshLength,MeshWidth,LongitudinalBarNominalDiameter,TransverseBarNominalDiameter,LongitudinalBarCrossSectionArea,TransverseBarCrossSectionArea,LongitudinalBarSpacing,TransverseBarSpacing,PredefinedType;' +
    '6IFCREINFORCINGMESHTYPE:IFCREINFORCINGELEMENTTYPE:PredefinedType,MeshLength,MeshWidth,LongitudinalBarNominalDiameter,TransverseBarNominalDiameter,LongitudinalBarCrossSectionArea,TransverseBarCrossSectionArea,LongitudinalBarSpacing,TransverseBarSpacing,BendingShapeCode,BendingParameters;' +
    '4IFCRELADHERESTOELEMENT:IFCRELDECOMPOSES:RelatingElement,RelatedSurfaceFeatures;' +
    '1IFCRELAGGREGATES:IFCRELDECOMPOSES:;' +
    '6IFCRELAGGREGATES:IFCRELDECOMPOSES:RelatingObject,RelatedObjects;' +
    '7IFCRELASSIGNS:IFCRELATIONSHIP:RelatedObjects,RelatedObjectsType;' +
    '1IFCRELASSIGNSTASKS:IFCRELASSIGNSTOCONTROL:TimeForTask;' +
    '7IFCRELASSIGNSTOACTOR:IFCRELASSIGNS:RelatingActor,ActingRole;' +
    '7IFCRELASSIGNSTOCONTROL:IFCRELASSIGNS:RelatingControl;' +
    '7IFCRELASSIGNSTOGROUP:IFCRELASSIGNS:RelatingGroup;' +
    '6IFCRELASSIGNSTOGROUPBYFACTOR:IFCRELASSIGNSTOGROUP:Factor;' +
    '7IFCRELASSIGNSTOPROCESS:IFCRELASSIGNS:RelatingProcess,QuantityInProcess;' +
    '7IFCRELASSIGNSTOPRODUCT:IFCRELASSIGNS:RelatingProduct;' +
    '1IFCRELASSIGNSTOPROJECTORDER:IFCRELASSIGNSTOCONTROL:;' +
    '7IFCRELASSIGNSTORESOURCE:IFCRELASSIGNS:RelatingResource;' +
    '7IFCRELASSOCIATES:IFCRELATIONSHIP:RelatedObjects;' +
    '1IFCRELASSOCIATESAPPLIEDVALUE:IFCRELASSOCIATES:RelatingAppliedValue;' +
    '7IFCRELASSOCIATESAPPROVAL:IFCRELASSOCIATES:RelatingApproval;' +
    '7IFCRELASSOCIATESCLASSIFICATION:IFCRELASSOCIATES:RelatingClassification;' +
    '7IFCRELASSOCIATESCONSTRAINT:IFCRELASSOCIATES:Intent,RelatingConstraint;' +
    '7IFCRELASSOCIATESDOCUMENT:IFCRELASSOCIATES:RelatingDocument;' +
    '7IFCRELASSOCIATESLIBRARY:IFCRELASSOCIATES:RelatingLibrary;' +
    '7IFCRELASSOCIATESMATERIAL:IFCRELASSOCIATES:RelatingMaterial;' +
    '4IFCRELASSOCIATESPROFILEDEF:IFCRELASSOCIATES:RelatingProfileDef;' +
    '1IFCRELASSOCIATESPROFILEPROPERTIES:IFCRELASSOCIATES:RelatingProfileProperties,ProfileSectionLocation,ProfileOrientation;' +
    '7IFCRELATIONSHIP:IFCROOT:;1IFCRELAXATION::RelaxationValue,InitialStress;' +
    '7IFCRELCONNECTS:IFCRELATIONSHIP:;' +
    '7IFCRELCONNECTSELEMENTS:IFCRELCONNECTS:ConnectionGeometry,RelatingElement,RelatedElement;' +
    '7IFCRELCONNECTSPATHELEMENTS:IFCRELCONNECTSELEMENTS:RelatingPriorities,RelatedPriorities,RelatedConnectionType,RelatingConnectionType;' +
    '7IFCRELCONNECTSPORTS:IFCRELCONNECTS:RelatingPort,RelatedPort,RealizingElement;' +
    '7IFCRELCONNECTSPORTTOELEMENT:IFCRELCONNECTS:RelatingPort,RelatedElement;' +
    '7IFCRELCONNECTSSTRUCTURALACTIVITY:IFCRELCONNECTS:RelatingElement,RelatedStructuralActivity;' +
    '1IFCRELCONNECTSSTRUCTURALELEMENT:IFCRELCONNECTS:RelatingElement,RelatedStructuralMember;' +
    '7IFCRELCONNECTSSTRUCTURALMEMBER:IFCRELCONNECTS:RelatingStructuralMember,RelatedStructuralConnection,AppliedCondition,AdditionalConditions,SupportedLength,ConditionCoordinateSystem;' +
    '7IFCRELCONNECTSWITHECCENTRICITY:IFCRELCONNECTSSTRUCTURALMEMBER:ConnectionConstraint;' +
    '7IFCRELCONNECTSWITHREALIZINGELEMENTS:IFCRELCONNECTSELEMENTS:RealizingElements,ConnectionType;' +
    '7IFCRELCONTAINEDINSPATIALSTRUCTURE:IFCRELCONNECTS:RelatedElements,RelatingStructure;' +
    '7IFCRELCOVERSBLDGELEMENTS:IFCRELCONNECTS:RelatingBuildingElement,RelatedCoverings;' +
    '1IFCRELCOVERSSPACES:IFCRELCONNECTS:RelatedSpace,RelatedCoverings;' +
    '6IFCRELCOVERSSPACES:IFCRELCONNECTS:RelatingSpace,RelatedCoverings;' +
    '6IFCRELDECLARES:IFCRELATIONSHIP:RelatingContext,RelatedDefinitions;' +
    '6IFCRELDECOMPOSES:IFCRELATIONSHIP:;1IFCRELDECOMPOSES:IFCRELATIONSHIP:RelatingObject,RelatedObjects;' +
    '6IFCRELDEFINES:IFCRELATIONSHIP:;1IFCRELDEFINES:IFCRELATIONSHIP:RelatedObjects;' +
    '6IFCRELDEFINESBYOBJECT:IFCRELDEFINES:RelatedObjects,RelatingObject;' +
    '6IFCRELDEFINESBYPROPERTIES:IFCRELDEFINES:RelatedObjects,RelatingPropertyDefinition;' +
    '1IFCRELDEFINESBYPROPERTIES:IFCRELDEFINES:RelatingPropertyDefinition;' +
    '6IFCRELDEFINESBYTEMPLATE:IFCRELDEFINES:RelatedPropertySets,RelatingTemplate;' +
    '6IFCRELDEFINESBYTYPE:IFCRELDEFINES:RelatedObjects,RelatingType;' +
    '1IFCRELDEFINESBYTYPE:IFCRELDEFINES:RelatingType;' +
    '7IFCRELFILLSELEMENT:IFCRELCONNECTS:RelatingOpeningElement,RelatedBuildingElement;' +
    '7IFCRELFLOWCONTROLELEMENTS:IFCRELCONNECTS:RelatedControlElements,RelatingFlowElement;' +
    '1IFCRELINTERACTIONREQUIREMENTS:IFCRELCONNECTS:DailyInteraction,ImportanceRating,LocationOfInteraction,RelatedSpaceProgram,RelatingSpaceProgram;' +
    '2IFCRELINTERFERESELEMENTS:IFCRELCONNECTS:RelatingElement,RelatedElement,InterferenceGeometry,InterferenceType,ImpliedOrder;' +
    '4IFCRELINTERFERESELEMENTS:IFCRELCONNECTS:RelatingElement,RelatedElement,InterferenceGeometry,InterferenceType,ImpliedOrder,InterferenceSpace;' +
    '1IFCRELNESTS:IFCRELDECOMPOSES:;6IFCRELNESTS:IFCRELDECOMPOSES:RelatingObject,RelatedObjects;' +
    '1IFCRELOCCUPIESSPACES:IFCRELASSIGNSTOACTOR:;' +
    '1IFCRELOVERRIDESPROPERTIES:IFCRELDEFINESBYPROPERTIES:OverridingProperties;' +
    '4IFCRELPOSITIONS:IFCRELCONNECTS:RelatingPositioningElement,RelatedProducts;' +
    '1IFCRELPROJECTSELEMENT:IFCRELCONNECTS:RelatingElement,RelatedFeatureElement;' +
    '6IFCRELPROJECTSELEMENT:IFCRELDECOMPOSES:RelatingElement,RelatedFeatureElement;' +
    '7IFCRELREFERENCEDINSPATIALSTRUCTURE:IFCRELCONNECTS:RelatedElements,RelatingStructure;' +
    '1IFCRELSCHEDULESCOSTITEMS:IFCRELASSIGNSTOCONTROL:;' +
    '1IFCRELSEQUENCE:IFCRELCONNECTS:RelatingProcess,RelatedProcess,TimeLag,SequenceType;' +
    '6IFCRELSEQUENCE:IFCRELCONNECTS:RelatingProcess,RelatedProcess,TimeLag,SequenceType,UserDefinedSequenceType;' +
    '7IFCRELSERVICESBUILDINGS:IFCRELCONNECTS:RelatingSystem,RelatedBuildings;' +
    '6IFCRELSPACEBOUNDARY1STLEVEL:IFCRELSPACEBOUNDARY:ParentBoundary;' +
    '6IFCRELSPACEBOUNDARY2NDLEVEL:IFCRELSPACEBOUNDARY1STLEVEL:CorrespondingBoundary;' +
    '7IFCRELSPACEBOUNDARY:IFCRELCONNECTS:RelatingSpace,RelatedBuildingElement,ConnectionGeometry,PhysicalOrVirtualBoundary,InternalOrExternalBoundary;' +
    '1IFCRELVOIDSELEMENT:IFCRELCONNECTS:RelatingBuildingElement,RelatedOpeningElement;' +
    '6IFCRELVOIDSELEMENT:IFCRELDECOMPOSES:RelatingBuildingElement,RelatedOpeningElement;' +
    '6IFCREPARAMETRISEDCOMPOSITECURVESEGMENT:IFCCOMPOSITECURVESEGMENT:ParamLength;' +
    '7IFCREPRESENTATION::ContextOfItems,RepresentationIdentifier,RepresentationType,Items;' +
    '7IFCREPRESENTATIONCONTEXT::ContextIdentifier,ContextType;7IFCREPRESENTATIONITEM::;' +
    '7IFCREPRESENTATIONMAP::MappingOrigin,MappedRepresentation;1IFCRESOURCE:IFCOBJECT:;' +
    '6IFCRESOURCE:IFCOBJECT:Identification,LongDescription;' +
    '6IFCRESOURCEAPPROVALRELATIONSHIP:IFCRESOURCELEVELRELATIONSHIP:RelatedResourceObjects,RelatingApproval;' +
    '6IFCRESOURCECONSTRAINTRELATIONSHIP:IFCRESOURCELEVELRELATIONSHIP:RelatingConstraint,RelatedResourceObjects;' +
    '6IFCRESOURCELEVELRELATIONSHIP::Name,Description;' +
    '6IFCRESOURCETIME:IFCSCHEDULINGTIME:ScheduleWork,ScheduleUsage,ScheduleStart,ScheduleFinish,ScheduleContour,LevelingDelay,IsOverAllocated,StatusTime,ActualWork,ActualUsage,ActualStart,ActualFinish,RemainingWork,RemainingUsage,Completion;' +
    '7IFCREVOLVEDAREASOLID:IFCSWEPTAREASOLID:Axis,Angle;' +
    '6IFCREVOLVEDAREASOLIDTAPERED:IFCREVOLVEDAREASOLID:EndSweptArea;' +
    '1IFCRIBPLATEPROFILEPROPERTIES:IFCPROFILEPROPERTIES:Thickness,RibHeight,RibWidth,RibSpacing,Direction;' +
    '7IFCRIGHTCIRCULARCONE:IFCCSGPRIMITIVE3D:Height,BottomRadius;' +
    '7IFCRIGHTCIRCULARCYLINDER:IFCCSGPRIMITIVE3D:Height,Radius;' +
    '4IFCRIGIDOPERATION:IFCCOORDINATEOPERATION:FirstCoordinate,SecondCoordinate,Height;' +
    '4IFCROAD:IFCFACILITY:PredefinedType;4IFCROADPART:IFCFACILITYPART:PredefinedType;' +
    '2IFCROOF:IFCBUILDINGELEMENT:PredefinedType;1IFCROOF:IFCBUILDINGELEMENT:ShapeType;' +
    '4IFCROOF:IFCBUILTELEMENT:PredefinedType;2IFCROOFTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;' +
    '4IFCROOFTYPE:IFCBUILTELEMENTTYPE:PredefinedType;7IFCROOT::GlobalId,OwnerHistory,Name,Description;' +
    '1IFCROUNDEDEDGEFEATURE:IFCEDGEFEATURE:Radius;' +
    '7IFCROUNDEDRECTANGLEPROFILEDEF:IFCRECTANGLEPROFILEDEF:RoundingRadius;' +
    '6IFCSANITARYTERMINAL:IFCFLOWTERMINAL:PredefinedType;' +
    '7IFCSANITARYTERMINALTYPE:IFCFLOWTERMINALTYPE:PredefinedType;' +
    '1IFCSCHEDULETIMECONTROL:IFCCONTROL:ActualStart,EarlyStart,LateStart,ScheduleStart,ActualFinish,EarlyFinish,LateFinish,ScheduleFinish,ScheduleDuration,ActualDuration,RemainingTime,FreeFloat,TotalFloat,IsCritical,StatusTime,StartFloat,FinishFloat,Completion;' +
    '6IFCSCHEDULINGTIME::Name,DataOrigin,UserDefinedDataOrigin;6IFCSEAMCURVE:IFCSURFACECURVE:;' +
    '4IFCSECONDORDERPOLYNOMIALSPIRAL:IFCSPIRAL:QuadraticTerm,LinearTerm,ConstantTerm;' +
    '4IFCSECTIONEDSOLID:IFCSOLIDMODEL:Directrix,CrossSections;' +
    '4IFCSECTIONEDSOLIDHORIZONTAL:IFCSECTIONEDSOLID:CrossSectionPositions;' +
    '7IFCSECTIONEDSPINE:IFCGEOMETRICREPRESENTATIONITEM:SpineCurve,CrossSections,CrossSectionPositions;' +
    '4IFCSECTIONEDSURFACE:IFCSURFACE:Directrix,CrossSectionPositions,CrossSections;' +
    '1IFCSECTIONPROPERTIES::SectionType,StartProfile,EndProfile;' +
    '6IFCSECTIONPROPERTIES:IFCPREDEFINEDPROPERTIES:SectionType,StartProfile,EndProfile;' +
    '1IFCSECTIONREINFORCEMENTPROPERTIES::LongitudinalStartPosition,LongitudinalEndPosition,TransversePosition,ReinforcementRole,SectionDefinition,CrossSectionReinforcementDefinitions;' +
    '6IFCSECTIONREINFORCEMENTPROPERTIES:IFCPREDEFINEDPROPERTIES:LongitudinalStartPosition,LongitudinalEndPosition,TransversePosition,ReinforcementRole,SectionDefinition,CrossSectionReinforcementDefinitions;' +
    '4IFCSEGMENT:IFCGEOMETRICREPRESENTATIONITEM:Transition;' +
    '4IFCSEGMENTEDREFERENCECURVE:IFCCOMPOSITECURVE:BaseCurve,EndPoint;' +
    '6IFCSENSOR:IFCDISTRIBUTIONCONTROLELEMENT:PredefinedType;' +
    '7IFCSENSORTYPE:IFCDISTRIBUTIONCONTROLELEMENTTYPE:PredefinedType;' +
    '1IFCSERVICELIFE:IFCCONTROL:ServiceLifeType,ServiceLifeDuration;' +
    '1IFCSERVICELIFEFACTOR:IFCPROPERTYSETDEFINITION:PredefinedType,UpperValue,MostUsedValue,LowerValue;' +
    '4IFCSEVENTHORDERPOLYNOMIALSPIRAL:IFCSPIRAL:SepticTerm,SexticTerm,QuinticTerm,QuarticTerm,CubicTerm,QuadraticTerm,LinearTerm,ConstantTerm;' +
    '2IFCSHADINGDEVICE:IFCBUILDINGELEMENT:PredefinedType;' +
    '4IFCSHADINGDEVICE:IFCBUILTELEMENT:PredefinedType;' +
    '2IFCSHADINGDEVICETYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;' +
    '4IFCSHADINGDEVICETYPE:IFCBUILTELEMENTTYPE:PredefinedType;' +
    '7IFCSHAPEASPECT::ShapeRepresentations,Name,Description,ProductDefinitional,PartOfProductDefinitionShape;' +
    '7IFCSHAPEMODEL:IFCREPRESENTATION:;7IFCSHAPEREPRESENTATION:IFCSHAPEMODEL:;' +
    '7IFCSHELLBASEDSURFACEMODEL:IFCGEOMETRICREPRESENTATIONITEM:SbsmBoundary;' +
    '4IFCSIGN:IFCELEMENTCOMPONENT:PredefinedType;4IFCSIGNAL:IFCFLOWTERMINAL:PredefinedType;' +
    '4IFCSIGNALTYPE:IFCFLOWTERMINALTYPE:PredefinedType;' +
    '4IFCSIGNTYPE:IFCELEMENTCOMPONENTTYPE:PredefinedType;7IFCSIMPLEPROPERTY:IFCPROPERTY:;' +
    '6IFCSIMPLEPROPERTYTEMPLATE:IFCPROPERTYTEMPLATE:TemplateType,PrimaryMeasureType,SecondaryMeasureType,Enumerators,PrimaryUnit,SecondaryUnit,Expression,AccessState;' +
    '4IFCSINESPIRAL:IFCSPIRAL:SineTerm,LinearTerm,ConstantTerm;' +
    '7IFCSITE:IFCSPATIALSTRUCTUREELEMENT:RefLatitude,RefLongitude,RefElevation,LandTitleNumber,SiteAddress;' +
    '7IFCSIUNIT:IFCNAMEDUNIT:Prefix,Name;3IFCSLAB:IFCBUILDINGELEMENT:PredefinedType;' +
    '4IFCSLAB:IFCBUILTELEMENT:PredefinedType;2IFCSLABELEMENTEDCASE:IFCSLAB:;' +
    '2IFCSLABSTANDARDCASE:IFCSLAB:;3IFCSLABTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;' +
    '4IFCSLABTYPE:IFCBUILTELEMENTTYPE:PredefinedType;' +
    '7IFCSLIPPAGECONNECTIONCONDITION:IFCSTRUCTURALCONNECTIONCONDITION:SlippageX,SlippageY,SlippageZ;' +
    '6IFCSOLARDEVICE:IFCENERGYCONVERSIONDEVICE:PredefinedType;' +
    '6IFCSOLARDEVICETYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;' +
    '7IFCSOLIDMODEL:IFCGEOMETRICREPRESENTATIONITEM:;' +
    '1IFCSOUNDPROPERTIES:IFCPROPERTYSETDEFINITION:IsAttenuating,SoundScale,SoundValues;' +
    '1IFCSOUNDVALUE:IFCPROPERTYSETDEFINITION:SoundLevelTimeSeries,Frequency,SoundLevelSingleValue;' +
    '1IFCSPACE:IFCSPATIALSTRUCTUREELEMENT:InteriorOrExteriorSpace,ElevationWithFlooring;' +
    '6IFCSPACE:IFCSPATIALSTRUCTUREELEMENT:PredefinedType,ElevationWithFlooring;' +
    '6IFCSPACEHEATER:IFCFLOWTERMINAL:PredefinedType;' +
    '1IFCSPACEHEATERTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;' +
    '6IFCSPACEHEATERTYPE:IFCFLOWTERMINALTYPE:PredefinedType;' +
    '1IFCSPACEPROGRAM:IFCCONTROL:SpaceProgramIdentifier,MaxRequiredArea,MinRequiredArea,RequestedLocation,StandardRequiredArea;' +
    '1IFCSPACETHERMALLOADPROPERTIES:IFCPROPERTYSETDEFINITION:ApplicableValueRatio,ThermalLoadSource,PropertySource,SourceDescription,MaximumValue,MinimumValue,ThermalLoadTimeSeriesValues,UserDefinedThermalLoadSource,UserDefinedPropertySource,ThermalLoadType;' +
    '1IFCSPACETYPE:IFCSPATIALSTRUCTUREELEMENTTYPE:PredefinedType;' +
    '6IFCSPACETYPE:IFCSPATIALSTRUCTUREELEMENTTYPE:PredefinedType,LongName;' +
    '6IFCSPATIALELEMENT:IFCPRODUCT:LongName;6IFCSPATIALELEMENTTYPE:IFCTYPEPRODUCT:ElementType;' +
    '1IFCSPATIALSTRUCTUREELEMENT:IFCPRODUCT:LongName,CompositionType;' +
    '6IFCSPATIALSTRUCTUREELEMENT:IFCSPATIALELEMENT:CompositionType;' +
    '1IFCSPATIALSTRUCTUREELEMENTTYPE:IFCELEMENTTYPE:;' +
    '6IFCSPATIALSTRUCTUREELEMENTTYPE:IFCSPATIALELEMENTTYPE:;' +
    '6IFCSPATIALZONE:IFCSPATIALELEMENT:PredefinedType;' +
    '6IFCSPATIALZONETYPE:IFCSPATIALELEMENTTYPE:PredefinedType,LongName;' +
    '7IFCSPHERE:IFCCSGPRIMITIVE3D:Radius;6IFCSPHERICALSURFACE:IFCELEMENTARYSURFACE:Radius;' +
    '4IFCSPIRAL:IFCCURVE:Position;6IFCSTACKTERMINAL:IFCFLOWTERMINAL:PredefinedType;' +
    '7IFCSTACKTERMINALTYPE:IFCFLOWTERMINALTYPE:PredefinedType;' +
    '2IFCSTAIR:IFCBUILDINGELEMENT:PredefinedType;1IFCSTAIR:IFCBUILDINGELEMENT:ShapeType;' +
    '4IFCSTAIR:IFCBUILTELEMENT:PredefinedType;' +
    '1IFCSTAIRFLIGHT:IFCBUILDINGELEMENT:NumberOfRiser,NumberOfTreads,RiserHeight,TreadLength;' +
    '2IFCSTAIRFLIGHT:IFCBUILDINGELEMENT:NumberOfRisers,NumberOfTreads,RiserHeight,TreadLength,PredefinedType;' +
    '4IFCSTAIRFLIGHT:IFCBUILTELEMENT:NumberOfRisers,NumberOfTreads,RiserHeight,TreadLength,PredefinedType;' +
    '3IFCSTAIRFLIGHTTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;' +
    '4IFCSTAIRFLIGHTTYPE:IFCBUILTELEMENTTYPE:PredefinedType;' +
    '2IFCSTAIRTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;' +
    '4IFCSTAIRTYPE:IFCBUILTELEMENTTYPE:PredefinedType;' +
    '6IFCSTRUCTURALACTION:IFCSTRUCTURALACTIVITY:DestabilizingLoad;' +
    '1IFCSTRUCTURALACTION:IFCSTRUCTURALACTIVITY:DestabilizingLoad,CausedBy;' +
    '7IFCSTRUCTURALACTIVITY:IFCPRODUCT:AppliedLoad,GlobalOrLocal;' +
    '1IFCSTRUCTURALANALYSISMODEL:IFCSYSTEM:PredefinedType,OrientationOf2DPlane,LoadedBy,HasResults;' +
    '6IFCSTRUCTURALANALYSISMODEL:IFCSYSTEM:PredefinedType,OrientationOf2DPlane,LoadedBy,HasResults,SharedPlacement;' +
    '7IFCSTRUCTURALCONNECTION:IFCSTRUCTURALITEM:AppliedCondition;7IFCSTRUCTURALCONNECTIONCONDITION::Name;' +
    '6IFCSTRUCTURALCURVEACTION:IFCSTRUCTURALACTION:ProjectedOrTrue,PredefinedType;' +
    '1IFCSTRUCTURALCURVECONNECTION:IFCSTRUCTURALCONNECTION:;' +
    '2IFCSTRUCTURALCURVECONNECTION:IFCSTRUCTURALCONNECTION:Axis;' +
    '4IFCSTRUCTURALCURVECONNECTION:IFCSTRUCTURALCONNECTION:AxisDirection;' +
    '1IFCSTRUCTURALCURVEMEMBER:IFCSTRUCTURALMEMBER:PredefinedType;' +
    '6IFCSTRUCTURALCURVEMEMBER:IFCSTRUCTURALMEMBER:PredefinedType,Axis;' +
    '7IFCSTRUCTURALCURVEMEMBERVARYING:IFCSTRUCTURALCURVEMEMBER:;' +
    '6IFCSTRUCTURALCURVEREACTION:IFCSTRUCTURALREACTION:PredefinedType;7IFCSTRUCTURALITEM:IFCPRODUCT:;' +
    '1IFCSTRUCTURALLINEARACTION:IFCSTRUCTURALACTION:ProjectedOrTrue;' +
    '6IFCSTRUCTURALLINEARACTION:IFCSTRUCTURALCURVEACTION:;' +
    '1IFCSTRUCTURALLINEARACTIONVARYING:IFCSTRUCTURALLINEARACTION:VaryingAppliedLoadLocation,SubsequentAppliedLoads;' +
    '7IFCSTRUCTURALLOAD::Name;6IFCSTRUCTURALLOADCASE:IFCSTRUCTURALLOADGROUP:SelfWeightCoefficients;' +
    '6IFCSTRUCTURALLOADCONFIGURATION:IFCSTRUCTURALLOAD:Values,Locations;' +
    '7IFCSTRUCTURALLOADGROUP:IFCGROUP:PredefinedType,ActionType,ActionSource,Coefficient,Purpose;' +
    '7IFCSTRUCTURALLOADLINEARFORCE:IFCSTRUCTURALLOADSTATIC:LinearForceX,LinearForceY,LinearForceZ,LinearMomentX,LinearMomentY,LinearMomentZ;' +
    '6IFCSTRUCTURALLOADORRESULT:IFCSTRUCTURALLOAD:;' +
    '7IFCSTRUCTURALLOADPLANARFORCE:IFCSTRUCTURALLOADSTATIC:PlanarForceX,PlanarForceY,PlanarForceZ;' +
    '7IFCSTRUCTURALLOADSINGLEDISPLACEMENT:IFCSTRUCTURALLOADSTATIC:DisplacementX,DisplacementY,DisplacementZ,RotationalDisplacementRX,RotationalDisplacementRY,RotationalDisplacementRZ;' +
    '7IFCSTRUCTURALLOADSINGLEDISPLACEMENTDISTORTION:IFCSTRUCTURALLOADSINGLEDISPLACEMENT:Distortion;' +
    '7IFCSTRUCTURALLOADSINGLEFORCE:IFCSTRUCTURALLOADSTATIC:ForceX,ForceY,ForceZ,MomentX,MomentY,MomentZ;' +
    '7IFCSTRUCTURALLOADSINGLEFORCEWARPING:IFCSTRUCTURALLOADSINGLEFORCE:WarpingMoment;' +
    '1IFCSTRUCTURALLOADSTATIC:IFCSTRUCTURALLOAD:;6IFCSTRUCTURALLOADSTATIC:IFCSTRUCTURALLOADORRESULT:;' +
    '6IFCSTRUCTURALLOADTEMPERATURE:IFCSTRUCTURALLOADSTATIC:DeltaTConstant,DeltaTY,DeltaTZ;' +
    '1IFCSTRUCTURALLOADTEMPERATURE:IFCSTRUCTURALLOADSTATIC:DeltaT_Constant,DeltaT_Y,DeltaT_Z;' +
    '7IFCSTRUCTURALMEMBER:IFCSTRUCTURALITEM:;' +
    '1IFCSTRUCTURALPLANARACTION:IFCSTRUCTURALACTION:ProjectedOrTrue;' +
    '6IFCSTRUCTURALPLANARACTION:IFCSTRUCTURALSURFACEACTION:;' +
    '1IFCSTRUCTURALPLANARACTIONVARYING:IFCSTRUCTURALPLANARACTION:VaryingAppliedLoadLocation,SubsequentAppliedLoads;' +
    '7IFCSTRUCTURALPOINTACTION:IFCSTRUCTURALACTION:;' +
    '1IFCSTRUCTURALPOINTCONNECTION:IFCSTRUCTURALCONNECTION:;' +
    '6IFCSTRUCTURALPOINTCONNECTION:IFCSTRUCTURALCONNECTION:ConditionCoordinateSystem;' +
    '7IFCSTRUCTURALPOINTREACTION:IFCSTRUCTURALREACTION:;' +
    '1IFCSTRUCTURALPROFILEPROPERTIES:IFCGENERALPROFILEPROPERTIES:TorsionalConstantX,MomentOfInertiaYZ,MomentOfInertiaY,MomentOfInertiaZ,WarpingConstant,ShearCentreZ,ShearCentreY,ShearDeformationAreaZ,ShearDeformationAreaY,MaximumSectionModulusY,MinimumSectionModulusY,MaximumSectionModulusZ,MinimumSectionModulusZ,TorsionalSectionModulus,CentreOfGravityInX,CentreOfGravityInY;' +
    '7IFCSTRUCTURALREACTION:IFCSTRUCTURALACTIVITY:;' +
    '7IFCSTRUCTURALRESULTGROUP:IFCGROUP:TheoryType,ResultForLoadGroup,IsLinear;' +
    '1IFCSTRUCTURALSTEELPROFILEPROPERTIES:IFCSTRUCTURALPROFILEPROPERTIES:ShearAreaZ,ShearAreaY,PlasticShapeFactorY,PlasticShapeFactorZ;' +
    '6IFCSTRUCTURALSURFACEACTION:IFCSTRUCTURALACTION:ProjectedOrTrue,PredefinedType;' +
    '7IFCSTRUCTURALSURFACECONNECTION:IFCSTRUCTURALCONNECTION:;' +
    '7IFCSTRUCTURALSURFACEMEMBER:IFCSTRUCTURALMEMBER:PredefinedType,Thickness;' +
    '6IFCSTRUCTURALSURFACEMEMBERVARYING:IFCSTRUCTURALSURFACEMEMBER:;' +
    '1IFCSTRUCTURALSURFACEMEMBERVARYING:IFCSTRUCTURALSURFACEMEMBER:SubsequentThickness,VaryingThicknessLocation;' +
    '6IFCSTRUCTURALSURFACEREACTION:IFCSTRUCTURALREACTION:PredefinedType;' +
    '1IFCSTRUCTUREDDIMENSIONCALLOUT:IFCDRAUGHTINGCALLOUT:;' +
    '7IFCSTYLEDITEM:IFCREPRESENTATIONITEM:Item,Styles,Name;7IFCSTYLEDREPRESENTATION:IFCSTYLEMODEL:;' +
    '7IFCSTYLEMODEL:IFCREPRESENTATION:;6IFCSUBCONTRACTRESOURCE:IFCCONSTRUCTIONRESOURCE:PredefinedType;' +
    '1IFCSUBCONTRACTRESOURCE:IFCCONSTRUCTIONRESOURCE:SubContractor,JobDescription;' +
    '6IFCSUBCONTRACTRESOURCETYPE:IFCCONSTRUCTIONRESOURCETYPE:PredefinedType;' +
    '7IFCSUBEDGE:IFCEDGE:ParentEdge;7IFCSURFACE:IFCGEOMETRICREPRESENTATIONITEM:;' +
    '6IFCSURFACECURVE:IFCCURVE:Curve3D,AssociatedGeometry,MasterRepresentation;' +
    '4IFCSURFACECURVESWEPTAREASOLID:IFCDIRECTRIXCURVESWEPTAREASOLID:ReferenceSurface;' +
    '3IFCSURFACECURVESWEPTAREASOLID:IFCSWEPTAREASOLID:Directrix,StartParam,EndParam,ReferenceSurface;' +
    '6IFCSURFACEFEATURE:IFCFEATUREELEMENT:PredefinedType;' +
    '7IFCSURFACEOFLINEAREXTRUSION:IFCSWEPTSURFACE:ExtrudedDirection,Depth;' +
    '7IFCSURFACEOFREVOLUTION:IFCSWEPTSURFACE:AxisPosition;' +
    '6IFCSURFACEREINFORCEMENTAREA:IFCSTRUCTURALLOADORRESULT:SurfaceReinforcement1,SurfaceReinforcement2,ShearReinforcement;' +
    '7IFCSURFACESTYLE:IFCPRESENTATIONSTYLE:Side,Styles;' +
    '1IFCSURFACESTYLELIGHTING::DiffuseTransmissionColour,DiffuseReflectionColour,TransmissionColour,ReflectanceColour;' +
    '6IFCSURFACESTYLELIGHTING:IFCPRESENTATIONITEM:DiffuseTransmissionColour,DiffuseReflectionColour,TransmissionColour,ReflectanceColour;' +
    '1IFCSURFACESTYLEREFRACTION::RefractionIndex,DispersionFactor;' +
    '6IFCSURFACESTYLEREFRACTION:IFCPRESENTATIONITEM:RefractionIndex,DispersionFactor;' +
    '6IFCSURFACESTYLERENDERING:IFCSURFACESTYLESHADING:DiffuseColour,TransmissionColour,DiffuseTransmissionColour,ReflectionColour,SpecularColour,SpecularHighlight,ReflectanceMethod;' +
    '1IFCSURFACESTYLERENDERING:IFCSURFACESTYLESHADING:Transparency,DiffuseColour,TransmissionColour,DiffuseTransmissionColour,ReflectionColour,SpecularColour,SpecularHighlight,ReflectanceMethod;' +
    '1IFCSURFACESTYLESHADING::SurfaceColour;' +
    '6IFCSURFACESTYLESHADING:IFCPRESENTATIONITEM:SurfaceColour,Transparency;' +
    '1IFCSURFACESTYLEWITHTEXTURES::Textures;6IFCSURFACESTYLEWITHTEXTURES:IFCPRESENTATIONITEM:Textures;' +
    '1IFCSURFACETEXTURE::RepeatS,RepeatT,TextureType,TextureTransform;' +
    '6IFCSURFACETEXTURE:IFCPRESENTATIONITEM:RepeatS,RepeatT,Mode,TextureTransform,Parameter;' +
    '7IFCSWEPTAREASOLID:IFCSOLIDMODEL:SweptArea,Position;' +
    '7IFCSWEPTDISKSOLID:IFCSOLIDMODEL:Directrix,Radius,InnerRadius,StartParam,EndParam;' +
    '6IFCSWEPTDISKSOLIDPOLYGONAL:IFCSWEPTDISKSOLID:FilletRadius;' +
    '7IFCSWEPTSURFACE:IFCSURFACE:SweptCurve,Position;' +
    '6IFCSWITCHINGDEVICE:IFCFLOWCONTROLLER:PredefinedType;' +
    '7IFCSWITCHINGDEVICETYPE:IFCFLOWCONTROLLERTYPE:PredefinedType;' +
    '1IFCSYMBOLSTYLE:IFCPRESENTATIONSTYLE:StyleOfSymbol;7IFCSYSTEM:IFCGROUP:;' +
    '6IFCSYSTEMFURNITUREELEMENT:IFCFURNISHINGELEMENT:PredefinedType;' +
    '1IFCSYSTEMFURNITUREELEMENTTYPE:IFCFURNISHINGELEMENTTYPE:;' +
    '6IFCSYSTEMFURNITUREELEMENTTYPE:IFCFURNISHINGELEMENTTYPE:PredefinedType;1IFCTABLE::Name,Rows;' +
    '6IFCTABLE::Name,Rows,Columns;6IFCTABLECOLUMN::Identifier,Name,Description,Unit,ReferencePath;' +
    '7IFCTABLEROW::RowCells,IsHeading;6IFCTANK:IFCFLOWSTORAGEDEVICE:PredefinedType;' +
    '7IFCTANKTYPE:IFCFLOWSTORAGEDEVICETYPE:PredefinedType;' +
    '6IFCTASK:IFCPROCESS:Status,WorkMethod,IsMilestone,Priority,TaskTime,PredefinedType;' +
    '1IFCTASK:IFCPROCESS:TaskId,Status,WorkMethod,IsMilestone,Priority;' +
    '6IFCTASKTIME:IFCSCHEDULINGTIME:DurationType,ScheduleDuration,ScheduleStart,ScheduleFinish,EarlyStart,EarlyFinish,LateStart,LateFinish,FreeFloat,TotalFloat,IsCritical,StatusTime,ActualDuration,ActualStart,ActualFinish,RemainingTime,Completion;' +
    '6IFCTASKTIMERECURRING:IFCTASKTIME:Recurrence;6IFCTASKTYPE:IFCTYPEPROCESS:PredefinedType,WorkMethod;' +
    '1IFCTELECOMADDRESS:IFCADDRESS:TelephoneNumbers,FacsimileNumbers,PagerNumber,ElectronicMailAddresses,WWWHomePageURL;' +
    '6IFCTELECOMADDRESS:IFCADDRESS:TelephoneNumbers,FacsimileNumbers,PagerNumber,ElectronicMailAddresses,WWWHomePageURL,MessagingIDs;' +
    '7IFCTENDON:IFCREINFORCINGELEMENT:PredefinedType,NominalDiameter,CrossSectionArea,TensionForce,PreStress,FrictionCoefficient,AnchorageSlip,MinCurvatureRadius;' +
    '1IFCTENDONANCHOR:IFCREINFORCINGELEMENT:;6IFCTENDONANCHOR:IFCREINFORCINGELEMENT:PredefinedType;' +
    '6IFCTENDONANCHORTYPE:IFCREINFORCINGELEMENTTYPE:PredefinedType;' +
    '4IFCTENDONCONDUIT:IFCREINFORCINGELEMENT:PredefinedType;' +
    '4IFCTENDONCONDUITTYPE:IFCREINFORCINGELEMENTTYPE:PredefinedType;' +
    '6IFCTENDONTYPE:IFCREINFORCINGELEMENTTYPE:PredefinedType,NominalDiameter,CrossSectionArea,SheathDiameter;' +
    '1IFCTERMINATORSYMBOL:IFCANNOTATIONSYMBOLOCCURRENCE:AnnotatedCurve;' +
    '6IFCTESSELLATEDFACESET:IFCTESSELLATEDITEM:Coordinates;' +
    '6IFCTESSELLATEDITEM:IFCGEOMETRICREPRESENTATIONITEM:;' +
    '7IFCTEXTLITERAL:IFCGEOMETRICREPRESENTATIONITEM:Literal,Placement,Path;' +
    '7IFCTEXTLITERALWITHEXTENT:IFCTEXTLITERAL:Extent,BoxAlignment;' +
    '1IFCTEXTSTYLE:IFCPRESENTATIONSTYLE:TextCharacterAppearance,TextStyle,TextFontStyle;' +
    '6IFCTEXTSTYLE:IFCPRESENTATIONSTYLE:TextCharacterAppearance,TextStyle,TextFontStyle,ModelOrDraughting;' +
    '7IFCTEXTSTYLEFONTMODEL:IFCPREDEFINEDTEXTFONT:FontFamily,FontStyle,FontVariant,FontWeight,FontSize;' +
    '1IFCTEXTSTYLEFORDEFINEDFONT::Colour,BackgroundColour;' +
    '6IFCTEXTSTYLEFORDEFINEDFONT:IFCPRESENTATIONITEM:Colour,BackgroundColour;' +
    '1IFCTEXTSTYLETEXTMODEL::TextIndent,TextAlign,TextDecoration,LetterSpacing,WordSpacing,TextTransform,LineHeight;' +
    '6IFCTEXTSTYLETEXTMODEL:IFCPRESENTATIONITEM:TextIndent,TextAlign,TextDecoration,LetterSpacing,WordSpacing,TextTransform,LineHeight;' +
    '1IFCTEXTSTYLEWITHBOXCHARACTERISTICS::BoxHeight,BoxWidth,BoxSlantAngle,BoxRotateAngle,CharacterSpacing;' +
    '1IFCTEXTURECOORDINATE::;6IFCTEXTURECOORDINATE:IFCPRESENTATIONITEM:Maps;' +
    '7IFCTEXTURECOORDINATEGENERATOR:IFCTEXTURECOORDINATE:Mode,Parameter;' +
    '4IFCTEXTURECOORDINATEINDICES::TexCoordIndex,TexCoordsOf;' +
    '4IFCTEXTURECOORDINATEINDICESWITHVOIDS:IFCTEXTURECOORDINATEINDICES:InnerTexCoordIndices;' +
    '1IFCTEXTUREMAP:IFCTEXTURECOORDINATE:TextureMaps;' +
    '6IFCTEXTUREMAP:IFCTEXTURECOORDINATE:Vertices,MappedTo;1IFCTEXTUREVERTEX::Coordinates;' +
    '6IFCTEXTUREVERTEX:IFCPRESENTATIONITEM:Coordinates;' +
    '6IFCTEXTUREVERTEXLIST:IFCPRESENTATIONITEM:TexCoordsList;' +
    '1IFCTHERMALMATERIALPROPERTIES:IFCMATERIALPROPERTIES:SpecificHeatCapacity,BoilingPoint,FreezingPoint,ThermalConductivity;' +
    '4IFCTHIRDORDERPOLYNOMIALSPIRAL:IFCSPIRAL:CubicTerm,QuadraticTerm,LinearTerm,ConstantTerm;' +
    '6IFCTIMEPERIOD::StartTime,EndTime;' +
    '7IFCTIMESERIES::Name,Description,StartTime,EndTime,TimeSeriesDataType,DataOrigin,UserDefinedDataOrigin,Unit;' +
    '1IFCTIMESERIESREFERENCERELATIONSHIP::ReferencedTimeSeries,TimeSeriesReferences;' +
    '1IFCTIMESERIESSCHEDULE:IFCCONTROL:ApplicableDates,TimeSeriesScheduleType,TimeSeries;' +
    '7IFCTIMESERIESVALUE::ListValues;7IFCTOPOLOGICALREPRESENTATIONITEM:IFCREPRESENTATIONITEM:;' +
    '7IFCTOPOLOGYREPRESENTATION:IFCSHAPEMODEL:;' +
    '6IFCTOROIDALSURFACE:IFCELEMENTARYSURFACE:MajorRadius,MinorRadius;' +
    '4IFCTRACKELEMENT:IFCBUILTELEMENT:PredefinedType;' +
    '4IFCTRACKELEMENTTYPE:IFCBUILTELEMENTTYPE:PredefinedType;' +
    '6IFCTRANSFORMER:IFCENERGYCONVERSIONDEVICE:PredefinedType;' +
    '7IFCTRANSFORMERTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;' +
    '4IFCTRANSPORTATIONDEVICE:IFCELEMENT:;4IFCTRANSPORTATIONDEVICETYPE:IFCELEMENTTYPE:;' +
    '1IFCTRANSPORTELEMENT:IFCELEMENT:OperationType,CapacityByWeight,CapacityByNumber;' +
    '2IFCTRANSPORTELEMENT:IFCELEMENT:PredefinedType;' +
    '4IFCTRANSPORTELEMENT:IFCTRANSPORTATIONDEVICE:PredefinedType;' +
    '3IFCTRANSPORTELEMENTTYPE:IFCELEMENTTYPE:PredefinedType;' +
    '4IFCTRANSPORTELEMENTTYPE:IFCTRANSPORTATIONDEVICETYPE:PredefinedType;' +
    '7IFCTRAPEZIUMPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:BottomXDim,TopXDim,YDim,TopXOffset;' +
    '6IFCTRIANGULATEDFACESET:IFCTESSELLATEDFACESET:Normals,Closed,CoordIndex,PnIndex;' +
    '4IFCTRIANGULATEDIRREGULARNETWORK:IFCTRIANGULATEDFACESET:Flags;' +
    '7IFCTRIMMEDCURVE:IFCBOUNDEDCURVE:BasisCurve,Trim1,Trim2,SenseAgreement,MasterRepresentation;' +
    '6IFCTSHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:Depth,FlangeWidth,WebThickness,FlangeThickness,FilletRadius,FlangeEdgeRadius,WebEdgeRadius,WebSlope,FlangeSlope;' +
    '1IFCTSHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:Depth,FlangeWidth,WebThickness,FlangeThickness,FilletRadius,FlangeEdgeRadius,WebEdgeRadius,WebSlope,FlangeSlope,CentreOfGravityInY;' +
    '6IFCTUBEBUNDLE:IFCENERGYCONVERSIONDEVICE:PredefinedType;' +
    '7IFCTUBEBUNDLETYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;' +
    '1IFCTWODIRECTIONREPEATFACTOR:IFCONEDIRECTIONREPEATFACTOR:SecondRepeatFactor;' +
    '7IFCTYPEOBJECT:IFCOBJECTDEFINITION:ApplicableOccurrence,HasPropertySets;' +
    '6IFCTYPEPROCESS:IFCTYPEOBJECT:Identification,LongDescription,ProcessType;' +
    '7IFCTYPEPRODUCT:IFCTYPEOBJECT:RepresentationMaps,Tag;' +
    '6IFCTYPERESOURCE:IFCTYPEOBJECT:Identification,LongDescription,ResourceType;' +
    '6IFCUNITARYCONTROLELEMENT:IFCDISTRIBUTIONCONTROLELEMENT:PredefinedType;' +
    '6IFCUNITARYCONTROLELEMENTTYPE:IFCDISTRIBUTIONCONTROLELEMENTTYPE:PredefinedType;' +
    '6IFCUNITARYEQUIPMENT:IFCENERGYCONVERSIONDEVICE:PredefinedType;' +
    '7IFCUNITARYEQUIPMENTTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;7IFCUNITASSIGNMENT::Units;' +
    '6IFCUSHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:Depth,FlangeWidth,WebThickness,FlangeThickness,FilletRadius,EdgeRadius,FlangeSlope;' +
    '1IFCUSHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:Depth,FlangeWidth,WebThickness,FlangeThickness,FilletRadius,EdgeRadius,FlangeSlope,CentreOfGravityInX;' +
    '6IFCVALVE:IFCFLOWCONTROLLER:PredefinedType;7IFCVALVETYPE:IFCFLOWCONTROLLERTYPE:PredefinedType;' +
    '7IFCVECTOR:IFCGEOMETRICREPRESENTATIONITEM:Orientation,Magnitude;' +
    '4IFCVEHICLE:IFCTRANSPORTATIONDEVICE:PredefinedType;' +
    '4IFCVEHICLETYPE:IFCTRANSPORTATIONDEVICETYPE:PredefinedType;' +
    '7IFCVERTEX:IFCTOPOLOGICALREPRESENTATIONITEM:;' +
    '1IFCVERTEXBASEDTEXTUREMAP::TextureVertices,TexturePoints;7IFCVERTEXLOOP:IFCLOOP:LoopVertex;' +
    '7IFCVERTEXPOINT:IFCVERTEX:VertexGeometry;4IFCVIBRATIONDAMPER:IFCELEMENTCOMPONENT:PredefinedType;' +
    '4IFCVIBRATIONDAMPERTYPE:IFCELEMENTCOMPONENTTYPE:PredefinedType;' +
    '6IFCVIBRATIONISOLATOR:IFCELEMENTCOMPONENT:PredefinedType;' +
    '1IFCVIBRATIONISOLATORTYPE:IFCDISCRETEACCESSORYTYPE:PredefinedType;' +
    '6IFCVIBRATIONISOLATORTYPE:IFCELEMENTCOMPONENTTYPE:PredefinedType;3IFCVIRTUALELEMENT:IFCELEMENT:;' +
    '4IFCVIRTUALELEMENT:IFCELEMENT:PredefinedType;' +
    '7IFCVIRTUALGRIDINTERSECTION::IntersectingAxes,OffsetDistances;' +
    '6IFCVOIDINGFEATURE:IFCFEATUREELEMENTSUBTRACTION:PredefinedType;1IFCWALL:IFCBUILDINGELEMENT:;' +
    '2IFCWALL:IFCBUILDINGELEMENT:PredefinedType;4IFCWALL:IFCBUILTELEMENT:PredefinedType;' +
    '2IFCWALLELEMENTEDCASE:IFCWALL:;7IFCWALLSTANDARDCASE:IFCWALL:;' +
    '3IFCWALLTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;4IFCWALLTYPE:IFCBUILTELEMENTTYPE:PredefinedType;' +
    '6IFCWASTETERMINAL:IFCFLOWTERMINAL:PredefinedType;' +
    '7IFCWASTETERMINALTYPE:IFCFLOWTERMINALTYPE:PredefinedType;' +
    '1IFCWATERPROPERTIES:IFCMATERIALPROPERTIES:IsPotable,Hardness,AlkalinityConcentration,AcidityConcentration,ImpuritiesContent,PHLevel,DissolvedSolidsContent;' +
    '4IFCWELLKNOWNTEXT::WellKnownText,CoordinateReferenceSystem;' +
    '1IFCWINDOW:IFCBUILDINGELEMENT:OverallHeight,OverallWidth;' +
    '2IFCWINDOW:IFCBUILDINGELEMENT:OverallHeight,OverallWidth,PredefinedType,PartitioningType,UserDefinedPartitioningType;' +
    '4IFCWINDOW:IFCBUILTELEMENT:OverallHeight,OverallWidth,PredefinedType,PartitioningType,UserDefinedPartitioningType;' +
    '6IFCWINDOWLININGPROPERTIES:IFCPREDEFINEDPROPERTYSET:LiningDepth,LiningThickness,TransomThickness,MullionThickness,FirstTransomOffset,SecondTransomOffset,FirstMullionOffset,SecondMullionOffset,ShapeAspectStyle,LiningOffset,LiningToPanelOffsetX,LiningToPanelOffsetY;' +
    '1IFCWINDOWLININGPROPERTIES:IFCPROPERTYSETDEFINITION:LiningDepth,LiningThickness,TransomThickness,MullionThickness,FirstTransomOffset,SecondTransomOffset,FirstMullionOffset,SecondMullionOffset,ShapeAspectStyle;' +
    '6IFCWINDOWPANELPROPERTIES:IFCPREDEFINEDPROPERTYSET:OperationType,PanelPosition,FrameDepth,FrameThickness,ShapeAspectStyle;' +
    '1IFCWINDOWPANELPROPERTIES:IFCPROPERTYSETDEFINITION:OperationType,PanelPosition,FrameDepth,FrameThickness,ShapeAspectStyle;' +
    '2IFCWINDOWSTANDARDCASE:IFCWINDOW:;' +
    '3IFCWINDOWSTYLE:IFCTYPEPRODUCT:ConstructionType,OperationType,ParameterTakesPrecedence,Sizeable;' +
    '2IFCWINDOWTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType,PartitioningType,ParameterTakesPrecedence,UserDefinedPartitioningType;' +
    '4IFCWINDOWTYPE:IFCBUILTELEMENTTYPE:PredefinedType,PartitioningType,ParameterTakesPrecedence,UserDefinedPartitioningType;' +
    '6IFCWORKCALENDAR:IFCCONTROL:WorkingTimes,ExceptionTimes,PredefinedType;' +
    '6IFCWORKCONTROL:IFCCONTROL:CreationDate,Creators,Purpose,Duration,TotalFloat,StartTime,FinishTime;' +
    '1IFCWORKCONTROL:IFCCONTROL:Identifier,CreationDate,Creators,Purpose,Duration,TotalFloat,StartTime,FinishTime,WorkControlType,UserDefinedControlType;' +
    '1IFCWORKPLAN:IFCWORKCONTROL:;6IFCWORKPLAN:IFCWORKCONTROL:PredefinedType;' +
    '1IFCWORKSCHEDULE:IFCWORKCONTROL:;6IFCWORKSCHEDULE:IFCWORKCONTROL:PredefinedType;' +
    '2IFCWORKTIME:IFCSCHEDULINGTIME:RecurrencePattern,Start,Finish;' +
    '4IFCWORKTIME:IFCSCHEDULINGTIME:RecurrencePattern,StartDate,FinishDate;1IFCZONE:IFCGROUP:;' +
    '6IFCZONE:IFCSYSTEM:LongName;' +
    '7IFCZSHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:Depth,FlangeWidth,WebThickness,FlangeThickness,FilletRadius,EdgeRadius';
  // END SCHEMA TABLES

  const tables = Object.create(null), nameTables = Object.create(null);
  const SCHEMA_BITS = { IFC2X3: 1, IFC4: 2, IFC4X3: 4 };

  /** The schema of the tables that a header's FILE_SCHEMA names: IFC2X3, IFC4, IFC4X3 or null (rules 5.4). */
  function schemaKey(header) {
    const rec = header.find((h) => upper(typeOf(h) || '') === 'FILE_SCHEMA');
    const m = rec === undefined ? null : /^[^(]*\(\('([^']*)'/.exec(rec);
    const id = m === null ? '' : upper(m[1]);
    return id.startsWith('IFC2X3') ? 'IFC2X3' : id.startsWith('IFC4X3') ? 'IFC4X3' : id === 'IFC4' ? 'IFC4' : null;
  }

  /** The set table of a schema, as Map(type -> Set(index)), or null without one (rules 5.4). */
  function setTable(key) {
    if (key === null) return null;
    if (tables[key] === undefined) {
      const t = new Map();
      for (const item of SET_TABLES[key].split(';')) {
        const [name, list] = item.split(':');
        t.set(name, new Set(list.split(',').map(Number)));
      }
      tables[key] = t;
    }
    return tables[key];
  }

  // For other schemas, the rule written by hand (rules 5.4).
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

  /** Whether attribute i of type is a membership set: in the schema's table, or by the hand rule without one. */
  function isSetAttribute(table, type, i) {
    const t = upper(type);
    if (table !== null) { const s = table.get(t); return s !== undefined && s.has(i); }
    if (t.startsWith('IFCREL')) return t !== 'IFCRELNESTS' && t !== 'IFCRELAXATION';
    if (t in SET_ATTRIBUTES) return SET_ATTRIBUTES[t] === i;
    return i === 5 && (TYPE_OBJECTS.has(t) || t.endsWith('TYPE'));
  }

  /** The names of the explicit attributes of a type in a schema, inherited ones first, or undefined (rules 9.1). */
  function namesOf(key, type) {
    let t = nameTables[key];
    if (t === undefined) {
      t = { own: new Map(), all: new Map() };
      for (const item of ATTRIBUTE_NAMES.split(';')) {
        if (((item.charCodeAt(0) - 48) & SCHEMA_BITS[key]) === 0) continue;
        const [name, parent, list] = item.slice(1).split(':');
        t.own.set(name, { parent, names: list === '' ? [] : list.split(',') });
      }
      nameTables[key] = t;
    }
    let names = t.all.get(type);
    if (names === undefined) {
      // Only types of the schema are kept, so that a file full of unknown type names leaves nothing behind.
      const e = t.own.get(type);
      const up = e === undefined ? undefined : e.parent === '' ? [] : namesOf(key, e.parent);
      if (up === undefined) return undefined;
      names = up.concat(e.names);
      t.all.set(type, names);
    }
    return names;
  }

  // The attributes of the header records, as ISO 10303-21 names them.
  const HEADER_NAMES = Object.assign(Object.create(null), {
    FILE_DESCRIPTION: ['description', 'implementation_level'],
    FILE_NAME: ['name', 'time_stamp', 'author', 'organization', 'preprocessor_version', 'originating_system',
      'authorization'],
    FILE_SCHEMA: ['schema_identifiers']
  });

  /** The name of attribute i of a type: by ISO 10303-21 in the header, by the schema in the data, or null (rules 9.1). */
  function attributeName(key, section, type, i) {
    if (type === null || i === null) return null;
    const t = upper(type);
    const names = section === 'header' ? HEADER_NAMES[t] : key === null ? undefined : namesOf(key, t);
    return names !== undefined && i < names.length ? names[i] : null;
  }

  /** Merges three versions of a set of references, or returns null when one of them is not such a set (rules 5.4). */
  function mergeSet(b, o, t) {
    const bl = refList(b), ol = refList(o), tl = refList(t);
    if (bl === null || ol === null || tl === null) return null;
    const bs = new Set(bl), os = new Set(ol), ts = new Set(tl), seen = new Set(), out = [];
    for (const x of bl) if (os.has(x) && ts.has(x) && !seen.has(x)) { seen.add(x); out.push(x); }
    for (const x of ol) if (!bs.has(x) && !seen.has(x)) { seen.add(x); out.push(x); }
    for (const x of tl) if (!bs.has(x) && !seen.has(x)) { seen.add(x); out.push(x); }
    out.sort(); // as text (rules 5.4); references are ASCII, so the default order is the order of rules 1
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

  /**
   * Compares two texts code point by code point, which is how their bytes in UTF-8 compare (rules 1). The operators
   * < and > compare the UTF-16 code units of a string instead, and so put the characters above U+FFFF, which are
   * written as two units from U+D800 to U+DFFF, before U+E000 to U+FFFF.
   */
  function compareText(a, b) {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
      const x = a.charCodeAt(i), y = b.charCodeAt(i);
      if (x === y) continue;
      if (x >= 0xD800 && y >= 0xD800 && (x <= 0xDFFF) !== (y <= 0xDFFF)) return x <= 0xDFFF ? 1 : -1;
      return x - y;
    }
    return a.length - b.length;
  }

  function compareConflicts(a, c) {
    if (a.section !== c.section) return a.section === 'header' ? -1 : 1;
    if (a.id !== c.id) return typeof a.id === 'number' ? a.id - c.id : compareText(a.id, c.id);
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
    if (x && x.store && Array.isArray(x.header)) return x;
    if (x && Object.prototype.toString.call(x.entities) === '[object Map]' && Array.isArray(x.header)) return fromMap(x);
    throw new TypeError(name + ': expected STEP text or a parsed model');
  }

  // ------------------------------------------------------------------------------------------------ output

  /** Collects output in chunks of about 1 MB; long slices of a source are kept as chunks of their own. */
  function createWriter(eol) {
    const chunks = [], sep = ';' + eol;
    let parts = [], len = 0;
    const flush = () => { if (parts.length > 0) { chunks.push(parts.join('')); parts = []; len = 0; } };
    return {
      line(s) { parts.push(s, eol); len += s.length + 2; if (len >= CHUNK) flush(); },
      entity(id, rec) { parts.push('#', id, '=', rec, sep); len += rec.length + 12; if (len >= CHUNK) flush(); },
      raw(s) {
        if (s.length >= CHUNK) { flush(); chunks.push(s); return; }
        parts.push(s); len += s.length;
        if (len >= CHUNK) flush();
      },
      end() { flush(); return chunks; }
    };
  }

  function digitCount(id) { let d = 1; while (id >= 10) { id = Math.floor(id / 10); d++; } return d; }

  /**
   * Writes the header, then base's entities in ascending id order with `decision(i)` and `record(i, id)`, interleaved
   * with the added entities `adds` (sorted by id), then the trailer (rules 10).
   */
  function writeFile(header, dataParams, eol, S, decision, record, adds, addRecord) {
    const w = createWriter(eol);
    w.line('ISO-10303-21;');
    w.line('HEADER;');
    for (const h of header) w.line(h + ';');
    w.line('ENDSEC;');
    w.line('DATA' + (dataParams || '') + ';');
    const spans = S.eol === eol, flags = S.flags, ends = S.ends;
    let first = -1, last = -1, srcNo = -1, a = 0;
    const flushSpan = () => {
      if (first < 0) return;
      const text = S.srcs[srcNo], start = S.starts[first] - 2 - digitCount(S.ids[first]);
      w.raw(text.slice(start, ends[last] + 1 + eol.length));
      first = -1;
    };
    const emit = (i, id) => {
      while (a < adds.length && adds[a].id < id) { flushSpan(); w.entity(adds[a].id, addRecord(adds[a])); a++; }
      const d = decision(i);
      if (d === DELETED || d === EXCLUDED) return;
      if (d === BASE && spans && (flags[i] & CLEAN) !== 0) {
        const k = S.src === null ? 0 : S.src[i];
        if (first >= 0 && i === last + 1 && k === srcNo) { last = i; return; }
        flushSpan();
        first = last = i; srcNo = k;
        return;
      }
      flushSpan();
      w.entity(id, record(i, id, d));
    };
    if (S.table !== null) {
      const table = S.table;
      for (let id = 0; id < table.length; id++) { const i = table[id]; if (i >= 0) emit(i, id); }
    } else {
      for (let k = 0; k < S.count; k++) { const i = S.perm === null ? k : S.perm[k]; if (!hidden(S, i)) emit(i, S.ids[i]); }
    }
    flushSpan();
    for (; a < adds.length; a++) w.entity(adds[a].id, addRecord(adds[a]));
    w.line('ENDSEC;');
    w.line('END-ISO-10303-21;');
    return w.end();
  }

  /**
   * Writes a model as STEP text in canonical form, entities in ascending id order (rules 10).
   * @param {Model} model
   * @param {{chunks?: boolean}} [options] chunks: return an array of strings instead of one string
   * @returns {string|string[]}
   */
  function serialize(model, options) {
    const m = model.store ? model : fromMap(model);
    const S = m.store;
    const chunks = writeFile(m.header, m.dataParams, m.eol || S.eol, S, () => BASE, (i) => recAt(S, i), [], null);
    return options && options.chunks ? chunks : chunks.join('');
  }

  // ------------------------------------------------------------------------------------------------ merge

  /**
   * Three-way merge of base, ours and theirs (rules 3-10).
   * @param {string|Model} baseIn
   * @param {string|Model} oursIn
   * @param {string|Model} theirsIn
   * @param {{renumber?: 'ours'|'theirs', setMerge?: boolean, resolveOwnerHistory?: boolean, partial?: boolean,
   *   idFloor?: number, chunks?: boolean}} [options] idFloor: new ids are given out above this id (rules 4.2);
   *   chunks: return the output as `chunks`, an array of strings (for a Blob or a stream), and `text` as null
   * @returns {{ok: boolean, text: string|null, chunks?: string[]|null, conflicts: Conflict[], resolved: Conflict[],
   *   renumbered: number[][], stats: object}} renumbered: the pairs [old id, new id], in ascending order
   */
  function merge(baseIn, oursIn, theirsIn, options) {
    const opt = options || {};
    if (opt.idFloor > MAX_ID) throw new RangeError('idFloor must be at most ' + MAX_ID);
    const t0 = now();
    const B = asModel(baseIn, 'base'), O = asModel(oursIn, 'ours'), T = asModel(theirsIn, 'theirs');
    const t1 = now();
    const setMerge = opt.setMerge !== false, partial = opt.partial === true, renumberOurs = opt.renumber !== 'theirs';
    const resolveOwnerHistory = opt.resolveOwnerHistory !== false;
    const schema = schemaKey(B.header), table = setTable(schema);
    const nameOf = (section, type, i) => attributeName(schema, section, type, i);
    const idFloor = opt.idFloor > 0 ? Math.floor(opt.idFloor) : 0;
    const topIn = Math.max(B.store.maxId, O.store.maxId, T.store.maxId);
    const counted = (S) => ({ entities: S.count, added: 0, changed: 0, deleted: 0 });

    // A merge that stops at whole-file conflicts (rules 9.5): no text, and nothing renumbered or merged.
    const fileResult = (list, sides) => {
      list.sort(compareConflicts);
      const r = { ok: false, text: null, conflicts: list, resolved: [], renumbered: [],
        stats: { base: { entities: B.store.count }, ours: sides.ours, theirs: sides.theirs, renumbered: 0,
          renumberedSide: null, merged: { entities: 0 }, maxId: topIn, attributeMerges: 0, setMerges: 0,
          conflicts: list.length, resolved: 0, ms: { parse: Math.round(t1 - t0), merge: Math.round(now() - t1), serialize: 0 } } };
      if (opt.chunks) r.chunks = null;
      return r;
    };
    const fileConflict = (section, why, onOurs) => ({ kind: 'file', section, id: null, entity: null, attribute: null,
      attributeName: null, ref: null, base: null, ours: onOurs ? why : null, theirs: onOurs ? null : why, deletedBy: null, duplicateIfKept: null });

    // A side whose FILE_SCHEMA differs from base's holds data of another schema (rules 8, 9.5).
    const schemaOf = (m) => m.header.find((h) => upper(typeOf(h) || '') === 'FILE_SCHEMA') || null;
    const schemas = [];
    if (schemaOf(O) !== schemaOf(B)) schemas.push(fileConflict('header', 'schema', true));
    if (schemaOf(T) !== schemaOf(B)) schemas.push(fileConflict('header', 'schema', false));
    if (schemas.length > 0) return fileResult(schemas, { ours: counted(O.store), theirs: counted(T.store) });

    // Guards for STEP ids are taken out of the merge; the highest one is written back where it is needed (rules 4.4).
    const gB = guardsOf(B.store), gO = guardsOf(O.store), gT = guardsOf(T.store);
    const SB = hideGuards(B.store, gB), SO = hideGuards(O.store, gO), ST = hideGuards(T.store, gT);
    let guardFloor = 0;
    for (const g of gB.concat(gO, gT)) guardFloor = Math.max(guardFloor, g.id, g.value);
    const SR = renumberOurs ? SO : ST, SK = renumberOurs ? ST : SO;
    const conflicts = [], conflictIds = new Set(), resolved = [], conflictRecords = [];
    const counts = { attributeMerges: 0, setMerges: 0 };
    // Whether v is $ or a reference to an IFCOWNERHISTORY in store S (rules 5.5).
    const ownerRef = (S, v) => {
      if (v === '$') return true;
      if (!isRef(v)) return false;
      const j = indexOf(S, Number(v.slice(1)));
      return j >= 0 && upper(typeOf(recAt(S, j)) || '') === 'IFCOWNERHISTORY';
    };
    const side = { ours: { entities: SO.count, added: 0, changed: 0, deleted: 0 },
      theirs: { entities: ST.count, added: 0, changed: 0, deleted: 0 } };
    const oRec = (id) => { const j = indexOf(SO, id); return j < 0 ? undefined : recAt(SO, j); };
    const tRec = (id) => { const j = indexOf(ST, id); return j < 0 ? undefined : recAt(ST, j); };

    function addConflict(c) {
      conflicts.push(c);
      if (c.section === 'data') conflictIds.add(c.id);
    }

    function mergeAttributes(section, id, b, o, t, oRaw, tRaw) {
      const bs = splitRecord(b), os = splitRecord(o), ts = splitRecord(t);
      // Both sides changed the record, and one of them alone gave it another GlobalId: another instance (rules 5.2).
      const otherGid = () => section === 'data' && bs.attrs.length > 0 && GLOBAL_ID.test(bs.attrs[0]) &&
        (os.attrs[0] !== bs.attrs[0]) !== (ts.attrs[0] !== bs.attrs[0]);
      if (bs === null || os === null || ts === null || bs.type !== os.type || bs.type !== ts.type ||
        bs.attrs.length !== os.attrs.length || bs.attrs.length !== ts.attrs.length || otherGid()) {
        addConflict({ kind: 'entity', section, id, entity: typeOf(b), attribute: null, attributeName: null, ref: null,
          base: b, ours: oRaw, theirs: tRaw, deletedBy: null, duplicateIfKept: null });
        return partial ? b : null;
      }
      const n = bs.attrs.length, attrs = new Array(n);
      let conflict = false, oAttrs = null, tAttrs = null;
      for (let i = 0; i < n; i++) {
        const bi = bs.attrs[i], oi = os.attrs[i], ti = ts.attrs[i];
        if (oi === bi || oi === ti) { attrs[i] = ti; continue; }
        if (ti === bi) { attrs[i] = oi; continue; }
        if (section === 'data' && setMerge && isSetAttribute(table, bs.type, i)) {
          const v = mergeSet(bi, oi, ti);
          if (v !== null) { attrs[i] = v; counts.setMerges++; continue; }
        }
        if (section === 'header' && bs.type === 'FILE_NAME' && i === 1) { attrs[i] = compareText(oi, ti) > 0 ? oi : ti; continue; }
        if (oAttrs === null) {
          oAttrs = oRaw === o ? os.attrs : splitRecord(oRaw).attrs;
          tAttrs = tRaw === t ? ts.attrs : splitRecord(tRaw).attrs;
        }
        if (section === 'data' && resolveOwnerHistory && (upper(bs.type) === 'IFCOWNERHISTORY' ||
          (ownerRef(SB, bi) && ownerRef(SO, oAttrs[i]) && ownerRef(ST, tAttrs[i])))) {
          // Owner history: the side that keeps its ids wins (rules 5.5).
          attrs[i] = renumberOurs ? ti : oi;
          resolved.push({ kind: 'owner-history', section, id, entity: bs.type, attribute: i,
            attributeName: nameOf(section, bs.type, i), ref: null, base: bi, ours: oAttrs[i], theirs: tAttrs[i],
            deletedBy: null, duplicateIfKept: null, chosen: renumberOurs ? 'theirs' : 'ours' });
          continue;
        }
        addConflict({ kind: 'attribute', section, id, entity: bs.type, attribute: i, attributeName: nameOf(section, bs.type, i),
          ref: null, base: bi, ours: oAttrs[i], theirs: tAttrs[i], deletedBy: null, duplicateIfKept: null });
        conflict = true;
        attrs[i] = bi;
      }
      if (conflict && !partial) return null;
      if (!conflict) counts.attributeMerges++;
      return bs.type + '(' + attrs.join(',') + ')';
    }

    // 1. Additions, collisions and renumbering (rules 4).
    const addedO = [], addedT = [];
    for (let j = 0; j < SO.count; j++) if (!hidden(SO, j) && indexOf(SB, SO.ids[j]) < 0) addedO.push(j);
    for (let j = 0; j < ST.count; j++) if (!hidden(ST, j) && indexOf(SB, ST.ids[j]) < 0) addedT.push(j);
    side.ours.added = addedO.length;
    side.theirs.added = addedT.length;
    // An id both sides added with the same record is one shared addition; a collision is an id both added differently.
    const addedR = renumberOurs ? addedO : addedT, addedK = renumberOurs ? addedT : addedO;
    let collision = false, ownR = 0, ownK = 0;
    for (const j of addedR) {
      const id = SR.ids[j], k = indexOf(SK, id);
      if (k < 0) ownR++;
      else if (recAt(SK, k) !== recAt(SR, j)) collision = true;
    }
    for (const j of addedK) if (indexOf(SR, SK.ids[j]) < 0) ownK++;
    let map = null, topId = Math.max(SB.maxId, SO.maxId, ST.maxId);
    if (collision || (ownR > 0 && ownK > 0)) {
      // With a collision every addition of the renumbered side moves; otherwise all but the shared ones (rules 4.2).
      map = new Map();
      const ids = Float64Array.from(addedR.filter((j) => collision || indexOf(SK, SR.ids[j]) < 0), (j) => SR.ids[j]).sort();
      let next = Math.max(SB.maxId, SK.maxId, idFloor, guardFloor) + 1;
      if (next - 1 + ids.length > MAX_ID) throw new RangeError('New ids would have more than 15 digits');
      for (const id of ids) map.set(id, next++);
      topId = Math.max(topId, next - 1);
    }
    const moved = (id) => map !== null && map.has(id);

    // 2. Records present in base (rules 5 and 6): one decision per base entity.
    const nB = SB.count, decision = new Uint8Array(nB), strings = new Map(), touched = [];
    // Which side alone an output record comes from (1 ours, 2 theirs), for duplicated GlobalIds (rules 9.6).
    const origin = new Map();
    // GlobalIds that a side no longer has where base has them, and has where base has none or another (rules 9.5).
    const lost = [new Map(), new Map()], got = [new Map(), new Map()];
    const track = (n, id, b, r) => {
      const gb = gidOf(b), gr = r === undefined ? null : gidOf(r);
      if (gb === gr) return;
      if (gb !== null) lost[n].set(gb, id);
      if (gr !== null) got[n].set(gr, id);
    };
    let deletions = 0, kept = 0;
    for (let i = 0; i < nB; i++) {
      if (hidden(SB, i)) { decision[i] = EXCLUDED; continue; }
      const id = SB.ids[i], b = recAt(SB, i);
      const oRaw = oRec(id), tRaw = tRec(id);
      const oc = oRaw !== undefined && oRaw !== b, tc = tRaw !== undefined && tRaw !== b;
      if (oRaw === undefined) side.ours.deleted++; else if (oc) side.ours.changed++;
      if (tRaw === undefined) side.theirs.deleted++; else if (tc) side.theirs.changed++;
      if (!oc && !tc && oRaw !== undefined && tRaw !== undefined) { kept++; continue; } // decision BASE
      if (oRaw === undefined || oc) track(0, id, b, oRaw);
      if (tRaw === undefined || tc) track(1, id, b, tRaw);
      let o = oRaw, t = tRaw, oNew = false, tNew = false;
      if (map !== null) {
        if (renumberOurs) { if (oc) { o = rewriteRefs(o, map); oNew = rewrote; } }
        else if (tc) { t = rewriteRefs(t, map); tNew = rewrote; }
      }
      if (o === undefined || t === undefined) {
        if (o === undefined && t === undefined) { decision[i] = DELETED; deletions++; continue; }
        if (!(o === undefined ? tc : oc)) { decision[i] = DELETED; deletions++; continue; }
        addConflict({ kind: 'delete-modify', section: 'data', id, entity: typeOf(b), attribute: null, attributeName: null,
          ref: null, base: b, ours: oRaw === undefined ? null : oRaw, theirs: tRaw === undefined ? null : tRaw,
          deletedBy: oRaw === undefined ? 'ours' : 'theirs', duplicateIfKept: null });
        conflictRecords.push({ id, b, o: oRaw === undefined ? null : oRaw, t: tRaw === undefined ? null : tRaw });
        decision[i] = partial ? BASE : EXCLUDED;
        if (partial) { kept++; touched.push(i); }
        continue;
      }
      kept++;
      touched.push(i);
      // A change made on one side only that gives the record another GlobalId, or another class without a GlobalId,
      // reads as another instance on the same id, given after a deletion: a conflict (rules 5.1).
      const one = !oc ? tRaw : !tc ? oRaw : null;
      if (one !== null && reborn(b, one)) {
        addConflict({ kind: 'entity', section: 'data', id, entity: typeOf(b), attribute: null, attributeName: null,
          ref: null, base: b, ours: oRaw, theirs: tRaw, deletedBy: null, duplicateIfKept: null });
        conflictRecords.push({ id, b, o: oRaw, t: tRaw });
        if (partial) decision[i] = BASE; else { decision[i] = EXCLUDED; kept--; touched.pop(); }
        continue;
      }
      if (!oc) {
        if (tNew) { strings.set(i, t); decision[i] = STRING; } else decision[i] = THEIRS;
        origin.set(i, 2);
        continue;
      }
      if (!tc || o === t) {
        if (oNew) { strings.set(i, o); decision[i] = STRING; } else decision[i] = OURS;
        if (!tc) origin.set(i, 1);
        continue;
      }
      const before = conflicts.length;
      const m = mergeAttributes('data', id, b, o, t, oRaw, tRaw);
      if (conflicts.length > before) conflictRecords.push({ id, b, o: oRaw, t: tRaw });
      if (m === null) { decision[i] = EXCLUDED; kept--; touched.pop(); } else { strings.set(i, m); decision[i] = STRING; }
    }

    // A side on which most GlobalIds that it shares with base sit at other ids is no edit in place of base: one
    // conflict on the whole file, and nothing else is merged (rules 9.5).
    let rooted = -1;
    const rewritten = [];
    for (const n of [0, 1]) {
      const S = n === 0 ? SO : ST;
      for (const j of n === 0 ? addedO : addedT) { const g = gidOf(recAt(S, j)); if (g !== null) got[n].set(g, S.ids[j]); }
      let away = 0;
      for (const g of got[n].keys()) if (lost[n].has(g)) away++;
      if (away === 0) continue;
      if (rooted < 0) { rooted = 0; for (let i = 0; i < nB; i++) if (!hidden(SB, i) && gidOf(recAt(SB, i)) !== null) rooted++; }
      if (away * 2 > rooted - lost[n].size + away) rewritten.push(fileConflict('data', 'rewritten', n === 0));
    }
    if (rewritten.length > 0) return fileResult(rewritten, side);

    const baseRecord = (i, id, d) => {
      if (d === STRING) return strings.get(i);
      if (d === OURS) return oRec(id);
      if (d === THEIRS) return tRec(id);
      return recAt(SB, i);
    };

    // 3. Added records (rules 4), sorted by their output id.
    const adds = [];
    for (const j of addedR) {
      const id = SR.ids[j];
      adds.push({ id: moved(id) ? map.get(id) : id, store: SR, j, rewrite: map !== null });
    }
    for (const j of addedK) {
      const id = SK.ids[j];
      if (moved(id) || indexOf(SR, id) < 0) adds.push({ id, store: SK, j, rewrite: false });
      // otherwise a shared addition, written once from the renumbered side's copy
    }
    adds.sort((x, y) => x.id - y.id);
    const shared = (id) => !moved(id) && indexOf(SO, id) >= 0 && indexOf(ST, id) >= 0;
    const addRecord = (x) => (x.rewrite ? rewriteRefs(recAt(x.store, x.j), map) : recAt(x.store, x.j));

    // 4. References to deleted entities, in records that a side added or changed (rules 7).
    if (deletions > 0) {
      const seen = new Set();
      const check = (id, rec, report) => forEachRef(rec, (ref, attr) => {
        const j = indexOf(SB, ref);
        if (j < 0 || decision[j] !== DELETED || conflictIds.has(ref)) return;
        const key = id + ' ' + attr + ' ' + ref;
        if (seen.has(key)) return;
        seen.add(key);
        const v = report();
        const byOurs = indexOf(SO, ref) < 0, byTheirs = indexOf(ST, ref) < 0;
        conflicts.push({ kind: 'reference-to-deleted', section: 'data', id: v.id, entity: typeOf(rec), attribute: attr,
          attributeName: nameOf('data', typeOf(rec), attr), ref, base: attrOf(v.b, attr), ours: attrOf(v.o, attr), theirs: attrOf(v.t, attr),
          deletedBy: byOurs && byTheirs ? 'both' : byOurs ? 'ours' : 'theirs', duplicateIfKept: null });
      });
      for (const i of touched) {
        const id = SB.ids[i];
        if (conflictIds.has(id)) continue;
        check(id, baseRecord(i, id, decision[i]), () => ({ id, b: recAt(SB, i), o: oRec(id) || null, t: tRec(id) || null }));
      }
      // Records in conflict: each side's own version (rules 7).
      for (const c of conflictRecords) {
        for (const rec of [c.o, c.t]) if (rec !== null) check(c.id, rec, () => ({ id: c.id, b: c.b, o: c.o, t: c.t }));
      }
      for (const x of adds) {
        check(x.id, addRecord(x), () => {
          const orig = x.store.ids[x.j], rec = recAt(x.store, x.j), both = shared(orig);
          if (x.store === SO) return { id: orig, b: null, o: rec, t: both ? tRec(orig) : null };
          return { id: orig, b: null, o: both ? oRec(orig) : null, t: rec };
        });
      }
    }

    // A GlobalId that a record from one side and a record from the other side both have in the result (rules 9.6).
    // Records that both files have, or that a side's file already held twice, are left alone: they were not made
    // by the merge. So is a changed record that had the GlobalId in base: the other side kept it, so that side's
    // file held both records.
    const bySide = [new Map(), new Map()];
    const note = (n, id, rec, g) => {
      const list = bySide[n].get(g);
      if (list === undefined) bySide[n].set(g, [[id, rec]]); else list.push([id, rec]);
    };
    for (const [i, n] of origin) {
      const id = SB.ids[i], rec = n === 1 ? oRec(id) : tRec(id), g = gidOf(rec);
      if (g !== null && g !== gidOf(recAt(SB, i))) note(n - 1, id, rec, g);
    }
    for (const x of adds) {
      const orig = x.store.ids[x.j];
      if (x.store === SR && !moved(orig) && indexOf(SK, orig) >= 0) continue; // shared: in both files
      const rec = recAt(x.store, x.j), g = gidOf(rec);
      if (g !== null) note(x.store === SO ? 0 : 1, orig, rec, g);
    }
    const twins = [];
    for (const [g, os] of bySide[0]) {
      const ts = bySide[1].get(g);
      if (ts !== undefined) for (const [oid, orec] of os) for (const [tid, trec] of ts) twins.push({ oid, tid, orec, trec });
    }
    twins.sort((p, q) => Math.max(p.oid, p.tid) - Math.max(q.oid, q.tid) || Math.min(p.oid, p.tid) - Math.min(q.oid, q.tid) ||
      p.oid - q.oid);
    for (const p of twins) {
      conflicts.push({ kind: 'duplicate-globalid', section: 'data', id: Math.max(p.oid, p.tid), entity: null, attribute: 0,
        attributeName: null, ref: Math.min(p.oid, p.tid), base: null, ours: p.orec, theirs: p.trec, deletedBy: null, duplicateIfKept: null });
    }
    // A changed record in a delete-modify conflict is not in the result. The records of the deleting side that would
    // share its GlobalId if it were kept are named, as 9.6 would count them (rules 9.1).
    for (const c of conflicts) {
      if (c.kind !== 'delete-modify' || c.section !== 'data') continue;
      const g = gidOf(c.ours === null ? c.theirs : c.ours), list = g === null ? undefined : bySide[c.deletedBy === 'ours' ? 0 : 1].get(g);
      if (list !== undefined) {
        c.duplicateIfKept = list.map(([id]) => ({ id, side: c.deletedBy, globalId: g.slice(1, -1) })).sort((x, y) => x.id - y.id);
      }
    }

    // 5. Header (rules 8).
    const hb = keyed(B.header), ho = keyed(O.header), ht = keyed(T.header);
    const header = [];
    for (const key of hb.keys) {
      const b = hb.map.get(key), o = ho.map.get(key), t = ht.map.get(key);
      const oc = o !== undefined && o !== b, tc = t !== undefined && t !== b;
      if (o === undefined || t === undefined) {
        if (o === undefined && t === undefined) continue;
        if (!(o === undefined ? tc : oc)) continue;
        addConflict({ kind: 'delete-modify', section: 'header', id: key, entity: typeOf(b), attribute: null,
          attributeName: null, ref: null, base: b, ours: o === undefined ? null : o, theirs: t === undefined ? null : t, deletedBy: o === undefined ? 'ours' : 'theirs', duplicateIfKept: null });
        if (partial) header.push(b);
        continue;
      }
      const r = !oc ? t : !tc || o === t ? o : mergeAttributes('header', key, b, o, t, o, t);
      if (r !== null) header.push(r);
    }
    const addedKeys = [];
    for (const key of ho.keys) if (!hb.map.has(key)) addedKeys.push(key);
    for (const key of ht.keys) if (!hb.map.has(key) && !ho.map.has(key)) addedKeys.push(key);
    addedKeys.sort(compareText);
    for (const key of addedKeys) {
      const o = ho.map.get(key), t = ht.map.get(key);
      if (o !== undefined && t !== undefined && o !== t) {
        addConflict({ kind: 'entity', section: 'header', id: key, entity: typeOf(o), attribute: null, attributeName: null,
          ref: null, base: null, ours: o, theirs: t, deletedBy: null, duplicateIfKept: null });
        continue;
      }
      header.push(o !== undefined ? o : t);
    }

    // 6. Partial output: deleted entities that conflicts still refer to are restored from base (rules 9.3).
    if (partial && conflicts.length > 0) {
      const work = [];
      const restore = (ref) => {
        const j = indexOf(SB, ref);
        if (j >= 0 && decision[j] === DELETED) { decision[j] = BASE; kept++; work.push(recAt(SB, j)); }
      };
      for (const id of conflictIds) {
        const i = indexOf(SB, id);
        if (i >= 0) forEachRef(baseRecord(i, id, decision[i]), restore);
      }
      for (const c of conflicts) if (c.kind === 'reference-to-deleted') restore(c.ref);
      while (work.length > 0) forEachRef(work.pop(), restore);
    }

    // 7. The highest guard is written, unchanged and at its id, when the result's other records stay below what it
    //    protects (rules 4.4).
    let best = null;
    for (const [list, S] of [[gB, B.store], [gO, O.store], [gT, T.store]]) {
      for (const g of list) {
        const a = Math.max(g.id, g.value), z = best === null ? -1 : Math.max(best.id, best.value);
        if (best === null || a > z || (a === z && (g.id > best.id || (g.id === best.id && (g.value > best.value ||
          (g.value === best.value && compareText(recAt(S, g.i), recAt(best.S, best.i)) > 0)))))) best = { id: g.id, value: g.value, i: g.i, S };
      }
    }
    if (best !== null) {
      const keptAt = (i) => i >= 0 && decision[i] !== DELETED && decision[i] !== EXCLUDED;
      let top = adds.length > 0 ? adds[adds.length - 1].id : 0;
      if (SB.table !== null) {
        for (let id = SB.table.length - 1; id > top; id--) if (keptAt(SB.table[id])) { top = id; break; }
      } else {
        for (let k = SB.count - 1; k >= 0; k--) {
          const i = SB.perm === null ? k : SB.perm[k];
          if (SB.ids[i] <= top) break;
          if (!hidden(SB, i) && keptAt(i)) { top = SB.ids[i]; break; }
        }
      }
      const taken = keptAt(indexOf(SB, best.id)) || adds.some((x) => x.id === best.id);
      if (top < Math.max(best.value, best.id) && !taken) {
        adds.push({ id: best.id, store: best.S, j: best.i, rewrite: false });
        adds.sort((x, y) => x.id - y.id);
      }
    }

    conflicts.sort(compareConflicts);
    resolved.sort(compareConflicts);
    const t2 = now();
    const ok = conflicts.length === 0;
    let chunks = null;
    if (ok || partial) {
      chunks = writeFile(header, B.dataParams, B.eol, SB, (i) => decision[i], baseRecord, adds, addRecord);
    }
    const text = chunks === null || opt.chunks ? null : chunks.join('');
    const t3 = now();
    const result = {
      ok, text, conflicts, resolved, renumbered: map === null ? [] : Array.from(map),
      stats: {
        base: { entities: nB }, ours: side.ours, theirs: side.theirs,
        renumbered: map === null ? 0 : map.size, renumberedSide: map === null ? null : (renumberOurs ? 'ours' : 'theirs'),
        merged: { entities: kept + adds.length }, maxId: topId, attributeMerges: counts.attributeMerges, setMerges: counts.setMerges,
        conflicts: conflicts.length, resolved: resolved.length,
        ms: { parse: Math.round(t1 - t0), merge: Math.round(t2 - t1), serialize: Math.round(t3 - t2) }
      }
    };
    if (opt.chunks) result.chunks = chunks;
    return result;
  }

  root.IfcMerge = Object.freeze({ version: VERSION, parse, createParser, merge, serialize, splitRecord });
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
