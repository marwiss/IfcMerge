/*
 * IFC Three-Way Merge: a simple three-way merge of IFC STEP data (ISO 10303-21), entity instance by entity instance.
 *
 * A classic script: no modules, no imports, no DOM. It runs in a browser page, in a Web Worker (importScripts) and in
 * Node's vm module, and defines one global, Ifc3Way, with parse, createParser, merge, align and serialize.
 * The rules it implements are written down in docs/rules.md; section numbers in the comments refer to that file.
 * The method follows the ifcmerge whitepaper (see README.md); no code was taken from ifcmerge.
 *
 * Memory layout: a parsed model keeps the source text and, per entity, only typed-array entries (id, record offsets,
 * flags). Records are sliced from the source when compared, attributes are split only where both sides changed a
 * record, and the output is written in chunks, copying runs of unchanged lines from base as whole slices.
 */
(function (root) {
  'use strict';

  const VERSION = '0.8.0';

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
    e.code = 'IFC3WAY_PARSE';
    e.line = line;
    return e;
  }

  /** @returns {RangeError} an id beyond the range of rules 2.5 and 4.2, with the code IFC3WAY_RANGE. */
  function idRangeError(message) {
    const e = new RangeError(message);
    e.code = 'IFC3WAY_RANGE';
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
      if (!(Number.isInteger(id) && id >= 0 && id <= MAX_ID)) throw idRangeError('Entity ids must be whole numbers from 0 to ' + MAX_ID);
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
   * A push parser: feed the file in chunks of any size with push(text), or as bytes (Uint8Array), then call end()
   * for the model. Bytes are read at the end, by the encoding of options.encoding or the one decided (rules 2.6).
   * @param {{encoding?: string}} [options]
   * @returns {{push: function(string|Uint8Array): void, end: function(): Model}}
   */
  function createParser(options) {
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

    // Bytes are collected and read at the end, when their encoding can be decided (rules 2.6).
    const bytes = [];
    let nonAscii = false;
    function push(chunk) {
      if (ArrayBuffer.isView(chunk)) {
        if (started) throw new TypeError('createParser: push either strings or bytes');
        bytes.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        return;
      }
      if (bytes.length > 0) throw new TypeError('createParser: push either strings or bytes');
      if (!nonAscii && NON_ASCII.test(chunk)) nonAscii = true;
      pushText(chunk);
    }

    function pushText(chunk) {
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
      let info = null;
      const fromBytes = bytes.length > 0;
      if (fromBytes) {
        let all = bytes[0];
        if (bytes.length > 1) {
          all = new Uint8Array(bytes.reduce((n, b) => n + b.length, 0));
          let at = 0;
          for (const b of bytes) { all.set(b, at); at += b.length; }
        }
        bytes.length = 0;
        const r = readBytes(all, options && options.encoding);
        info = r.info;
        pushText(r.text);
      }
      if (info === null) info = { encoding: nonAscii ? 'utf-8' : 'ascii', certain: true, mixed: false, replaced: 0 };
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
      return { header, dataParams, eol: S.eol, maxId, store: S, entities: entityView(S), encoding: info,
        bytes: fromBytes };
    }

    return { push, end };
  }

  /**
   * Parses a STEP file, given as a string or as bytes, into a model (rules 2).
   * @param {string|Uint8Array} input
   * @param {{encoding?: string}} [options] encoding: the encoding of bytes, instead of the one decided (rules 2.6)
   * @returns {Model} {header: string[], dataParams, eol, maxId, store, entities}; `entities` is a read-only Map-like
   *   view (get, has, size, keys, values, entries, forEach) from id to canonical record.
   */
  function parse(input, options) {
    const p = createParser(options);
    p.push(input);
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

  // The single-byte encodings, their alphabets and the data of Unicode NFC (rules 2.6 to 2.8).
  // BEGIN TEXT TABLES
  // Generated by tools/text_tables.py; do not edit by hand. TEXT_CODEPAGES holds, per encoding, the
  // code points of bytes 0x80 to 0xFF in hex, "-" where the encoding does not define the byte, from
  // Python's codecs; TEXT_CHARS the class of each such character (docs/rules.md 2.7); TEXT_ALPHABETS
  // the alphabets of appendix A; NFC_DECOMPOSITIONS and NFC_CLASSES the canonical decompositions
  // ("+" for a primary composite) and combining classes of Unicode 16.0.0 (docs/rules.md 2.8).
  // The Unicode data is derived from the Unicode Character Database, Copyright (c) 1991-2024
  // Unicode, Inc., distributed under the Unicode License v3 (https://www.unicode.org/license.txt).
  const TEXT_CANDIDATES = [
    'windows-1252', 'windows-1250', 'windows-1257', 'windows-1254', 'windows-1251',
    'koi8-r', 'windows-1253', 'iso-8859-2', 'iso-8859-5', 'iso-8859-7',
  ];
  const TEXT_CODEPAGES = {
    'windows-1252': '20ac - 201a 192 201e 2026 2020 2021 2c6 2030 160 2039 152 - 17d - - 2018 2019 201c 201d 2022 201' +
      '3 2014 2dc 2122 161 203a 153 - 17e 178 a0 a1 a2 a3 a4 a5 a6 a7 a8 a9 aa ab ac ad ae af b0 b1 b2 ' +
      'b3 b4 b5 b6 b7 b8 b9 ba bb bc bd be bf c0 c1 c2 c3 c4 c5 c6 c7 c8 c9 ca cb cc cd ce cf d0 d1 d2 ' +
      'd3 d4 d5 d6 d7 d8 d9 da db dc dd de df e0 e1 e2 e3 e4 e5 e6 e7 e8 e9 ea eb ec ed ee ef f0 f1 f2 ' +
      'f3 f4 f5 f6 f7 f8 f9 fa fb fc fd fe ff ',
    'windows-1250': '20ac - 201a - 201e 2026 2020 2021 - 2030 160 2039 15a 164 17d 179 - 2018 2019 201c 201d 2022 201' +
      '3 2014 - 2122 161 203a 15b 165 17e 17a a0 2c7 2d8 141 a4 104 a6 a7 a8 a9 15e ab ac ad ae 17b b0 ' +
      'b1 2db 142 b4 b5 b6 b7 b8 105 15f bb 13d 2dd 13e 17c 154 c1 c2 102 c4 139 106 c7 10c c9 118 cb 1' +
      '1a cd ce 10e 110 143 147 d3 d4 150 d6 d7 158 16e da 170 dc dd 162 df 155 e1 e2 103 e4 13a 107 e7' +
      ' 10d e9 119 eb 11b ed ee 10f 111 144 148 f3 f4 151 f6 f7 159 16f fa 171 fc fd 163 2d9 ',
    'windows-1257': '20ac - 201a - 201e 2026 2020 2021 - 2030 - 2039 - a8 2c7 b8 - 2018 2019 201c 201d 2022 2013 2014' +
      ' - 2122 - 203a - af 2db - a0 - a2 a3 a4 - a6 a7 d8 a9 156 ab ac ad ae c6 b0 b1 b2 b3 b4 b5 b6 b7' +
      ' f8 b9 157 bb bc bd be e6 104 12e 100 106 c4 c5 118 112 10c c9 179 116 122 136 12a 13b 160 143 1' +
      '45 d3 14c d5 d6 d7 172 141 15a 16a dc 17b 17d df 105 12f 101 107 e4 e5 119 113 10d e9 17a 117 12' +
      '3 137 12b 13c 161 144 146 f3 14d f5 f6 f7 173 142 15b 16b fc 17c 17e 2d9 ',
    'windows-1254': '20ac - 201a 192 201e 2026 2020 2021 2c6 2030 160 2039 152 - - - - 2018 2019 201c 201d 2022 2013 ' +
      '2014 2dc 2122 161 203a 153 - - 178 a0 a1 a2 a3 a4 a5 a6 a7 a8 a9 aa ab ac ad ae af b0 b1 b2 b3 b' +
      '4 b5 b6 b7 b8 b9 ba bb bc bd be bf c0 c1 c2 c3 c4 c5 c6 c7 c8 c9 ca cb cc cd ce cf 11e d1 d2 d3 ' +
      'd4 d5 d6 d7 d8 d9 da db dc 130 15e df e0 e1 e2 e3 e4 e5 e6 e7 e8 e9 ea eb ec ed ee ef 11f f1 f2 ' +
      'f3 f4 f5 f6 f7 f8 f9 fa fb fc 131 15f ff ',
    'windows-1251': '402 403 201a 453 201e 2026 2020 2021 20ac 2030 409 2039 40a 40c 40b 40f 452 2018 2019 201c 201d ' +
      '2022 2013 2014 - 2122 459 203a 45a 45c 45b 45f a0 40e 45e 408 a4 490 a6 a7 401 a9 404 ab ac ad a' +
      'e 407 b0 b1 406 456 491 b5 b6 b7 451 2116 454 bb 458 405 455 457 410 411 412 413 414 415 416 417' +
      ' 418 419 41a 41b 41c 41d 41e 41f 420 421 422 423 424 425 426 427 428 429 42a 42b 42c 42d 42e 42f' +
      ' 430 431 432 433 434 435 436 437 438 439 43a 43b 43c 43d 43e 43f 440 441 442 443 444 445 446 447' +
      ' 448 449 44a 44b 44c 44d 44e 44f ',
    'koi8-r': '2500 2502 250c 2510 2514 2518 251c 2524 252c 2534 253c 2580 2584 2588 258c 2590 2591 2592 2593 2' +
      '320 25a0 2219 221a 2248 2264 2265 a0 2321 b0 b2 b7 f7 2550 2551 2552 451 2553 2554 2555 2556 255' +
      '7 2558 2559 255a 255b 255c 255d 255e 255f 2560 2561 401 2562 2563 2564 2565 2566 2567 2568 2569 ' +
      '256a 256b 256c a9 44e 430 431 446 434 435 444 433 445 438 439 43a 43b 43c 43d 43e 43f 44f 440 44' +
      '1 442 443 436 432 44c 44b 437 448 44d 449 447 44a 42e 410 411 426 414 415 424 413 425 418 419 41' +
      'a 41b 41c 41d 41e 41f 42f 420 421 422 423 416 412 42c 42b 417 428 42d 429 427 42a ',
    'windows-1253': '20ac - 201a 192 201e 2026 2020 2021 - 2030 - 2039 - - - - - 2018 2019 201c 201d 2022 2013 2014 -' +
      ' 2122 - 203a - - - - a0 385 386 a3 a4 a5 a6 a7 a8 a9 - ab ac ad ae 2015 b0 b1 b2 b3 384 b5 b6 b7' +
      ' 388 389 38a bb 38c bd 38e 38f 390 391 392 393 394 395 396 397 398 399 39a 39b 39c 39d 39e 39f 3' +
      'a0 3a1 - 3a3 3a4 3a5 3a6 3a7 3a8 3a9 3aa 3ab 3ac 3ad 3ae 3af 3b0 3b1 3b2 3b3 3b4 3b5 3b6 3b7 3b8' +
      ' 3b9 3ba 3bb 3bc 3bd 3be 3bf 3c0 3c1 3c2 3c3 3c4 3c5 3c6 3c7 3c8 3c9 3ca 3cb 3cc 3cd 3ce - ',
    'iso-8859-2': '80 81 82 83 84 85 86 87 88 89 8a 8b 8c 8d 8e 8f 90 91 92 93 94 95 96 97 98 99 9a 9b 9c 9d 9e 9f ' +
      'a0 104 2d8 141 a4 13d 15a a7 a8 160 15e 164 179 ad 17d 17b b0 105 2db 142 b4 13e 15b 2c7 b8 161 ' +
      '15f 165 17a 2dd 17e 17c 154 c1 c2 102 c4 139 106 c7 10c c9 118 cb 11a cd ce 10e 110 143 147 d3 d' +
      '4 150 d6 d7 158 16e da 170 dc dd 162 df 155 e1 e2 103 e4 13a 107 e7 10d e9 119 eb 11b ed ee 10f ' +
      '111 144 148 f3 f4 151 f6 f7 159 16f fa 171 fc fd 163 2d9 ',
    'iso-8859-5': '80 81 82 83 84 85 86 87 88 89 8a 8b 8c 8d 8e 8f 90 91 92 93 94 95 96 97 98 99 9a 9b 9c 9d 9e 9f ' +
      'a0 401 402 403 404 405 406 407 408 409 40a 40b 40c ad 40e 40f 410 411 412 413 414 415 416 417 41' +
      '8 419 41a 41b 41c 41d 41e 41f 420 421 422 423 424 425 426 427 428 429 42a 42b 42c 42d 42e 42f 43' +
      '0 431 432 433 434 435 436 437 438 439 43a 43b 43c 43d 43e 43f 440 441 442 443 444 445 446 447 44' +
      '8 449 44a 44b 44c 44d 44e 44f 2116 451 452 453 454 455 456 457 458 459 45a 45b 45c a7 45e 45f ',
    'iso-8859-7': '80 81 82 83 84 85 86 87 88 89 8a 8b 8c 8d 8e 8f 90 91 92 93 94 95 96 97 98 99 9a 9b 9c 9d 9e 9f ' +
      'a0 2018 2019 a3 20ac 20af a6 a7 a8 a9 37a ab ac ad - 2015 b0 b1 b2 b3 384 385 386 b7 388 389 38a' +
      ' bb 38c bd 38e 38f 390 391 392 393 394 395 396 397 398 399 39a 39b 39c 39d 39e 39f 3a0 3a1 - 3a3' +
      ' 3a4 3a5 3a6 3a7 3a8 3a9 3aa 3ab 3ac 3ad 3ae 3af 3b0 3b1 3b2 3b3 3b4 3b5 3b6 3b7 3b8 3b9 3ba 3bb' +
      ' 3bc 3bd 3be 3bf 3c0 3c1 3c2 3c3 3c4 3c5 3c6 3c7 3c8 3c9 3ca 3cb 3cc 3cd 3ce - ',
    'iso-8859-1': '80 81 82 83 84 85 86 87 88 89 8a 8b 8c 8d 8e 8f 90 91 92 93 94 95 96 97 98 99 9a 9b 9c 9d 9e 9f ' +
      'a0 a1 a2 a3 a4 a5 a6 a7 a8 a9 aa ab ac ad ae af b0 b1 b2 b3 b4 b5 b6 b7 b8 b9 ba bb bc bd be bf ' +
      'c0 c1 c2 c3 c4 c5 c6 c7 c8 c9 ca cb cc cd ce cf d0 d1 d2 d3 d4 d5 d6 d7 d8 d9 da db dc dd de df ' +
      'e0 e1 e2 e3 e4 e5 e6 e7 e8 e9 ea eb ec ed ee ef f0 f1 f2 f3 f4 f5 f6 f7 f8 f9 fa fb fc fd fe ff ',
    'iso-8859-4': '80 81 82 83 84 85 86 87 88 89 8a 8b 8c 8d 8e 8f 90 91 92 93 94 95 96 97 98 99 9a 9b 9c 9d 9e 9f ' +
      'a0 104 138 156 a4 128 13b a7 a8 160 112 122 166 ad 17d af b0 105 2db 157 b4 129 13c 2c7 b8 161 1' +
      '13 123 167 14a 17e 14b 100 c1 c2 c3 c4 c5 c6 12e 10c c9 118 cb 116 cd ce 12a 110 145 14c 136 d4 ' +
      'd5 d6 d7 d8 172 da db dc 168 16a df 101 e1 e2 e3 e4 e5 e6 12f 10d e9 119 eb 117 ed ee 12b 111 14' +
      '6 14d 137 f4 f5 f6 f7 f8 173 fa fb fc 169 16b 2d9 ',
    'iso-8859-9': '80 81 82 83 84 85 86 87 88 89 8a 8b 8c 8d 8e 8f 90 91 92 93 94 95 96 97 98 99 9a 9b 9c 9d 9e 9f ' +
      'a0 a1 a2 a3 a4 a5 a6 a7 a8 a9 aa ab ac ad ae af b0 b1 b2 b3 b4 b5 b6 b7 b8 b9 ba bb bc bd be bf ' +
      'c0 c1 c2 c3 c4 c5 c6 c7 c8 c9 ca cb cc cd ce cf 11e d1 d2 d3 d4 d5 d6 d7 d8 d9 da db dc 130 15e ' +
      'df e0 e1 e2 e3 e4 e5 e6 e7 e8 e9 ea eb ec ed ee ef 11f f1 f2 f3 f4 f5 f6 f7 f8 f9 fa fb fc 131 1' +
      '5f ff ',
    'iso-8859-3': '80 81 82 83 84 85 86 87 88 89 8a 8b 8c 8d 8e 8f 90 91 92 93 94 95 96 97 98 99 9a 9b 9c 9d 9e 9f ' +
      'a0 126 2d8 a3 a4 - 124 a7 a8 130 15e 11e 134 ad - 17b b0 127 b2 b3 b4 b5 125 b7 b8 131 15f 11f 1' +
      '35 bd - 17c c0 c1 c2 - c4 10a 108 c7 c8 c9 ca cb cc cd ce cf - d1 d2 d3 d4 120 d6 d7 11c d9 da d' +
      'b dc 16c 15c df e0 e1 e2 - e4 10b 109 e7 e8 e9 ea eb ec ed ee ef - f1 f2 f3 f4 121 f6 f7 11d f9 ' +
      'fa fb fc 16d 15d 2d9 ',
    'iso-8859-6': '80 81 82 83 84 85 86 87 88 89 8a 8b 8c 8d 8e 8f 90 91 92 93 94 95 96 97 98 99 9a 9b 9c 9d 9e 9f ' +
      'a0 - - - a4 - - - - - - - 60c ad - - - - - - - - - - - - - 61b - - - 61f - 621 622 623 624 625 6' +
      '26 627 628 629 62a 62b 62c 62d 62e 62f 630 631 632 633 634 635 636 637 638 639 63a - - - - - 640' +
      ' 641 642 643 644 645 646 647 648 649 64a 64b 64c 64d 64e 64f 650 651 652 - - - - - - - - - - - -' +
      ' - ',
    'iso-8859-8': '80 81 82 83 84 85 86 87 88 89 8a 8b 8c 8d 8e 8f 90 91 92 93 94 95 96 97 98 99 9a 9b 9c 9d 9e 9f ' +
      'a0 - a2 a3 a4 a5 a6 a7 a8 a9 d7 ab ac ad ae af b0 b1 b2 b3 b4 b5 b6 b7 b8 b9 f7 bb bc bd be - - ' +
      '- - - - - - - - - - - - - - - - - - - - - - - - - - - - - - 2017 5d0 5d1 5d2 5d3 5d4 5d5 5d6 5d7' +
      ' 5d8 5d9 5da 5db 5dc 5dd 5de 5df 5e0 5e1 5e2 5e3 5e4 5e5 5e6 5e7 5e8 5e9 5ea - - 200e 200f - ',
  };
  const TEXT_ALPHABETS = {
    'windows-1252': ['åäöé', 'æøåéèóòô', 'äöåšž', 'äõöüšž', 'äöüß', 'àâæçéèêëîïôœùûüÿ', 'áéíñóúü', 'àèéìíîòóùú', 'áâãàçéêíóôõú', 'áéëïóöü', 'áðéíóúýþæö', 'àçèéíïòóúü'],
    'windows-1250': ['áčďéěíňóřšťúůýž', 'áäčďéíĺľňóôŕšťúýž', 'ąćęłńóśźż', 'áéíóöőúüű', 'čšž', 'čćđšž', 'ăâîşţ'],
    'windows-1257': ['äõöüšž', 'āčēģīķļņšūž', 'ąčęėįšųūž'],
    'windows-1254': ['âçğıîöşûü'],
    'windows-1251': ['абвгдежзийклмнопрстуфхцчшщъыьэюяё', 'абвгґдеєжзиіїйклмнопрстуфхцчшщьюя', 'абвгдеёжзійклмнопрстуўфхцчшыьэюя', 'абвгдежзийклмнопрстуфхцчшщъьюя', 'абвгдђежзијклљмнњопрстћуфхцчџш', 'абвгдѓежзѕијклљмнњопрстќуфхцчџш'],
    'koi8-r': ['абвгдежзийклмнопрстуфхцчшщъыьэюяё', 'абвгґдеєжзиіїйклмнопрстуфхцчшщьюя', 'абвгдеёжзійклмнопрстуўфхцчшыьэюя', 'абвгдежзийклмнопрстуфхцчшщъьюя', 'абвгдђежзијклљмнњопрстћуфхцчџш', 'абвгдѓежзѕијклљмнњопрстќуфхцчџш'],
    'windows-1253': ['αβγδεζηθικλμνξοπρσςτυφχψωάέήίόύώϊϋΐΰ'],
    'iso-8859-2': ['áčďéěíňóřšťúůýž', 'áäčďéíĺľňóôŕšťúýž', 'ąćęłńóśźż', 'áéíóöőúüű', 'čšž', 'čćđšž', 'ăâîşţ'],
    'iso-8859-5': ['абвгдежзийклмнопрстуфхцчшщъыьэюяё', 'абвгґдеєжзиіїйклмнопрстуфхцчшщьюя', 'абвгдеёжзійклмнопрстуўфхцчшыьэюя', 'абвгдежзийклмнопрстуфхцчшщъьюя', 'абвгдђежзијклљмнњопрстћуфхцчџш', 'абвгдѓежзѕијклљмнњопрстќуфхцчџш'],
    'iso-8859-7': ['αβγδεζηθικλμνξοπρσςτυφχψωάέήίόύώϊϋΐΰ'],
  };
  const TEXT_CHARS = (
    '80=x 81=x 82=x 83=x 84=x 85=x 86=x 87=x 88=x 89=x 8a=x 8b=x 8c=x 8d=x 8e=x 8f=x 90=x 91=x 92=x 93=x ' +
    '94=x 95=x 96=x 97=x 98=x 99=x 9a=x 9b=x 9c=x 9d=x 9e=x 9f=x a0=c a1=c a2=c a3=c a4=s a5=c a6=c a7=c ' +
    'a8=c a9=c aa=c ab=c ac=c ad=s ae=c af=c b0=c b1=c b2=c b3=c b4=c b5=c b6=s b7=c b8=c b9=c ba=c bb=c ' +
    'bc=c bd=c be=c bf=c c0=uLe0 c1=uLe1 c2=uLe2 c3=uLe3 c4=uLe4 c5=uLe5 c6=uLe6 c7=uLe7 c8=uLe8 c9=uLe9 ' +
    'ca=uLea cb=uLeb cc=uLec cd=uLed ce=uLee cf=uLef d0=uLf0 d1=uLf1 d2=uLf2 d3=uLf3 d4=uLf4 d5=uLf5 d6=u' +
    'Lf6 d7=c d8=uLf8 d9=uLf9 da=uLfa db=uLfb dc=uLfc dd=uLfd de=uLfe df=lLdf e0=lLe0 e1=lLe1 e2=lLe2 e3=' +
    'lLe3 e4=lLe4 e5=lLe5 e6=lLe6 e7=lLe7 e8=lLe8 e9=lLe9 ea=lLea eb=lLeb ec=lLec ed=lLed ee=lLee ef=lLef' +
    ' f0=lLf0 f1=lLf1 f2=lLf2 f3=lLf3 f4=lLf4 f5=lLf5 f6=lLf6 f7=c f8=lLf8 f9=lLf9 fa=lLfa fb=lLfb fc=lLf' +
    'c fd=lLfd fe=lLfe ff=lLff 100=uL101 101=lL101 102=uL103 103=lL103 104=uL105 105=lL105 106=uL107 107=' +
    'lL107 108=uL109 109=lL109 10a=uL10b 10b=lL10b 10c=uL10d 10d=lL10d 10e=uL10f 10f=lL10f 110=uL111 111=' +
    'lL111 112=uL113 113=lL113 116=uL117 117=lL117 118=uL119 119=lL119 11a=uL11b 11b=lL11b 11c=uL11d 11d=' +
    'lL11d 11e=uL11f 11f=lL11f 120=uL121 121=lL121 122=uL123 123=lL123 124=uL125 125=lL125 126=uL127 127=' +
    'lL127 128=uL129 129=lL129 12a=uL12b 12b=lL12b 12e=uL12f 12f=lL12f 130=uL130 131=lL131 134=uL135 135=' +
    'lL135 136=uL137 137=lL137 138=lL138 139=uL13a 13a=lL13a 13b=uL13c 13c=lL13c 13d=uL13e 13e=lL13e 141=' +
    'uL142 142=lL142 143=uL144 144=lL144 145=uL146 146=lL146 147=uL148 148=lL148 14a=uL14b 14b=lL14b 14c=' +
    'uL14d 14d=lL14d 150=uL151 151=lL151 152=uL153 153=lL153 154=uL155 155=lL155 156=uL157 157=lL157 158=' +
    'uL159 159=lL159 15a=uL15b 15b=lL15b 15c=uL15d 15d=lL15d 15e=uL15f 15f=lL15f 160=uL161 161=lL161 162=' +
    'uL163 163=lL163 164=uL165 165=lL165 166=uL167 167=lL167 168=uL169 169=lL169 16a=uL16b 16b=lL16b 16c=' +
    'uL16d 16d=lL16d 16e=uL16f 16f=lL16f 170=uL171 171=lL171 172=uL173 173=lL173 178=uLff 179=uL17a 17a=l' +
    'L17a 17b=uL17c 17c=lL17c 17d=uL17e 17e=lL17e 192=lL192 2c6=oO2c6 2c7=oO2c7 2d8=s 2d9=s 2db=s 2dc=s 2' +
    'dd=s 37a=oG37a 384=s 385=s 386=uG3ac 388=uG3ad 389=uG3ae 38a=uG3af 38c=uG3cc 38e=uG3cd 38f=uG3ce 390' +
    '=lG390 391=uG3b1 392=uG3b2 393=uG3b3 394=uG3b4 395=uG3b5 396=uG3b6 397=uG3b7 398=uG3b8 399=uG3b9 39a' +
    '=uG3ba 39b=uG3bb 39c=uG3bc 39d=uG3bd 39e=uG3be 39f=uG3bf 3a0=uG3c0 3a1=uG3c1 3a3=uG3c3 3a4=uG3c4 3a5' +
    '=uG3c5 3a6=uG3c6 3a7=uG3c7 3a8=uG3c8 3a9=uG3c9 3aa=uG3ca 3ab=uG3cb 3ac=lG3ac 3ad=lG3ad 3ae=lG3ae 3af' +
    '=lG3af 3b0=lG3b0 3b1=lG3b1 3b2=lG3b2 3b3=lG3b3 3b4=lG3b4 3b5=lG3b5 3b6=lG3b6 3b7=lG3b7 3b8=lG3b8 3b9' +
    '=lG3b9 3ba=lG3ba 3bb=lG3bb 3bc=lG3bc 3bd=lG3bd 3be=lG3be 3bf=lG3bf 3c0=lG3c0 3c1=lG3c1 3c2=lG3c2 3c3' +
    '=lG3c3 3c4=lG3c4 3c5=lG3c5 3c6=lG3c6 3c7=lG3c7 3c8=lG3c8 3c9=lG3c9 3ca=lG3ca 3cb=lG3cb 3cc=lG3cc 3cd' +
    '=lG3cd 3ce=lG3ce 401=uC451 402=uC452 403=uC453 404=uC454 405=uC455 406=uC456 407=uC457 408=uC458 409' +
    '=uC459 40a=uC45a 40b=uC45b 40c=uC45c 40e=uC45e 40f=uC45f 410=uC430 411=uC431 412=uC432 413=uC433 414' +
    '=uC434 415=uC435 416=uC436 417=uC437 418=uC438 419=uC439 41a=uC43a 41b=uC43b 41c=uC43c 41d=uC43d 41e' +
    '=uC43e 41f=uC43f 420=uC440 421=uC441 422=uC442 423=uC443 424=uC444 425=uC445 426=uC446 427=uC447 428' +
    '=uC448 429=uC449 42a=uC44a 42b=uC44b 42c=uC44c 42d=uC44d 42e=uC44e 42f=uC44f 430=lC430 431=lC431 432' +
    '=lC432 433=lC433 434=lC434 435=lC435 436=lC436 437=lC437 438=lC438 439=lC439 43a=lC43a 43b=lC43b 43c' +
    '=lC43c 43d=lC43d 43e=lC43e 43f=lC43f 440=lC440 441=lC441 442=lC442 443=lC443 444=lC444 445=lC445 446' +
    '=lC446 447=lC447 448=lC448 449=lC449 44a=lC44a 44b=lC44b 44c=lC44c 44d=lC44d 44e=lC44e 44f=lC44f 451' +
    '=lC451 452=lC452 453=lC453 454=lC454 455=lC455 456=lC456 457=lC457 458=lC458 459=lC459 45a=lC45a 45b' +
    '=lC45b 45c=lC45c 45e=lC45e 45f=lC45f 490=uC491 491=lC491 5d0=oO5d0 5d1=oO5d1 5d2=oO5d2 5d3=oO5d3 5d4' +
    '=oO5d4 5d5=oO5d5 5d6=oO5d6 5d7=oO5d7 5d8=oO5d8 5d9=oO5d9 5da=oO5da 5db=oO5db 5dc=oO5dc 5dd=oO5dd 5de' +
    '=oO5de 5df=oO5df 5e0=oO5e0 5e1=oO5e1 5e2=oO5e2 5e3=oO5e3 5e4=oO5e4 5e5=oO5e5 5e6=oO5e6 5e7=oO5e7 5e8' +
    '=oO5e8 5e9=oO5e9 5ea=oO5ea 60c=s 61b=s 61f=s 621=oO621 622=oO622 623=oO623 624=oO624 625=oO625 626=o' +
    'O626 627=oO627 628=oO628 629=oO629 62a=oO62a 62b=oO62b 62c=oO62c 62d=oO62d 62e=oO62e 62f=oO62f 630=o' +
    'O630 631=oO631 632=oO632 633=oO633 634=oO634 635=oO635 636=oO636 637=oO637 638=oO638 639=oO639 63a=o' +
    'O63a 640=oO640 641=oO641 642=oO642 643=oO643 644=oO644 645=oO645 646=oO646 647=oO647 648=oO648 649=o' +
    'O649 64a=oO64a 64b=s 64c=s 64d=s 64e=s 64f=s 650=s 651=s 652=s 200e=s 200f=s 2013=c 2014=c 2015=s 20' +
    '17=s 2018=c 2019=c 201a=c 201c=c 201d=c 201e=c 2020=s 2021=s 2022=c 2026=c 2030=c 2039=c 203a=c 20ac' +
    '=c 20af=s 2116=s 2122=c 2219=s 221a=s 2248=s 2264=s 2265=s 2320=s 2321=s 2500=s 2502=s 250c=s 2510=s' +
    ' 2514=s 2518=s 251c=s 2524=s 252c=s 2534=s 253c=s 2550=s 2551=s 2552=s 2553=s 2554=s 2555=s 2556=s 2' +
    '557=s 2558=s 2559=s 255a=s 255b=s 255c=s 255d=s 255e=s 255f=s 2560=s 2561=s 2562=s 2563=s 2564=s 256' +
    '5=s 2566=s 2567=s 2568=s 2569=s 256a=s 256b=s 256c=s 2580=s 2584=s 2588=s 258c=s 2590=s 2591=s 2592=' +
    's 2593=s 25a0=s '
  );
  const NFC_DECOMPOSITIONS = (
    'c0:41,300+ c1:41,301+ c2:41,302+ c3:41,303+ c4:41,308+ c5:41,30a+ c7:43,327+ c8:45,300+ c9:45,301+ c' +
    'a:45,302+ cb:45,308+ cc:49,300+ cd:49,301+ ce:49,302+ cf:49,308+ d1:4e,303+ d2:4f,300+ d3:4f,301+ d4' +
    ':4f,302+ d5:4f,303+ d6:4f,308+ d9:55,300+ da:55,301+ db:55,302+ dc:55,308+ dd:59,301+ e0:61,300+ e1:' +
    '61,301+ e2:61,302+ e3:61,303+ e4:61,308+ e5:61,30a+ e7:63,327+ e8:65,300+ e9:65,301+ ea:65,302+ eb:6' +
    '5,308+ ec:69,300+ ed:69,301+ ee:69,302+ ef:69,308+ f1:6e,303+ f2:6f,300+ f3:6f,301+ f4:6f,302+ f5:6f' +
    ',303+ f6:6f,308+ f9:75,300+ fa:75,301+ fb:75,302+ fc:75,308+ fd:79,301+ ff:79,308+ 100:41,304+ 101:6' +
    '1,304+ 102:41,306+ 103:61,306+ 104:41,328+ 105:61,328+ 106:43,301+ 107:63,301+ 108:43,302+ 109:63,30' +
    '2+ 10a:43,307+ 10b:63,307+ 10c:43,30c+ 10d:63,30c+ 10e:44,30c+ 10f:64,30c+ 112:45,304+ 113:65,304+ 1' +
    '14:45,306+ 115:65,306+ 116:45,307+ 117:65,307+ 118:45,328+ 119:65,328+ 11a:45,30c+ 11b:65,30c+ 11c:4' +
    '7,302+ 11d:67,302+ 11e:47,306+ 11f:67,306+ 120:47,307+ 121:67,307+ 122:47,327+ 123:67,327+ 124:48,30' +
    '2+ 125:68,302+ 128:49,303+ 129:69,303+ 12a:49,304+ 12b:69,304+ 12c:49,306+ 12d:69,306+ 12e:49,328+ 1' +
    '2f:69,328+ 130:49,307+ 134:4a,302+ 135:6a,302+ 136:4b,327+ 137:6b,327+ 139:4c,301+ 13a:6c,301+ 13b:4' +
    'c,327+ 13c:6c,327+ 13d:4c,30c+ 13e:6c,30c+ 143:4e,301+ 144:6e,301+ 145:4e,327+ 146:6e,327+ 147:4e,30' +
    'c+ 148:6e,30c+ 14c:4f,304+ 14d:6f,304+ 14e:4f,306+ 14f:6f,306+ 150:4f,30b+ 151:6f,30b+ 154:52,301+ 1' +
    '55:72,301+ 156:52,327+ 157:72,327+ 158:52,30c+ 159:72,30c+ 15a:53,301+ 15b:73,301+ 15c:53,302+ 15d:7' +
    '3,302+ 15e:53,327+ 15f:73,327+ 160:53,30c+ 161:73,30c+ 162:54,327+ 163:74,327+ 164:54,30c+ 165:74,30' +
    'c+ 168:55,303+ 169:75,303+ 16a:55,304+ 16b:75,304+ 16c:55,306+ 16d:75,306+ 16e:55,30a+ 16f:75,30a+ 1' +
    '70:55,30b+ 171:75,30b+ 172:55,328+ 173:75,328+ 174:57,302+ 175:77,302+ 176:59,302+ 177:79,302+ 178:5' +
    '9,308+ 179:5a,301+ 17a:7a,301+ 17b:5a,307+ 17c:7a,307+ 17d:5a,30c+ 17e:7a,30c+ 1a0:4f,31b+ 1a1:6f,31' +
    'b+ 1af:55,31b+ 1b0:75,31b+ 1cd:41,30c+ 1ce:61,30c+ 1cf:49,30c+ 1d0:69,30c+ 1d1:4f,30c+ 1d2:6f,30c+ 1' +
    'd3:55,30c+ 1d4:75,30c+ 1d5:dc,304+ 1d6:fc,304+ 1d7:dc,301+ 1d8:fc,301+ 1d9:dc,30c+ 1da:fc,30c+ 1db:d' +
    'c,300+ 1dc:fc,300+ 1de:c4,304+ 1df:e4,304+ 1e0:226,304+ 1e1:227,304+ 1e2:c6,304+ 1e3:e6,304+ 1e6:47,' +
    '30c+ 1e7:67,30c+ 1e8:4b,30c+ 1e9:6b,30c+ 1ea:4f,328+ 1eb:6f,328+ 1ec:1ea,304+ 1ed:1eb,304+ 1ee:1b7,3' +
    '0c+ 1ef:292,30c+ 1f0:6a,30c+ 1f4:47,301+ 1f5:67,301+ 1f8:4e,300+ 1f9:6e,300+ 1fa:c5,301+ 1fb:e5,301+' +
    ' 1fc:c6,301+ 1fd:e6,301+ 1fe:d8,301+ 1ff:f8,301+ 200:41,30f+ 201:61,30f+ 202:41,311+ 203:61,311+ 204' +
    ':45,30f+ 205:65,30f+ 206:45,311+ 207:65,311+ 208:49,30f+ 209:69,30f+ 20a:49,311+ 20b:69,311+ 20c:4f,' +
    '30f+ 20d:6f,30f+ 20e:4f,311+ 20f:6f,311+ 210:52,30f+ 211:72,30f+ 212:52,311+ 213:72,311+ 214:55,30f+' +
    ' 215:75,30f+ 216:55,311+ 217:75,311+ 218:53,326+ 219:73,326+ 21a:54,326+ 21b:74,326+ 21e:48,30c+ 21f' +
    ':68,30c+ 226:41,307+ 227:61,307+ 228:45,327+ 229:65,327+ 22a:d6,304+ 22b:f6,304+ 22c:d5,304+ 22d:f5,' +
    '304+ 22e:4f,307+ 22f:6f,307+ 230:22e,304+ 231:22f,304+ 232:59,304+ 233:79,304+ 340:300 341:301 343:3' +
    '13 344:308,301 374:2b9 37e:3b 385:a8,301+ 386:391,301+ 387:b7 388:395,301+ 389:397,301+ 38a:399,301+' +
    ' 38c:39f,301+ 38e:3a5,301+ 38f:3a9,301+ 390:3ca,301+ 3aa:399,308+ 3ab:3a5,308+ 3ac:3b1,301+ 3ad:3b5,' +
    '301+ 3ae:3b7,301+ 3af:3b9,301+ 3b0:3cb,301+ 3ca:3b9,308+ 3cb:3c5,308+ 3cc:3bf,301+ 3cd:3c5,301+ 3ce:' +
    '3c9,301+ 3d3:3d2,301+ 3d4:3d2,308+ 400:415,300+ 401:415,308+ 403:413,301+ 407:406,308+ 40c:41a,301+ ' +
    '40d:418,300+ 40e:423,306+ 419:418,306+ 439:438,306+ 450:435,300+ 451:435,308+ 453:433,301+ 457:456,3' +
    '08+ 45c:43a,301+ 45d:438,300+ 45e:443,306+ 476:474,30f+ 477:475,30f+ 4c1:416,306+ 4c2:436,306+ 4d0:4' +
    '10,306+ 4d1:430,306+ 4d2:410,308+ 4d3:430,308+ 4d6:415,306+ 4d7:435,306+ 4da:4d8,308+ 4db:4d9,308+ 4' +
    'dc:416,308+ 4dd:436,308+ 4de:417,308+ 4df:437,308+ 4e2:418,304+ 4e3:438,304+ 4e4:418,308+ 4e5:438,30' +
    '8+ 4e6:41e,308+ 4e7:43e,308+ 4ea:4e8,308+ 4eb:4e9,308+ 4ec:42d,308+ 4ed:44d,308+ 4ee:423,304+ 4ef:44' +
    '3,304+ 4f0:423,308+ 4f1:443,308+ 4f2:423,30b+ 4f3:443,30b+ 4f4:427,308+ 4f5:447,308+ 4f8:42b,308+ 4f' +
    '9:44b,308+ 622:627,653+ 623:627,654+ 624:648,654+ 625:627,655+ 626:64a,654+ 6c0:6d5,654+ 6c2:6c1,654' +
    '+ 6d3:6d2,654+ 929:928,93c+ 931:930,93c+ 934:933,93c+ 958:915,93c 959:916,93c 95a:917,93c 95b:91c,93' +
    'c 95c:921,93c 95d:922,93c 95e:92b,93c 95f:92f,93c 9cb:9c7,9be+ 9cc:9c7,9d7+ 9dc:9a1,9bc 9dd:9a2,9bc ' +
    '9df:9af,9bc a33:a32,a3c a36:a38,a3c a59:a16,a3c a5a:a17,a3c a5b:a1c,a3c a5e:a2b,a3c b48:b47,b56+ b4b' +
    ':b47,b3e+ b4c:b47,b57+ b5c:b21,b3c b5d:b22,b3c b94:b92,bd7+ bca:bc6,bbe+ bcb:bc7,bbe+ bcc:bc6,bd7+ c' +
    '48:c46,c56+ cc0:cbf,cd5+ cc7:cc6,cd5+ cc8:cc6,cd6+ cca:cc6,cc2+ ccb:cca,cd5+ d4a:d46,d3e+ d4b:d47,d3' +
    'e+ d4c:d46,d57+ dda:dd9,dca+ ddc:dd9,dcf+ ddd:ddc,dca+ dde:dd9,ddf+ f43:f42,fb7 f4d:f4c,fb7 f52:f51,' +
    'fb7 f57:f56,fb7 f5c:f5b,fb7 f69:f40,fb5 f73:f71,f72 f75:f71,f74 f76:fb2,f80 f78:fb3,f80 f81:f71,f80 ' +
    'f93:f92,fb7 f9d:f9c,fb7 fa2:fa1,fb7 fa7:fa6,fb7 fac:fab,fb7 fb9:f90,fb5 1026:1025,102e+ 1b06:1b05,1b' +
    '35+ 1b08:1b07,1b35+ 1b0a:1b09,1b35+ 1b0c:1b0b,1b35+ 1b0e:1b0d,1b35+ 1b12:1b11,1b35+ 1b3b:1b3a,1b35+ ' +
    '1b3d:1b3c,1b35+ 1b40:1b3e,1b35+ 1b41:1b3f,1b35+ 1b43:1b42,1b35+ 1e00:41,325+ 1e01:61,325+ 1e02:42,30' +
    '7+ 1e03:62,307+ 1e04:42,323+ 1e05:62,323+ 1e06:42,331+ 1e07:62,331+ 1e08:c7,301+ 1e09:e7,301+ 1e0a:4' +
    '4,307+ 1e0b:64,307+ 1e0c:44,323+ 1e0d:64,323+ 1e0e:44,331+ 1e0f:64,331+ 1e10:44,327+ 1e11:64,327+ 1e' +
    '12:44,32d+ 1e13:64,32d+ 1e14:112,300+ 1e15:113,300+ 1e16:112,301+ 1e17:113,301+ 1e18:45,32d+ 1e19:65' +
    ',32d+ 1e1a:45,330+ 1e1b:65,330+ 1e1c:228,306+ 1e1d:229,306+ 1e1e:46,307+ 1e1f:66,307+ 1e20:47,304+ 1' +
    'e21:67,304+ 1e22:48,307+ 1e23:68,307+ 1e24:48,323+ 1e25:68,323+ 1e26:48,308+ 1e27:68,308+ 1e28:48,32' +
    '7+ 1e29:68,327+ 1e2a:48,32e+ 1e2b:68,32e+ 1e2c:49,330+ 1e2d:69,330+ 1e2e:cf,301+ 1e2f:ef,301+ 1e30:4' +
    'b,301+ 1e31:6b,301+ 1e32:4b,323+ 1e33:6b,323+ 1e34:4b,331+ 1e35:6b,331+ 1e36:4c,323+ 1e37:6c,323+ 1e' +
    '38:1e36,304+ 1e39:1e37,304+ 1e3a:4c,331+ 1e3b:6c,331+ 1e3c:4c,32d+ 1e3d:6c,32d+ 1e3e:4d,301+ 1e3f:6d' +
    ',301+ 1e40:4d,307+ 1e41:6d,307+ 1e42:4d,323+ 1e43:6d,323+ 1e44:4e,307+ 1e45:6e,307+ 1e46:4e,323+ 1e4' +
    '7:6e,323+ 1e48:4e,331+ 1e49:6e,331+ 1e4a:4e,32d+ 1e4b:6e,32d+ 1e4c:d5,301+ 1e4d:f5,301+ 1e4e:d5,308+' +
    ' 1e4f:f5,308+ 1e50:14c,300+ 1e51:14d,300+ 1e52:14c,301+ 1e53:14d,301+ 1e54:50,301+ 1e55:70,301+ 1e56' +
    ':50,307+ 1e57:70,307+ 1e58:52,307+ 1e59:72,307+ 1e5a:52,323+ 1e5b:72,323+ 1e5c:1e5a,304+ 1e5d:1e5b,3' +
    '04+ 1e5e:52,331+ 1e5f:72,331+ 1e60:53,307+ 1e61:73,307+ 1e62:53,323+ 1e63:73,323+ 1e64:15a,307+ 1e65' +
    ':15b,307+ 1e66:160,307+ 1e67:161,307+ 1e68:1e62,307+ 1e69:1e63,307+ 1e6a:54,307+ 1e6b:74,307+ 1e6c:5' +
    '4,323+ 1e6d:74,323+ 1e6e:54,331+ 1e6f:74,331+ 1e70:54,32d+ 1e71:74,32d+ 1e72:55,324+ 1e73:75,324+ 1e' +
    '74:55,330+ 1e75:75,330+ 1e76:55,32d+ 1e77:75,32d+ 1e78:168,301+ 1e79:169,301+ 1e7a:16a,308+ 1e7b:16b' +
    ',308+ 1e7c:56,303+ 1e7d:76,303+ 1e7e:56,323+ 1e7f:76,323+ 1e80:57,300+ 1e81:77,300+ 1e82:57,301+ 1e8' +
    '3:77,301+ 1e84:57,308+ 1e85:77,308+ 1e86:57,307+ 1e87:77,307+ 1e88:57,323+ 1e89:77,323+ 1e8a:58,307+' +
    ' 1e8b:78,307+ 1e8c:58,308+ 1e8d:78,308+ 1e8e:59,307+ 1e8f:79,307+ 1e90:5a,302+ 1e91:7a,302+ 1e92:5a,' +
    '323+ 1e93:7a,323+ 1e94:5a,331+ 1e95:7a,331+ 1e96:68,331+ 1e97:74,308+ 1e98:77,30a+ 1e99:79,30a+ 1e9b' +
    ':17f,307+ 1ea0:41,323+ 1ea1:61,323+ 1ea2:41,309+ 1ea3:61,309+ 1ea4:c2,301+ 1ea5:e2,301+ 1ea6:c2,300+' +
    ' 1ea7:e2,300+ 1ea8:c2,309+ 1ea9:e2,309+ 1eaa:c2,303+ 1eab:e2,303+ 1eac:1ea0,302+ 1ead:1ea1,302+ 1eae' +
    ':102,301+ 1eaf:103,301+ 1eb0:102,300+ 1eb1:103,300+ 1eb2:102,309+ 1eb3:103,309+ 1eb4:102,303+ 1eb5:1' +
    '03,303+ 1eb6:1ea0,306+ 1eb7:1ea1,306+ 1eb8:45,323+ 1eb9:65,323+ 1eba:45,309+ 1ebb:65,309+ 1ebc:45,30' +
    '3+ 1ebd:65,303+ 1ebe:ca,301+ 1ebf:ea,301+ 1ec0:ca,300+ 1ec1:ea,300+ 1ec2:ca,309+ 1ec3:ea,309+ 1ec4:c' +
    'a,303+ 1ec5:ea,303+ 1ec6:1eb8,302+ 1ec7:1eb9,302+ 1ec8:49,309+ 1ec9:69,309+ 1eca:49,323+ 1ecb:69,323' +
    '+ 1ecc:4f,323+ 1ecd:6f,323+ 1ece:4f,309+ 1ecf:6f,309+ 1ed0:d4,301+ 1ed1:f4,301+ 1ed2:d4,300+ 1ed3:f4' +
    ',300+ 1ed4:d4,309+ 1ed5:f4,309+ 1ed6:d4,303+ 1ed7:f4,303+ 1ed8:1ecc,302+ 1ed9:1ecd,302+ 1eda:1a0,301' +
    '+ 1edb:1a1,301+ 1edc:1a0,300+ 1edd:1a1,300+ 1ede:1a0,309+ 1edf:1a1,309+ 1ee0:1a0,303+ 1ee1:1a1,303+ ' +
    '1ee2:1a0,323+ 1ee3:1a1,323+ 1ee4:55,323+ 1ee5:75,323+ 1ee6:55,309+ 1ee7:75,309+ 1ee8:1af,301+ 1ee9:1' +
    'b0,301+ 1eea:1af,300+ 1eeb:1b0,300+ 1eec:1af,309+ 1eed:1b0,309+ 1eee:1af,303+ 1eef:1b0,303+ 1ef0:1af' +
    ',323+ 1ef1:1b0,323+ 1ef2:59,300+ 1ef3:79,300+ 1ef4:59,323+ 1ef5:79,323+ 1ef6:59,309+ 1ef7:79,309+ 1e' +
    'f8:59,303+ 1ef9:79,303+ 1f00:3b1,313+ 1f01:3b1,314+ 1f02:1f00,300+ 1f03:1f01,300+ 1f04:1f00,301+ 1f0' +
    '5:1f01,301+ 1f06:1f00,342+ 1f07:1f01,342+ 1f08:391,313+ 1f09:391,314+ 1f0a:1f08,300+ 1f0b:1f09,300+ ' +
    '1f0c:1f08,301+ 1f0d:1f09,301+ 1f0e:1f08,342+ 1f0f:1f09,342+ 1f10:3b5,313+ 1f11:3b5,314+ 1f12:1f10,30' +
    '0+ 1f13:1f11,300+ 1f14:1f10,301+ 1f15:1f11,301+ 1f18:395,313+ 1f19:395,314+ 1f1a:1f18,300+ 1f1b:1f19' +
    ',300+ 1f1c:1f18,301+ 1f1d:1f19,301+ 1f20:3b7,313+ 1f21:3b7,314+ 1f22:1f20,300+ 1f23:1f21,300+ 1f24:1' +
    'f20,301+ 1f25:1f21,301+ 1f26:1f20,342+ 1f27:1f21,342+ 1f28:397,313+ 1f29:397,314+ 1f2a:1f28,300+ 1f2' +
    'b:1f29,300+ 1f2c:1f28,301+ 1f2d:1f29,301+ 1f2e:1f28,342+ 1f2f:1f29,342+ 1f30:3b9,313+ 1f31:3b9,314+ ' +
    '1f32:1f30,300+ 1f33:1f31,300+ 1f34:1f30,301+ 1f35:1f31,301+ 1f36:1f30,342+ 1f37:1f31,342+ 1f38:399,3' +
    '13+ 1f39:399,314+ 1f3a:1f38,300+ 1f3b:1f39,300+ 1f3c:1f38,301+ 1f3d:1f39,301+ 1f3e:1f38,342+ 1f3f:1f' +
    '39,342+ 1f40:3bf,313+ 1f41:3bf,314+ 1f42:1f40,300+ 1f43:1f41,300+ 1f44:1f40,301+ 1f45:1f41,301+ 1f48' +
    ':39f,313+ 1f49:39f,314+ 1f4a:1f48,300+ 1f4b:1f49,300+ 1f4c:1f48,301+ 1f4d:1f49,301+ 1f50:3c5,313+ 1f' +
    '51:3c5,314+ 1f52:1f50,300+ 1f53:1f51,300+ 1f54:1f50,301+ 1f55:1f51,301+ 1f56:1f50,342+ 1f57:1f51,342' +
    '+ 1f59:3a5,314+ 1f5b:1f59,300+ 1f5d:1f59,301+ 1f5f:1f59,342+ 1f60:3c9,313+ 1f61:3c9,314+ 1f62:1f60,3' +
    '00+ 1f63:1f61,300+ 1f64:1f60,301+ 1f65:1f61,301+ 1f66:1f60,342+ 1f67:1f61,342+ 1f68:3a9,313+ 1f69:3a' +
    '9,314+ 1f6a:1f68,300+ 1f6b:1f69,300+ 1f6c:1f68,301+ 1f6d:1f69,301+ 1f6e:1f68,342+ 1f6f:1f69,342+ 1f7' +
    '0:3b1,300+ 1f71:3ac 1f72:3b5,300+ 1f73:3ad 1f74:3b7,300+ 1f75:3ae 1f76:3b9,300+ 1f77:3af 1f78:3bf,30' +
    '0+ 1f79:3cc 1f7a:3c5,300+ 1f7b:3cd 1f7c:3c9,300+ 1f7d:3ce 1f80:1f00,345+ 1f81:1f01,345+ 1f82:1f02,34' +
    '5+ 1f83:1f03,345+ 1f84:1f04,345+ 1f85:1f05,345+ 1f86:1f06,345+ 1f87:1f07,345+ 1f88:1f08,345+ 1f89:1f' +
    '09,345+ 1f8a:1f0a,345+ 1f8b:1f0b,345+ 1f8c:1f0c,345+ 1f8d:1f0d,345+ 1f8e:1f0e,345+ 1f8f:1f0f,345+ 1f' +
    '90:1f20,345+ 1f91:1f21,345+ 1f92:1f22,345+ 1f93:1f23,345+ 1f94:1f24,345+ 1f95:1f25,345+ 1f96:1f26,34' +
    '5+ 1f97:1f27,345+ 1f98:1f28,345+ 1f99:1f29,345+ 1f9a:1f2a,345+ 1f9b:1f2b,345+ 1f9c:1f2c,345+ 1f9d:1f' +
    '2d,345+ 1f9e:1f2e,345+ 1f9f:1f2f,345+ 1fa0:1f60,345+ 1fa1:1f61,345+ 1fa2:1f62,345+ 1fa3:1f63,345+ 1f' +
    'a4:1f64,345+ 1fa5:1f65,345+ 1fa6:1f66,345+ 1fa7:1f67,345+ 1fa8:1f68,345+ 1fa9:1f69,345+ 1faa:1f6a,34' +
    '5+ 1fab:1f6b,345+ 1fac:1f6c,345+ 1fad:1f6d,345+ 1fae:1f6e,345+ 1faf:1f6f,345+ 1fb0:3b1,306+ 1fb1:3b1' +
    ',304+ 1fb2:1f70,345+ 1fb3:3b1,345+ 1fb4:3ac,345+ 1fb6:3b1,342+ 1fb7:1fb6,345+ 1fb8:391,306+ 1fb9:391' +
    ',304+ 1fba:391,300+ 1fbb:386 1fbc:391,345+ 1fbe:3b9 1fc1:a8,342+ 1fc2:1f74,345+ 1fc3:3b7,345+ 1fc4:3' +
    'ae,345+ 1fc6:3b7,342+ 1fc7:1fc6,345+ 1fc8:395,300+ 1fc9:388 1fca:397,300+ 1fcb:389 1fcc:397,345+ 1fc' +
    'd:1fbf,300+ 1fce:1fbf,301+ 1fcf:1fbf,342+ 1fd0:3b9,306+ 1fd1:3b9,304+ 1fd2:3ca,300+ 1fd3:390 1fd6:3b' +
    '9,342+ 1fd7:3ca,342+ 1fd8:399,306+ 1fd9:399,304+ 1fda:399,300+ 1fdb:38a 1fdd:1ffe,300+ 1fde:1ffe,301' +
    '+ 1fdf:1ffe,342+ 1fe0:3c5,306+ 1fe1:3c5,304+ 1fe2:3cb,300+ 1fe3:3b0 1fe4:3c1,313+ 1fe5:3c1,314+ 1fe6' +
    ':3c5,342+ 1fe7:3cb,342+ 1fe8:3a5,306+ 1fe9:3a5,304+ 1fea:3a5,300+ 1feb:38e 1fec:3a1,314+ 1fed:a8,300' +
    '+ 1fee:385 1fef:60 1ff2:1f7c,345+ 1ff3:3c9,345+ 1ff4:3ce,345+ 1ff6:3c9,342+ 1ff7:1ff6,345+ 1ff8:39f,' +
    '300+ 1ff9:38c 1ffa:3a9,300+ 1ffb:38f 1ffc:3a9,345+ 1ffd:b4 2000:2002 2001:2003 2126:3a9 212a:4b 212b' +
    ':c5 219a:2190,338+ 219b:2192,338+ 21ae:2194,338+ 21cd:21d0,338+ 21ce:21d4,338+ 21cf:21d2,338+ 2204:2' +
    '203,338+ 2209:2208,338+ 220c:220b,338+ 2224:2223,338+ 2226:2225,338+ 2241:223c,338+ 2244:2243,338+ 2' +
    '247:2245,338+ 2249:2248,338+ 2260:3d,338+ 2262:2261,338+ 226d:224d,338+ 226e:3c,338+ 226f:3e,338+ 22' +
    '70:2264,338+ 2271:2265,338+ 2274:2272,338+ 2275:2273,338+ 2278:2276,338+ 2279:2277,338+ 2280:227a,33' +
    '8+ 2281:227b,338+ 2284:2282,338+ 2285:2283,338+ 2288:2286,338+ 2289:2287,338+ 22ac:22a2,338+ 22ad:22' +
    'a8,338+ 22ae:22a9,338+ 22af:22ab,338+ 22e0:227c,338+ 22e1:227d,338+ 22e2:2291,338+ 22e3:2292,338+ 22' +
    'ea:22b2,338+ 22eb:22b3,338+ 22ec:22b4,338+ 22ed:22b5,338+ 2329:3008 232a:3009 2adc:2add,338 304c:304' +
    'b,3099+ 304e:304d,3099+ 3050:304f,3099+ 3052:3051,3099+ 3054:3053,3099+ 3056:3055,3099+ 3058:3057,30' +
    '99+ 305a:3059,3099+ 305c:305b,3099+ 305e:305d,3099+ 3060:305f,3099+ 3062:3061,3099+ 3065:3064,3099+ ' +
    '3067:3066,3099+ 3069:3068,3099+ 3070:306f,3099+ 3071:306f,309a+ 3073:3072,3099+ 3074:3072,309a+ 3076' +
    ':3075,3099+ 3077:3075,309a+ 3079:3078,3099+ 307a:3078,309a+ 307c:307b,3099+ 307d:307b,309a+ 3094:304' +
    '6,3099+ 309e:309d,3099+ 30ac:30ab,3099+ 30ae:30ad,3099+ 30b0:30af,3099+ 30b2:30b1,3099+ 30b4:30b3,30' +
    '99+ 30b6:30b5,3099+ 30b8:30b7,3099+ 30ba:30b9,3099+ 30bc:30bb,3099+ 30be:30bd,3099+ 30c0:30bf,3099+ ' +
    '30c2:30c1,3099+ 30c5:30c4,3099+ 30c7:30c6,3099+ 30c9:30c8,3099+ 30d0:30cf,3099+ 30d1:30cf,309a+ 30d3' +
    ':30d2,3099+ 30d4:30d2,309a+ 30d6:30d5,3099+ 30d7:30d5,309a+ 30d9:30d8,3099+ 30da:30d8,309a+ 30dc:30d' +
    'b,3099+ 30dd:30db,309a+ 30f4:30a6,3099+ 30f7:30ef,3099+ 30f8:30f0,3099+ 30f9:30f1,3099+ 30fa:30f2,30' +
    '99+ 30fe:30fd,3099+ f900:8c48 f901:66f4 f902:8eca f903:8cc8 f904:6ed1 f905:4e32 f906:53e5 f907:9f9c ' +
    'f908:9f9c f909:5951 f90a:91d1 f90b:5587 f90c:5948 f90d:61f6 f90e:7669 f90f:7f85 f910:863f f911:87ba ' +
    'f912:88f8 f913:908f f914:6a02 f915:6d1b f916:70d9 f917:73de f918:843d f919:916a f91a:99f1 f91b:4e82 ' +
    'f91c:5375 f91d:6b04 f91e:721b f91f:862d f920:9e1e f921:5d50 f922:6feb f923:85cd f924:8964 f925:62c9 ' +
    'f926:81d8 f927:881f f928:5eca f929:6717 f92a:6d6a f92b:72fc f92c:90ce f92d:4f86 f92e:51b7 f92f:52de ' +
    'f930:64c4 f931:6ad3 f932:7210 f933:76e7 f934:8001 f935:8606 f936:865c f937:8def f938:9732 f939:9b6f ' +
    'f93a:9dfa f93b:788c f93c:797f f93d:7da0 f93e:83c9 f93f:9304 f940:9e7f f941:8ad6 f942:58df f943:5f04 ' +
    'f944:7c60 f945:807e f946:7262 f947:78ca f948:8cc2 f949:96f7 f94a:58d8 f94b:5c62 f94c:6a13 f94d:6dda ' +
    'f94e:6f0f f94f:7d2f f950:7e37 f951:964b f952:52d2 f953:808b f954:51dc f955:51cc f956:7a1c f957:7dbe ' +
    'f958:83f1 f959:9675 f95a:8b80 f95b:62cf f95c:6a02 f95d:8afe f95e:4e39 f95f:5be7 f960:6012 f961:7387 ' +
    'f962:7570 f963:5317 f964:78fb f965:4fbf f966:5fa9 f967:4e0d f968:6ccc f969:6578 f96a:7d22 f96b:53c3 ' +
    'f96c:585e f96d:7701 f96e:8449 f96f:8aaa f970:6bba f971:8fb0 f972:6c88 f973:62fe f974:82e5 f975:63a0 ' +
    'f976:7565 f977:4eae f978:5169 f979:51c9 f97a:6881 f97b:7ce7 f97c:826f f97d:8ad2 f97e:91cf f97f:52f5 ' +
    'f980:5442 f981:5973 f982:5eec f983:65c5 f984:6ffe f985:792a f986:95ad f987:9a6a f988:9e97 f989:9ece ' +
    'f98a:529b f98b:66c6 f98c:6b77 f98d:8f62 f98e:5e74 f98f:6190 f990:6200 f991:649a f992:6f23 f993:7149 ' +
    'f994:7489 f995:79ca f996:7df4 f997:806f f998:8f26 f999:84ee f99a:9023 f99b:934a f99c:5217 f99d:52a3 ' +
    'f99e:54bd f99f:70c8 f9a0:88c2 f9a1:8aaa f9a2:5ec9 f9a3:5ff5 f9a4:637b f9a5:6bae f9a6:7c3e f9a7:7375 ' +
    'f9a8:4ee4 f9a9:56f9 f9aa:5be7 f9ab:5dba f9ac:601c f9ad:73b2 f9ae:7469 f9af:7f9a f9b0:8046 f9b1:9234 ' +
    'f9b2:96f6 f9b3:9748 f9b4:9818 f9b5:4f8b f9b6:79ae f9b7:91b4 f9b8:96b8 f9b9:60e1 f9ba:4e86 f9bb:50da ' +
    'f9bc:5bee f9bd:5c3f f9be:6599 f9bf:6a02 f9c0:71ce f9c1:7642 f9c2:84fc f9c3:907c f9c4:9f8d f9c5:6688 ' +
    'f9c6:962e f9c7:5289 f9c8:677b f9c9:67f3 f9ca:6d41 f9cb:6e9c f9cc:7409 f9cd:7559 f9ce:786b f9cf:7d10 ' +
    'f9d0:985e f9d1:516d f9d2:622e f9d3:9678 f9d4:502b f9d5:5d19 f9d6:6dea f9d7:8f2a f9d8:5f8b f9d9:6144 ' +
    'f9da:6817 f9db:7387 f9dc:9686 f9dd:5229 f9de:540f f9df:5c65 f9e0:6613 f9e1:674e f9e2:68a8 f9e3:6ce5 ' +
    'f9e4:7406 f9e5:75e2 f9e6:7f79 f9e7:88cf f9e8:88e1 f9e9:91cc f9ea:96e2 f9eb:533f f9ec:6eba f9ed:541d ' +
    'f9ee:71d0 f9ef:7498 f9f0:85fa f9f1:96a3 f9f2:9c57 f9f3:9e9f f9f4:6797 f9f5:6dcb f9f6:81e8 f9f7:7acb ' +
    'f9f8:7b20 f9f9:7c92 f9fa:72c0 f9fb:7099 f9fc:8b58 f9fd:4ec0 f9fe:8336 f9ff:523a fa00:5207 fa01:5ea6 ' +
    'fa02:62d3 fa03:7cd6 fa04:5b85 fa05:6d1e fa06:66b4 fa07:8f3b fa08:884c fa09:964d fa0a:898b fa0b:5ed3 ' +
    'fa0c:5140 fa0d:55c0 fa10:585a fa12:6674 fa15:51de fa16:732a fa17:76ca fa18:793c fa19:795e fa1a:7965 ' +
    'fa1b:798f fa1c:9756 fa1d:7cbe fa1e:7fbd fa20:8612 fa22:8af8 fa25:9038 fa26:90fd fa2a:98ef fa2b:98fc ' +
    'fa2c:9928 fa2d:9db4 fa2e:90de fa2f:96b7 fa30:4fae fa31:50e7 fa32:514d fa33:52c9 fa34:52e4 fa35:5351 ' +
    'fa36:559d fa37:5606 fa38:5668 fa39:5840 fa3a:58a8 fa3b:5c64 fa3c:5c6e fa3d:6094 fa3e:6168 fa3f:618e ' +
    'fa40:61f2 fa41:654f fa42:65e2 fa43:6691 fa44:6885 fa45:6d77 fa46:6e1a fa47:6f22 fa48:716e fa49:722b ' +
    'fa4a:7422 fa4b:7891 fa4c:793e fa4d:7949 fa4e:7948 fa4f:7950 fa50:7956 fa51:795d fa52:798d fa53:798e ' +
    'fa54:7a40 fa55:7a81 fa56:7bc0 fa57:7df4 fa58:7e09 fa59:7e41 fa5a:7f72 fa5b:8005 fa5c:81ed fa5d:8279 ' +
    'fa5e:8279 fa5f:8457 fa60:8910 fa61:8996 fa62:8b01 fa63:8b39 fa64:8cd3 fa65:8d08 fa66:8fb6 fa67:9038 ' +
    'fa68:96e3 fa69:97ff fa6a:983b fa6b:6075 fa6c:242ee fa6d:8218 fa70:4e26 fa71:51b5 fa72:5168 fa73:4f80' +
    ' fa74:5145 fa75:5180 fa76:52c7 fa77:52fa fa78:559d fa79:5555 fa7a:5599 fa7b:55e2 fa7c:585a fa7d:58b3' +
    ' fa7e:5944 fa7f:5954 fa80:5a62 fa81:5b28 fa82:5ed2 fa83:5ed9 fa84:5f69 fa85:5fad fa86:60d8 fa87:614e' +
    ' fa88:6108 fa89:618e fa8a:6160 fa8b:61f2 fa8c:6234 fa8d:63c4 fa8e:641c fa8f:6452 fa90:6556 fa91:6674' +
    ' fa92:6717 fa93:671b fa94:6756 fa95:6b79 fa96:6bba fa97:6d41 fa98:6edb fa99:6ecb fa9a:6f22 fa9b:701e' +
    ' fa9c:716e fa9d:77a7 fa9e:7235 fa9f:72af faa0:732a faa1:7471 faa2:7506 faa3:753b faa4:761d faa5:761f' +
    ' faa6:76ca faa7:76db faa8:76f4 faa9:774a faaa:7740 faab:78cc faac:7ab1 faad:7bc0 faae:7c7b faaf:7d5b' +
    ' fab0:7df4 fab1:7f3e fab2:8005 fab3:8352 fab4:83ef fab5:8779 fab6:8941 fab7:8986 fab8:8996 fab9:8abf' +
    ' faba:8af8 fabb:8acb fabc:8b01 fabd:8afe fabe:8aed fabf:8b39 fac0:8b8a fac1:8d08 fac2:8f38 fac3:9072' +
    ' fac4:9199 fac5:9276 fac6:967c fac7:96e3 fac8:9756 fac9:97db faca:97ff facb:980b facc:983b facd:9b12' +
    ' face:9f9c facf:2284a fad0:22844 fad1:233d5 fad2:3b9d fad3:4018 fad4:4039 fad5:25249 fad6:25cd0 fad7' +
    ':27ed3 fad8:9f43 fad9:9f8e fb1d:5d9,5b4 fb1f:5f2,5b7 fb2a:5e9,5c1 fb2b:5e9,5c2 fb2c:fb49,5c1 fb2d:fb' +
    '49,5c2 fb2e:5d0,5b7 fb2f:5d0,5b8 fb30:5d0,5bc fb31:5d1,5bc fb32:5d2,5bc fb33:5d3,5bc fb34:5d4,5bc fb' +
    '35:5d5,5bc fb36:5d6,5bc fb38:5d8,5bc fb39:5d9,5bc fb3a:5da,5bc fb3b:5db,5bc fb3c:5dc,5bc fb3e:5de,5b' +
    'c fb40:5e0,5bc fb41:5e1,5bc fb43:5e3,5bc fb44:5e4,5bc fb46:5e6,5bc fb47:5e7,5bc fb48:5e8,5bc fb49:5e' +
    '9,5bc fb4a:5ea,5bc fb4b:5d5,5b9 fb4c:5d1,5bf fb4d:5db,5bf fb4e:5e4,5bf 105c9:105d2,307+ 105e4:105da,' +
    '307+ 1109a:11099,110ba+ 1109c:1109b,110ba+ 110ab:110a5,110ba+ 1112e:11131,11127+ 1112f:11132,11127+ ' +
    '1134b:11347,1133e+ 1134c:11347,11357+ 11383:11382,113c9+ 11385:11384,113bb+ 1138e:1138b,113c2+ 11391' +
    ':11390,113c9+ 113c5:113c2,113c2+ 113c7:113c2,113b8+ 113c8:113c2,113c9+ 114bb:114b9,114ba+ 114bc:114b' +
    '9,114b0+ 114be:114b9,114bd+ 115ba:115b8,115af+ 115bb:115b9,115af+ 11938:11935,11930+ 16121:1611e,161' +
    '1e+ 16122:1611e,16129+ 16123:1611e,1611f+ 16124:16129,1611f+ 16125:1611e,16120+ 16126:16121,1611f+ 1' +
    '6127:16122,1611f+ 16128:16121,16120+ 16d68:16d67,16d67+ 16d69:16d63,16d67+ 16d6a:16d69,16d67+ 1d15e:' +
    '1d157,1d165 1d15f:1d158,1d165 1d160:1d15f,1d16e 1d161:1d15f,1d16f 1d162:1d15f,1d170 1d163:1d15f,1d17' +
    '1 1d164:1d15f,1d172 1d1bb:1d1b9,1d165 1d1bc:1d1ba,1d165 1d1bd:1d1bb,1d16e 1d1be:1d1bc,1d16e 1d1bf:1d' +
    '1bb,1d16f 1d1c0:1d1bc,1d16f 2f800:4e3d 2f801:4e38 2f802:4e41 2f803:20122 2f804:4f60 2f805:4fae 2f806' +
    ':4fbb 2f807:5002 2f808:507a 2f809:5099 2f80a:50e7 2f80b:50cf 2f80c:349e 2f80d:2063a 2f80e:514d 2f80f' +
    ':5154 2f810:5164 2f811:5177 2f812:2051c 2f813:34b9 2f814:5167 2f815:518d 2f816:2054b 2f817:5197 2f81' +
    '8:51a4 2f819:4ecc 2f81a:51ac 2f81b:51b5 2f81c:291df 2f81d:51f5 2f81e:5203 2f81f:34df 2f820:523b 2f82' +
    '1:5246 2f822:5272 2f823:5277 2f824:3515 2f825:52c7 2f826:52c9 2f827:52e4 2f828:52fa 2f829:5305 2f82a' +
    ':5306 2f82b:5317 2f82c:5349 2f82d:5351 2f82e:535a 2f82f:5373 2f830:537d 2f831:537f 2f832:537f 2f833:' +
    '537f 2f834:20a2c 2f835:7070 2f836:53ca 2f837:53df 2f838:20b63 2f839:53eb 2f83a:53f1 2f83b:5406 2f83c' +
    ':549e 2f83d:5438 2f83e:5448 2f83f:5468 2f840:54a2 2f841:54f6 2f842:5510 2f843:5553 2f844:5563 2f845:' +
    '5584 2f846:5584 2f847:5599 2f848:55ab 2f849:55b3 2f84a:55c2 2f84b:5716 2f84c:5606 2f84d:5717 2f84e:5' +
    '651 2f84f:5674 2f850:5207 2f851:58ee 2f852:57ce 2f853:57f4 2f854:580d 2f855:578b 2f856:5832 2f857:58' +
    '31 2f858:58ac 2f859:214e4 2f85a:58f2 2f85b:58f7 2f85c:5906 2f85d:591a 2f85e:5922 2f85f:5962 2f860:21' +
    '6a8 2f861:216ea 2f862:59ec 2f863:5a1b 2f864:5a27 2f865:59d8 2f866:5a66 2f867:36ee 2f868:36fc 2f869:5' +
    'b08 2f86a:5b3e 2f86b:5b3e 2f86c:219c8 2f86d:5bc3 2f86e:5bd8 2f86f:5be7 2f870:5bf3 2f871:21b18 2f872:' +
    '5bff 2f873:5c06 2f874:5f53 2f875:5c22 2f876:3781 2f877:5c60 2f878:5c6e 2f879:5cc0 2f87a:5c8d 2f87b:2' +
    '1de4 2f87c:5d43 2f87d:21de6 2f87e:5d6e 2f87f:5d6b 2f880:5d7c 2f881:5de1 2f882:5de2 2f883:382f 2f884:' +
    '5dfd 2f885:5e28 2f886:5e3d 2f887:5e69 2f888:3862 2f889:22183 2f88a:387c 2f88b:5eb0 2f88c:5eb3 2f88d:' +
    '5eb6 2f88e:5eca 2f88f:2a392 2f890:5efe 2f891:22331 2f892:22331 2f893:8201 2f894:5f22 2f895:5f22 2f89' +
    '6:38c7 2f897:232b8 2f898:261da 2f899:5f62 2f89a:5f6b 2f89b:38e3 2f89c:5f9a 2f89d:5fcd 2f89e:5fd7 2f8' +
    '9f:5ff9 2f8a0:6081 2f8a1:393a 2f8a2:391c 2f8a3:6094 2f8a4:226d4 2f8a5:60c7 2f8a6:6148 2f8a7:614c 2f8' +
    'a8:614e 2f8a9:614c 2f8aa:617a 2f8ab:618e 2f8ac:61b2 2f8ad:61a4 2f8ae:61af 2f8af:61de 2f8b0:61f2 2f8b' +
    '1:61f6 2f8b2:6210 2f8b3:621b 2f8b4:625d 2f8b5:62b1 2f8b6:62d4 2f8b7:6350 2f8b8:22b0c 2f8b9:633d 2f8b' +
    'a:62fc 2f8bb:6368 2f8bc:6383 2f8bd:63e4 2f8be:22bf1 2f8bf:6422 2f8c0:63c5 2f8c1:63a9 2f8c2:3a2e 2f8c' +
    '3:6469 2f8c4:647e 2f8c5:649d 2f8c6:6477 2f8c7:3a6c 2f8c8:654f 2f8c9:656c 2f8ca:2300a 2f8cb:65e3 2f8c' +
    'c:66f8 2f8cd:6649 2f8ce:3b19 2f8cf:6691 2f8d0:3b08 2f8d1:3ae4 2f8d2:5192 2f8d3:5195 2f8d4:6700 2f8d5' +
    ':669c 2f8d6:80ad 2f8d7:43d9 2f8d8:6717 2f8d9:671b 2f8da:6721 2f8db:675e 2f8dc:6753 2f8dd:233c3 2f8de' +
    ':3b49 2f8df:67fa 2f8e0:6785 2f8e1:6852 2f8e2:6885 2f8e3:2346d 2f8e4:688e 2f8e5:681f 2f8e6:6914 2f8e7' +
    ':3b9d 2f8e8:6942 2f8e9:69a3 2f8ea:69ea 2f8eb:6aa8 2f8ec:236a3 2f8ed:6adb 2f8ee:3c18 2f8ef:6b21 2f8f0' +
    ':238a7 2f8f1:6b54 2f8f2:3c4e 2f8f3:6b72 2f8f4:6b9f 2f8f5:6bba 2f8f6:6bbb 2f8f7:23a8d 2f8f8:21d0b 2f8' +
    'f9:23afa 2f8fa:6c4e 2f8fb:23cbc 2f8fc:6cbf 2f8fd:6ccd 2f8fe:6c67 2f8ff:6d16 2f900:6d3e 2f901:6d77 2f' +
    '902:6d41 2f903:6d69 2f904:6d78 2f905:6d85 2f906:23d1e 2f907:6d34 2f908:6e2f 2f909:6e6e 2f90a:3d33 2f' +
    '90b:6ecb 2f90c:6ec7 2f90d:23ed1 2f90e:6df9 2f90f:6f6e 2f910:23f5e 2f911:23f8e 2f912:6fc6 2f913:7039 ' +
    '2f914:701e 2f915:701b 2f916:3d96 2f917:704a 2f918:707d 2f919:7077 2f91a:70ad 2f91b:20525 2f91c:7145 ' +
    '2f91d:24263 2f91e:719c 2f91f:243ab 2f920:7228 2f921:7235 2f922:7250 2f923:24608 2f924:7280 2f925:729' +
    '5 2f926:24735 2f927:24814 2f928:737a 2f929:738b 2f92a:3eac 2f92b:73a5 2f92c:3eb8 2f92d:3eb8 2f92e:74' +
    '47 2f92f:745c 2f930:7471 2f931:7485 2f932:74ca 2f933:3f1b 2f934:7524 2f935:24c36 2f936:753e 2f937:24' +
    'c92 2f938:7570 2f939:2219f 2f93a:7610 2f93b:24fa1 2f93c:24fb8 2f93d:25044 2f93e:3ffc 2f93f:4008 2f94' +
    '0:76f4 2f941:250f3 2f942:250f2 2f943:25119 2f944:25133 2f945:771e 2f946:771f 2f947:771f 2f948:774a 2' +
    'f949:4039 2f94a:778b 2f94b:4046 2f94c:4096 2f94d:2541d 2f94e:784e 2f94f:788c 2f950:78cc 2f951:40e3 2' +
    'f952:25626 2f953:7956 2f954:2569a 2f955:256c5 2f956:798f 2f957:79eb 2f958:412f 2f959:7a40 2f95a:7a4a' +
    ' 2f95b:7a4f 2f95c:2597c 2f95d:25aa7 2f95e:25aa7 2f95f:7aee 2f960:4202 2f961:25bab 2f962:7bc6 2f963:7' +
    'bc9 2f964:4227 2f965:25c80 2f966:7cd2 2f967:42a0 2f968:7ce8 2f969:7ce3 2f96a:7d00 2f96b:25f86 2f96c:' +
    '7d63 2f96d:4301 2f96e:7dc7 2f96f:7e02 2f970:7e45 2f971:4334 2f972:26228 2f973:26247 2f974:4359 2f975' +
    ':262d9 2f976:7f7a 2f977:2633e 2f978:7f95 2f979:7ffa 2f97a:8005 2f97b:264da 2f97c:26523 2f97d:8060 2f' +
    '97e:265a8 2f97f:8070 2f980:2335f 2f981:43d5 2f982:80b2 2f983:8103 2f984:440b 2f985:813e 2f986:5ab5 2' +
    'f987:267a7 2f988:267b5 2f989:23393 2f98a:2339c 2f98b:8201 2f98c:8204 2f98d:8f9e 2f98e:446b 2f98f:829' +
    '1 2f990:828b 2f991:829d 2f992:52b3 2f993:82b1 2f994:82b3 2f995:82bd 2f996:82e6 2f997:26b3c 2f998:82e' +
    '5 2f999:831d 2f99a:8363 2f99b:83ad 2f99c:8323 2f99d:83bd 2f99e:83e7 2f99f:8457 2f9a0:8353 2f9a1:83ca' +
    ' 2f9a2:83cc 2f9a3:83dc 2f9a4:26c36 2f9a5:26d6b 2f9a6:26cd5 2f9a7:452b 2f9a8:84f1 2f9a9:84f3 2f9aa:85' +
    '16 2f9ab:273ca 2f9ac:8564 2f9ad:26f2c 2f9ae:455d 2f9af:4561 2f9b0:26fb1 2f9b1:270d2 2f9b2:456b 2f9b3' +
    ':8650 2f9b4:865c 2f9b5:8667 2f9b6:8669 2f9b7:86a9 2f9b8:8688 2f9b9:870e 2f9ba:86e2 2f9bb:8779 2f9bc:' +
    '8728 2f9bd:876b 2f9be:8786 2f9bf:45d7 2f9c0:87e1 2f9c1:8801 2f9c2:45f9 2f9c3:8860 2f9c4:8863 2f9c5:2' +
    '7667 2f9c6:88d7 2f9c7:88de 2f9c8:4635 2f9c9:88fa 2f9ca:34bb 2f9cb:278ae 2f9cc:27966 2f9cd:46be 2f9ce' +
    ':46c7 2f9cf:8aa0 2f9d0:8aed 2f9d1:8b8a 2f9d2:8c55 2f9d3:27ca8 2f9d4:8cab 2f9d5:8cc1 2f9d6:8d1b 2f9d7' +
    ':8d77 2f9d8:27f2f 2f9d9:20804 2f9da:8dcb 2f9db:8dbc 2f9dc:8df0 2f9dd:208de 2f9de:8ed4 2f9df:8f38 2f9' +
    'e0:285d2 2f9e1:285ed 2f9e2:9094 2f9e3:90f1 2f9e4:9111 2f9e5:2872e 2f9e6:911b 2f9e7:9238 2f9e8:92d7 2' +
    'f9e9:92d8 2f9ea:927c 2f9eb:93f9 2f9ec:9415 2f9ed:28bfa 2f9ee:958b 2f9ef:4995 2f9f0:95b7 2f9f1:28d77 ' +
    '2f9f2:49e6 2f9f3:96c3 2f9f4:5db2 2f9f5:9723 2f9f6:29145 2f9f7:2921a 2f9f8:4a6e 2f9f9:4a76 2f9fa:97e0' +
    ' 2f9fb:2940a 2f9fc:4ab2 2f9fd:29496 2f9fe:980b 2f9ff:980b 2fa00:9829 2fa01:295b6 2fa02:98e2 2fa03:4b' +
    '33 2fa04:9929 2fa05:99a7 2fa06:99c2 2fa07:99fe 2fa08:4bce 2fa09:29b30 2fa0a:9b12 2fa0b:9c40 2fa0c:9c' +
    'fd 2fa0d:4cce 2fa0e:4ced 2fa0f:9d67 2fa10:2a0ce 2fa11:4cf8 2fa12:2a105 2fa13:2a20e 2fa14:2a291 2fa15' +
    ':9ebb 2fa16:4d56 2fa17:9ef9 2fa18:9efe 2fa19:9f05 2fa1a:9f0f 2fa1b:9f16 2fa1c:9f3b 2fa1d:2a600 '
  );
  const NFC_CLASSES = (
    '300-314:230 315:232 316-319:220 31a:232 31b:216 31c-320:220 321-322:202 323-326:220 327-328:202 329-' +
    '333:220 334-338:1 339-33c:220 33d-344:230 345:240 346:230 347-349:220 34a-34c:230 34d-34e:220 350-35' +
    '2:230 353-356:220 357:230 358:232 359-35a:220 35b:230 35c:233 35d-35e:234 35f:233 360-361:234 362:23' +
    '3 363-36f:230 483-487:230 591:220 592-595:230 596:220 597-599:230 59a:222 59b:220 59c-5a1:230 5a2-5a' +
    '7:220 5a8-5a9:230 5aa:220 5ab-5ac:230 5ad:222 5ae:228 5af:230 5b0:10 5b1:11 5b2:12 5b3:13 5b4:14 5b5' +
    ':15 5b6:16 5b7:17 5b8:18 5b9-5ba:19 5bb:20 5bc:21 5bd:22 5bf:23 5c1:24 5c2:25 5c4:230 5c5:220 5c7:18' +
    ' 610-617:230 618:30 619:31 61a:32 64b:27 64c:28 64d:29 64e:30 64f:31 650:32 651:33 652:34 653-654:23' +
    '0 655-656:220 657-65b:230 65c:220 65d-65e:230 65f:220 670:35 6d6-6dc:230 6df-6e2:230 6e3:220 6e4:230' +
    ' 6e7-6e8:230 6ea:220 6eb-6ec:230 6ed:220 711:36 730:230 731:220 732-733:230 734:220 735-736:230 737-' +
    '739:220 73a:230 73b-73c:220 73d:230 73e:220 73f-741:230 742:220 743:230 744:220 745:230 746:220 747:' +
    '230 748:220 749-74a:230 7eb-7f1:230 7f2:220 7f3:230 7fd:220 816-819:230 81b-823:230 825-827:230 829-' +
    '82d:230 859-85b:220 897-898:230 899-89b:220 89c-89f:230 8ca-8ce:230 8cf-8d3:220 8d4-8e1:230 8e3:220 ' +
    '8e4-8e5:230 8e6:220 8e7-8e8:230 8e9:220 8ea-8ec:230 8ed-8ef:220 8f0:27 8f1:28 8f2:29 8f3-8f5:230 8f6' +
    ':220 8f7-8f8:230 8f9-8fa:220 8fb-8ff:230 93c:7 94d:9 951:230 952:220 953-954:230 9bc:7 9cd:9 9fe:230' +
    ' a3c:7 a4d:9 abc:7 acd:9 b3c:7 b4d:9 bcd:9 c3c:7 c4d:9 c55:84 c56:91 cbc:7 ccd:9 d3b-d3c:9 d4d:9 dca' +
    ':9 e38-e39:103 e3a:9 e48-e4b:107 eb8-eb9:118 eba:9 ec8-ecb:122 f18-f19:220 f35:220 f37:220 f39:216 f' +
    '71:129 f72:130 f74:132 f7a-f7d:130 f80:130 f82-f83:230 f84:9 f86-f87:230 fc6:220 1037:7 1039-103a:9 ' +
    '108d:220 135d-135f:230 1714-1715:9 1734:9 17d2:9 17dd:230 18a9:228 1939:222 193a:230 193b:220 1a17:2' +
    '30 1a18:220 1a60:9 1a75-1a7c:230 1a7f:220 1ab0-1ab4:230 1ab5-1aba:220 1abb-1abc:230 1abd:220 1abf-1a' +
    'c0:220 1ac1-1ac2:230 1ac3-1ac4:220 1ac5-1ac9:230 1aca:220 1acb-1ace:230 1b34:7 1b44:9 1b6b:230 1b6c:' +
    '220 1b6d-1b73:230 1baa-1bab:9 1be6:7 1bf2-1bf3:9 1c37:7 1cd0-1cd2:230 1cd4:1 1cd5-1cd9:220 1cda-1cdb' +
    ':230 1cdc-1cdf:220 1ce0:230 1ce2-1ce8:1 1ced:220 1cf4:230 1cf8-1cf9:230 1dc0-1dc1:230 1dc2:220 1dc3-' +
    '1dc9:230 1dca:220 1dcb-1dcc:230 1dcd:234 1dce:214 1dcf:220 1dd0:202 1dd1-1df5:230 1df6:232 1df7-1df8' +
    ':228 1df9:220 1dfa:218 1dfb:230 1dfc:233 1dfd:220 1dfe:230 1dff:220 20d0-20d1:230 20d2-20d3:1 20d4-2' +
    '0d7:230 20d8-20da:1 20db-20dc:230 20e1:230 20e5-20e6:1 20e7:230 20e8:220 20e9:230 20ea-20eb:1 20ec-2' +
    '0ef:220 20f0:230 2cef-2cf1:230 2d7f:9 2de0-2dff:230 302a:218 302b:228 302c:232 302d:222 302e-302f:22' +
    '4 3099-309a:8 a66f:230 a674-a67d:230 a69e-a69f:230 a6f0-a6f1:230 a806:9 a82c:9 a8c4:9 a8e0-a8f1:230 ' +
    'a92b-a92d:220 a953:9 a9b3:7 a9c0:9 aab0:230 aab2-aab3:230 aab4:220 aab7-aab8:230 aabe-aabf:230 aac1:' +
    '230 aaf6:9 abed:9 fb1e:26 fe20-fe26:230 fe27-fe2d:220 fe2e-fe2f:230 101fd:220 102e0:220 10376-1037a:' +
    '230 10a0d:220 10a0f:230 10a38:230 10a39:1 10a3a:220 10a3f:9 10ae5:230 10ae6:220 10d24-10d27:230 10d6' +
    '9-10d6d:230 10eab-10eac:230 10efd-10eff:220 10f46-10f47:220 10f48-10f4a:230 10f4b:220 10f4c:230 10f4' +
    'd-10f50:220 10f82:230 10f83:220 10f84:230 10f85:220 11046:9 11070:9 1107f:9 110b9:9 110ba:7 11100-11' +
    '102:230 11133-11134:9 11173:7 111c0:9 111ca:7 11235:9 11236:7 112e9:7 112ea:9 1133b-1133c:7 1134d:9 ' +
    '11366-1136c:230 11370-11374:230 113ce-113d0:9 11442:9 11446:7 1145e:230 114c2:9 114c3:7 115bf:9 115c' +
    '0:7 1163f:9 116b6:9 116b7:7 1172b:9 11839:9 1183a:7 1193d-1193e:9 11943:7 119e0:9 11a34:9 11a47:9 11' +
    'a99:9 11c3f:9 11d42:7 11d44-11d45:9 11d97:9 11f41-11f42:9 1612f:9 16af0-16af4:1 16b30-16b36:230 16ff' +
    '0-16ff1:6 1bc9e:1 1d165-1d166:216 1d167-1d169:1 1d16d:226 1d16e-1d172:216 1d17b-1d182:220 1d185-1d18' +
    '9:230 1d18a-1d18b:220 1d1aa-1d1ad:230 1d242-1d244:230 1e000-1e006:230 1e008-1e018:230 1e01b-1e021:23' +
    '0 1e023-1e024:230 1e026-1e02a:230 1e08f:230 1e130-1e136:230 1e2ae:230 1e2ec-1e2ef:230 1e4ec-1e4ed:23' +
    '2 1e4ee:220 1e4ef:230 1e5ee:230 1e5ef:220 1e8d0-1e8d6:220 1e944-1e949:230 1e94a:7 '
  );
  // END TEXT TABLES

  // ------------------------------------------------------------------------------------------------ text

  // The names that the option encodings takes (rules 13), and the parts of ISO 8859 that \PA\ to \PI\ select (2.8).
  const ENCODING_NAMES = TEXT_CANDIDATES.concat(['iso-8859-1', 'iso-8859-4', 'iso-8859-9', 'utf-8']);
  const PARTS = { A: 'iso-8859-1', B: 'iso-8859-2', C: 'iso-8859-3', D: 'iso-8859-4', E: 'iso-8859-5',
    F: 'iso-8859-6', G: 'iso-8859-7', H: 'iso-8859-8', I: 'iso-8859-9' };
  const NON_ASCII = /[^\x00-\x7f]/;
  const DQUOTE = 34, BACKSLASH = 92;
  let textData = null;

  /** The byte tables, the classes of their characters, the alphabets and the NFC data, read once. */
  function texts() {
    if (textData !== null) return textData;
    const pages = Object.create(null);
    for (const name of Object.keys(TEXT_CODEPAGES)) {
      pages[name] = Int32Array.from(TEXT_CODEPAGES[name].trim().split(' '), (h) => (h === '-' ? -1 : parseInt(h, 16)));
    }
    const chars = new Map();
    for (const e of TEXT_CHARS.trim().split(' ')) {
      const k = e.indexOf('='), v = e.slice(k + 1);
      chars.set(parseInt(e.slice(0, k), 16), v.length === 1 ? { kind: v, script: 0, lower: 0 }
        : { kind: v[0], script: v[1] === 'L' ? 1 : v[1] === 'C' ? 2 : v[1] === 'G' ? 4 : 8, lower: parseInt(v.slice(2), 16) });
    }
    const alphabets = Object.create(null);
    for (const name of TEXT_CANDIDATES) {
      alphabets[name] = TEXT_ALPHABETS[name].map((s) => new Set(Array.from(s, (c) => c.codePointAt(0))));
    }
    const decomp = new Map(), compose = new Map(), ccc = new Map();
    for (const e of NFC_DECOMPOSITIONS.trim().split(' ')) {
      const k = e.indexOf(':'), plus = e.endsWith('+');
      const cp = parseInt(e.slice(0, k), 16), parts = e.slice(k + 1, plus ? -1 : undefined).split(',').map((h) => parseInt(h, 16));
      decomp.set(cp, parts);
      if (plus) compose.set(parts[0] * 0x110000 + parts[1], cp);
    }
    for (const e of NFC_CLASSES.trim().split(' ')) {
      const k = e.indexOf(':'), r = e.slice(0, k).split('-'), c = Number(e.slice(k + 1));
      const a = parseInt(r[0], 16), z = r.length > 1 ? parseInt(r[1], 16) : a;
      for (let cp = a; cp <= z; cp++) ccc.set(cp, c);
    }
    textData = { pages, chars, alphabets, decomp, compose, ccc };
    return textData;
  }

  // ---------------------------------------------------------------- encodings of the input (rules 2.6, 2.7)

  /** The length of the well-formed UTF-8 sequence at b[i], or 0 when there is none (Unicode table 3-7). */
  function utf8Length(b, i, e) {
    const c = b[i];
    let n, lo = 0x80, hi = 0xbf;
    if (c >= 0xc2 && c <= 0xdf) n = 2;
    else if (c >= 0xe0 && c <= 0xef) { n = 3; if (c === 0xe0) lo = 0xa0; else if (c === 0xed) hi = 0x9f; }
    else if (c >= 0xf0 && c <= 0xf4) { n = 4; if (c === 0xf0) lo = 0x90; else if (c === 0xf4) hi = 0x8f; }
    else return 0;
    if (i + n > e || b[i + 1] < lo || b[i + 1] > hi) return 0;
    for (let k = 2; k < n; k++) if ((b[i + k] & 0xc0) !== 0x80) return 0;
    return n;
  }

  /** Whether b[s, e) is well-formed UTF-8. */
  function utf8Valid(b, s, e) {
    for (let i = s; i < e;) {
      if (b[i] < 0x80) { i++; continue; }
      const n = utf8Length(b, i, e);
      if (n === 0) return false;
      i += n;
    }
    return true;
  }

  /**
   * b[s, e) as a string: in UTF-8 when `page` is null, else by the byte table. A byte that is no part of a
   * well-formed sequence, or that the table does not define, gives U+FFFD and counts in info.replaced (rules 2.6).
   */
  function decodeBytes(b, s, e, page, info, valid) {
    if (page === null && typeof TextDecoder === 'function' && (valid === true || utf8Valid(b, s, e))) {
      return new TextDecoder('utf-8', { ignoreBOM: true }).decode(b.subarray(s, e));
    }
    const parts = [], buf = new Uint16Array(8194);
    let k = 0;
    for (let i = s; i < e;) {
      if (k >= 8192) { parts.push(String.fromCharCode.apply(null, buf.subarray(0, k))); k = 0; }
      const c = b[i];
      if (c < 0x80) { buf[k++] = c; i++; continue; }
      if (page !== null) {
        const cp = page[c - 0x80];
        if (cp < 0) { buf[k++] = 0xfffd; info.replaced++; } else buf[k++] = cp;
        i++;
        continue;
      }
      const n = utf8Length(b, i, e);
      if (n === 0) { buf[k++] = 0xfffd; info.replaced++; i++; continue; }
      let cp = n === 2 ? c & 0x1f : n === 3 ? c & 0x0f : c & 0x07;
      for (let j = 1; j < n; j++) cp = (cp << 6) | (b[i + j] & 0x3f);
      if (cp > 0xffff) { cp -= 0x10000; buf[k++] = 0xd800 + (cp >> 10); buf[k++] = 0xdc00 + (cp & 0x3ff); } else buf[k++] = cp;
      i += n;
    }
    parts.push(String.fromCharCode.apply(null, buf.subarray(0, k)));
    return parts.length === 1 ? parts[0] : parts.join('');
  }

  /** The contents of the strings outside comments, as pairs of offsets [start, end) (rules 2.2, 2.3). */
  function byteStrings(b) {
    const out = [], n = b.length;
    for (let i = 0; i < n; i++) {
      const c = b[i];
      if (c === QUOTE) {
        let j = i + 1;
        for (;;) {
          while (j < n && b[j] !== QUOTE) j++;
          if (j + 1 < n && b[j + 1] === QUOTE) { j += 2; continue; }
          break;
        }
        if (j >= n) break;
        out.push(i + 1, j);
        i = j;
      } else if (c === SLASH && b[i + 1] === STAR) {
        let j = i + 2;
        while (j + 1 < n && !(b[j] === STAR && b[j + 1] === SLASH)) j++;
        i = j + 1;
      }
    }
    return out;
  }

  /** The score of a single-byte encoding for the bytes of one string (rules 2.7). */
  function scoreString(b, s, e, page, alphabets, chars) {
    let score = 0, n = 0, scripts = 0, lowers = [], prevLower = false, flips = 0;
    const flush = () => {
      if (n > 0) {
        if ((scripts & (scripts - 1)) !== 0) score -= 10 * n;
        else score += alphabets.some((set) => lowers.every((c) => set.has(c))) ? 10 * n : n;
      }
      score -= 5 * flips;
      n = 0; scripts = 0; lowers = []; prevLower = false; flips = 0;
    };
    for (let i = s; i < e; i++) {
      const c = b[i];
      let kind;
      if (c < 0x80) {
        if (c >= 65 && c <= 90) kind = 'u';
        else if (c >= 97 && c <= 122) kind = 'l';
        else { flush(); continue; }
        scripts |= 1;
      } else {
        const cp = page[c - 0x80], ch = cp < 0 ? null : chars.get(cp);
        if (ch === null || ch.kind === 'x') { score -= 100; flush(); continue; }
        if (ch.kind === 'c') { flush(); continue; }
        if (ch.kind === 's') { score -= 2; flush(); continue; }
        kind = ch.kind;
        scripts |= ch.script;
        n++;
        lowers.push(ch.lower);
      }
      if (kind === 'u' && prevLower) flips++;
      prevLower = kind === 'l';
    }
    flush();
    return score;
  }

  /**
   * Reads a file given as bytes: its encoding, given or decided per file (rules 2.6), and its text.
   * @returns {{text: string, info: {encoding: string, certain: boolean, mixed: boolean, replaced: number}}}
   */
  function readBytes(b, given) {
    const info = { encoding: 'ascii', certain: true, mixed: false, replaced: 0 };
    if (b.length >= 2 && ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff))) {
      throw parseError('UTF-16 is not supported', 1);
    }
    if (given !== undefined && given !== null) {
      if (ENCODING_NAMES.indexOf(given) < 0) throw new RangeError('Unknown encoding ' + given);
      info.encoding = given;
      return { text: decodeBytes(b, 0, b.length, given === 'utf-8' ? null : texts().pages[given], info), info };
    }
    let high = -1;
    for (let i = 0; i < b.length; i++) if (b[i] >= 0x80) { high = i; break; }
    if (high < 0 || utf8Valid(b, high, b.length)) {
      if (high >= 0) info.encoding = 'utf-8';
      return { text: decodeBytes(b, 0, b.length, null, info, true), info };
    }
    // Scored: the strings with bytes from 0x80, each marked when it is well-formed UTF-8 (rules 2.6, step 4).
    const T = texts(), spans = byteStrings(b), own = [];
    for (let k = 0; k < spans.length; k += 2) {
      const s = spans[k], e = spans[k + 1];
      let h = false;
      for (let i = s; i < e; i++) if (b[i] >= 0x80) { h = true; break; }
      if (h) own.push(s, e, utf8Valid(b, s, e) ? 1 : 0);
    }
    let best = null, bestScore = 0;
    for (const name of TEXT_CANDIDATES) {
      const page = T.pages[name], alphabets = T.alphabets[name];
      let score = 0;
      for (let k = 0; k < own.length; k += 3) if (own[k + 2] === 0) score += scoreString(b, own[k], own[k + 1], page, alphabets, T.chars);
      if (best === null || score > bestScore) { best = name; bestScore = score; }
    }
    info.encoding = best;
    info.certain = false;
    const page = T.pages[best], parts = [];
    let at = 0;
    for (let k = 0; k < own.length; k += 3) {
      if (own[k + 2] !== 1) continue;
      parts.push(decodeBytes(b, at, own[k], page, info), decodeBytes(b, own[k], own[k + 1], null, info, true));
      at = own[k + 1];
      info.mixed = true;
    }
    parts.push(decodeBytes(b, at, b.length, page, info));
    return { text: parts.join(''), info };
  }

  /** The report of rules 2.6 for an input given as text: ASCII or UTF-8, as its text would be in UTF-8. */
  function textInfo(text) {
    return { encoding: NON_ASCII.test(text) ? 'utf-8' : 'ascii', certain: true, mixed: false, replaced: 0 };
  }

  /** A string in UTF-8 bytes. */
  function encodeUtf8(s) {
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(s);
    const out = new Uint8Array(s.length * 3);
    let k = 0;
    for (let i = 0; i < s.length; i++) {
      let c = s.charCodeAt(i);
      if (c < 0x80) { out[k++] = c; continue; }
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
        const d = s.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; }
      }
      if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
      if (c < 0x800) { out[k++] = 0xc0 | (c >> 6); out[k++] = 0x80 | (c & 0x3f); }
      else if (c < 0x10000) { out[k++] = 0xe0 | (c >> 12); out[k++] = 0x80 | ((c >> 6) & 0x3f); out[k++] = 0x80 | (c & 0x3f); }
      else {
        out[k++] = 0xf0 | (c >> 18); out[k++] = 0x80 | ((c >> 12) & 0x3f);
        out[k++] = 0x80 | ((c >> 6) & 0x3f); out[k++] = 0x80 | (c & 0x3f);
      }
    }
    return out.slice(0, k);
  }

  // ---------------------------------------------------------------- normalized form (rules 2.8)

  /** The code points of s in Unicode Normalization Form C, with the tables of Unicode 16.0. */
  function nfc(s) {
    const T = texts(), cps = [];
    const SBASE = 0xac00, LBASE = 0x1100, VBASE = 0x1161, TBASE = 0x11a7, NCOUNT = 588, TCOUNT = 28;
    const decompose = (cp) => {
      if (cp >= SBASE && cp < SBASE + 11172) {
        const k = cp - SBASE;
        cps.push(LBASE + Math.floor(k / NCOUNT), VBASE + Math.floor((k % NCOUNT) / TCOUNT));
        if (k % TCOUNT !== 0) cps.push(TBASE + (k % TCOUNT));
        return;
      }
      const d = T.decomp.get(cp);
      if (d === undefined) { cps.push(cp); return; }
      for (const x of d) decompose(x);
    };
    for (const ch of s) decompose(ch.codePointAt(0));
    const cls = (cp) => T.ccc.get(cp) || 0;
    // Canonical order: a stable sort of each run of characters with a combining class above zero.
    for (let i = 1; i < cps.length; i++) {
      const c = cls(cps[i]);
      if (c === 0) continue;
      let j = i;
      while (j > 0 && cls(cps[j - 1]) > c) { const x = cps[j]; cps[j] = cps[j - 1]; cps[j - 1] = x; j--; }
    }
    const out = [];
    let starter = -1, last = 0;
    for (const cp of cps) {
      const c = cls(cp);
      if (starter >= 0 && !(out.length - 1 > starter && last >= c)) {
        const st = out[starter];
        let comp = -1;
        if (st >= LBASE && st < LBASE + 19 && cp >= VBASE && cp < VBASE + 21) {
          comp = SBASE + ((st - LBASE) * 21 + (cp - VBASE)) * TCOUNT;
        } else if (st >= SBASE && st < SBASE + 11172 && (st - SBASE) % TCOUNT === 0 && cp > TBASE && cp < TBASE + TCOUNT) {
          comp = st + (cp - TBASE);
        } else {
          const v = T.compose.get(st * 0x110000 + cp);
          if (v !== undefined) comp = v;
        }
        if (comp >= 0) { out[starter] = comp; continue; }
      }
      if (c === 0) starter = out.length;
      out.push(cp);
      last = c;
    }
    return String.fromCodePoint.apply(null, out);
  }

  /** The characters a string's content stands for, decoded (rules 2.8), not yet normalized. */
  function decodeString(s) {
    if (s.indexOf('\\') < 0) return s.indexOf("''") < 0 ? s : s.replace(/''/g, "'");
    const T = texts(), out = [];
    let page = T.pages['iso-8859-1'], i = 0;
    const n = s.length, hex = (h) => parseInt(h, 16);
    while (i < n) {
      const c = s.charCodeAt(i);
      if (c === QUOTE && s.charCodeAt(i + 1) === QUOTE) { out.push(39); i += 2; continue; }
      if (c !== BACKSLASH) { const cp = s.codePointAt(i); out.push(cp); i += cp > 0xffff ? 2 : 1; continue; }
      let m;
      if (s.charCodeAt(i + 1) === BACKSLASH) { out.push(92); i += 2; continue; }
      if ((m = /^\\S\\([\x20-\x7e])/.exec(s.slice(i, i + 4))) !== null) {
        const cp = page[m[1].charCodeAt(0)];
        out.push(cp < 0 ? 0xfffd : cp);
        i += 4;
        continue;
      }
      if ((m = /^\\P([A-I])\\/.exec(s.slice(i, i + 4))) !== null) { page = T.pages[PARTS[m[1]]]; i += 4; continue; }
      if ((m = /^\\X\\([0-9A-Fa-f]{2})/.exec(s.slice(i, i + 5))) !== null) { out.push(hex(m[1])); i += 5; continue; }
      const rest = s.slice(i);
      if ((m = /^\\X2\\((?:[0-9A-Fa-f]{4})+)\\X0\\/.exec(rest)) !== null) {
        const units = m[1].match(/.{4}/g).map(hex);
        for (let k = 0; k < units.length; k++) {
          const u = units[k];
          if (u >= 0xd800 && u <= 0xdbff && k + 1 < units.length && units[k + 1] >= 0xdc00 && units[k + 1] <= 0xdfff) {
            out.push(0x10000 + ((u - 0xd800) << 10) + (units[k + 1] - 0xdc00));
            k++;
          } else out.push(u >= 0xd800 && u <= 0xdfff ? 0xfffd : u);
        }
        i += m[0].length;
        continue;
      }
      if ((m = /^\\X4\\((?:[0-9A-Fa-f]{8})+)\\X0\\/.exec(rest)) !== null) {
        for (const h of m[1].match(/.{8}/g)) {
          const cp = hex(h);
          out.push(cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? 0xfffd : cp);
        }
        i += m[0].length;
        continue;
      }
      out.push(92);
      i++;
    }
    let r = '';
    for (let k = 0; k < out.length; k += 4096) r += String.fromCodePoint.apply(null, out.slice(k, k + 4096));
    return r;
  }

  /** The characters a string's content stands for, in NFC (rules 2.8). */
  function stringValue(content) {
    const s = decodeString(content);
    return NON_ASCII.test(s) ? nfc(s) : s;
  }

  /** The digits and the decimal exponent of a positive finite number, from its shortest text (rules 2.8). */
  function shortestDigits(x) {
    const s = String(x), k = s.indexOf('e');
    const mant = k < 0 ? s : s.slice(0, k), ex = k < 0 ? 0 : Number(s.slice(k + 1)), p = mant.indexOf('.');
    let digits = p < 0 ? mant : mant.slice(0, p) + mant.slice(p + 1), point = (p < 0 ? mant.length : p) + ex;
    let lead = 0;
    while (lead < digits.length - 1 && digits.charCodeAt(lead) === 48) lead++;
    digits = digits.slice(lead).replace(/0+$/, '') || '0';
    point -= lead;
    return [digits, point - 1];
  }

  /** A real from its significant digits and the exponent of the first one, as 10.3 writes it. */
  function realText(digits, e10) {
    if (e10 >= -5 && e10 <= 14) {
      if (e10 < 0) return '0.' + '0'.repeat(-e10 - 1) + digits;
      return digits.slice(0, e10 + 1).padEnd(e10 + 1, '0') + '.' + digits.slice(e10 + 1);
    }
    return eText(digits, e10);
  }

  function eText(digits, e10) {
    return digits[0] + '.' + digits.slice(1) + 'E' + (e10 < 0 ? '-' : '') + String(Math.abs(e10)).padStart(2, '0');
  }

  /** The normalized form of a real (rules 2.8): its shortest binary64 text, or its exact decimal. */
  function realForm(tok) {
    const m = /^([+-]?)([0-9]+)\.([0-9]*)(?:E([+-]?[0-9]+))?$/.exec(tok);
    if (m === null || (m[4] !== undefined && m[4].replace(/^[+-]?0*/, '').length > 9)) return tok;
    const sign = m[1] === '-' ? '-' : '';
    let digits = (m[2] + m[3]).replace(/^0+/, ''), exp = (m[4] === undefined ? 0 : Number(m[4])) - m[3].length;
    if (digits === '') return '0.';
    const t = digits.replace(/0+$/, '');
    exp += digits.length - t.length;
    digits = t;
    if (digits.length <= 20) {
      const x = Number(digits + 'e' + exp);
      if (x === 0) return '0.';
      if (Number.isFinite(x)) { const [d, e10] = shortestDigits(x); return sign + realText(d, e10); }
    }
    return sign + eText(digits, exp + digits.length - 1);
  }

  /** The normalized form of an integer or of the digits of a reference (rules 2.8). */
  function intForm(tok) {
    const m = /^([+-]?)0*([0-9]+)$/.exec(tok);
    if (m === null) return tok;
    return m[2] === '0' ? '0' : (m[1] === '-' ? '-' : '') + m[2];
  }

  /** A decoded string written again: as the fixed form of 10.3, raw characters only in edition 3. */
  function writeString(s, edition3) {
    let out = "'", run = [];
    const flush = () => {
      if (run.length === 0) return;
      const wide = run.some((cp) => cp > 0xffff);
      out += wide ? '\\X4\\' : '\\X2\\';
      for (const cp of run) {
        if (wide) out += cp.toString(16).toUpperCase().padStart(8, '0');
        else out += cp.toString(16).toUpperCase().padStart(4, '0');
      }
      out += '\\X0\\';
      run = [];
    };
    for (const ch of s) {
      const cp = ch.codePointAt(0);
      if (cp >= 0x80) {
        if (edition3) out += ch; else run.push(cp);
        continue;
      }
      flush();
      if (cp < 32 || cp === 127) out += '\\X\\' + cp.toString(16).toUpperCase().padStart(2, '0');
      else if (cp === 39) out += "''";
      else if (cp === 92) out += '\\\\';
      else out += ch;
    }
    flush();
    return out + "'";
  }

  const isDigit = (c) => c >= 48 && c <= 57;
  const isWord = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
  const NUMBER = /[+-]?[0-9]+(?:\.[0-9]*(?:E[+-]?[0-9]+)?)?/y;

  /**
   * The normalized form of a record, attribute or header value (rules 2.8), or with `fixed` its fixed form (10.3),
   * with raw characters in strings when `edition3`.
   */
  function valueForm(text, fixed, edition3) {
    let out = '', i = 0;
    const n = text.length;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === QUOTE) {
        const j = stringEnd(text, i, n + 1);
        if (j < 0) { out += text.slice(i); break; }
        const s = stringValue(text.slice(i + 1, j));
        out += fixed ? writeString(s, edition3) : "'" + s.replace(/'/g, "''") + "'";
        i = j + 1;
        continue;
      }
      if (c === DQUOTE) {
        const j = text.indexOf('"', i + 1);
        if (j < 0) { out += text.slice(i); break; }
        out += text.slice(i, j + 1);
        i = j + 1;
        continue;
      }
      if (c === HASH && isDigit(text.charCodeAt(i + 1))) {
        let j = i + 1;
        while (j < n && isDigit(text.charCodeAt(j))) j++;
        out += '#' + intForm(text.slice(i + 1, j));
        i = j;
        continue;
      }
      if (isDigit(c) || ((c === 43 || c === 45) && isDigit(text.charCodeAt(i + 1)))) {
        NUMBER.lastIndex = i;
        const tok = NUMBER.exec(text)[0];
        out += tok.indexOf('.') < 0 ? intForm(tok) : realForm(tok);
        i += tok.length;
        continue;
      }
      if (isWord(c)) {
        let j = i + 1;
        while (j < n && isWord(text.charCodeAt(j))) j++;
        out += text.slice(i, j);
        i = j;
        continue;
      }
      if (c === 46) {
        const j = text.indexOf('.', i + 1);
        if (j < 0) { out += text.slice(i); break; }
        out += text.slice(i, j + 1);
        i = j + 1;
        continue;
      }
      out += text[i];
      i++;
    }
    return out;
  }

  /**
   * Whether two values are equal (rules 1, 2.8): their texts, or their normalized forms. Only the part where the texts
   * differ is normalized, widened to the nearest `,`, `(` or `)` outside strings on each side, since no token spans
   * those; where the part begins inside a string the whole texts are.
   */
  function sameValue(a, b) {
    if (a === b) return true;
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const na = a.length, nb = b.length, n = Math.min(na, nb);
    let p = 0;
    while (p < n && a.charCodeAt(p) === b.charCodeAt(p)) p++;
    let s = 0;
    while (s < n - p && a.charCodeAt(na - 1 - s) === b.charCodeAt(nb - 1 - s)) s++;
    let k = p;
    while (k > 0) { const c = a.charCodeAt(k - 1); if (c === 44 || c === 40 || c === 41) break; k--; }
    let ja = na - s;
    while (ja < na) { const c = a.charCodeAt(ja); if (c === 44 || c === 40 || c === 41) break; ja++; }
    const jb = nb - (na - ja);
    const quotes = (t, from, to) => { let q = 0; for (let i = from; i < to; i++) { const c = t.charCodeAt(i); if (c === QUOTE || c === DQUOTE) q++; } return q; };
    if ((quotes(a, 0, k) & 1) !== 0 || (quotes(a, k, ja) & 1) !== 0 || (quotes(b, k, jb) & 1) !== 0) {
      return valueForm(a, false) === valueForm(b, false);
    }
    return valueForm(a.slice(k, ja), false) === valueForm(b.slice(k, jb), false);
  }

  /** Rules 10.3 for editions 1 and 2: each run of raw characters in a string as \X2\ or \X4\. */
  function escapeRaw(rec, count) {
    if (!NON_ASCII.test(rec)) return rec;
    let out = '', i = 0;
    const n = rec.length;
    while (i < n) {
      const q = rec.indexOf("'", i);
      if (q < 0) { out += rec.slice(i); break; }
      out += rec.slice(i, q);
      const j = stringEnd(rec, q, n + 1);
      if (j < 0) { out += rec.slice(q); break; }
      const s = rec.slice(q, j + 1);
      if (NON_ASCII.test(s)) {
        count.reencoded++;
        out += s.replace(/[^\x00-\x7f]+/g, (run) => {
          const cps = Array.from(run, (ch) => ch.codePointAt(0)), wide = cps.some((cp) => cp > 0xffff);
          return (wide ? '\\X4\\' : '\\X2\\') + cps.map((cp) => cp.toString(16).toUpperCase().padStart(wide ? 8 : 4, '0')).join('') + '\\X0\\';
        });
      } else out += s;
      i = j + 1;
    }
    return out;
  }

  const STRING_SPECIAL = /[\\\x00-\x1f\x7f-\uffff]/, STRING_SPECIAL_LINE = /[\\\x00-\x09\x0b\x0c\x0e-\x1f\x7f-\uffff]/;

  /**
   * Rules 10.3 for the option strings: each string that holds a backslash, a character below 32, 127 or from U+0080
   * written again from its decoded value, with characters from U+0080 raw when `raw`, else as \X2\ or \X4\.
   */
  function rewriteStrings(rec, raw, count) {
    if (!STRING_SPECIAL.test(rec)) return rec;
    let out = '', i = 0;
    const n = rec.length;
    while (i < n) {
      const q = rec.indexOf("'", i);
      if (q < 0) { out += rec.slice(i); break; }
      out += rec.slice(i, q);
      const j = stringEnd(rec, q, n + 1);
      if (j < 0) { out += rec.slice(q); break; }
      const s = rec.slice(q, j + 1);
      if (STRING_SPECIAL.test(s)) {
        const w = writeString(stringValue(s.slice(1, -1)), raw);
        if (w !== s) count.reencoded++;
        out += w;
      } else out += s;
      i = j + 1;
    }
    return out;
  }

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

  function asModel(x, name, encoding) {
    if (typeof x === 'string' || ArrayBuffer.isView(x)) {
      try { return parse(x, { encoding }); } catch (e) {
        if (e.code === 'IFC3WAY_PARSE') { e.message = name + ': ' + e.message; e.input = name; }
        throw e;
      }
    }
    if (x && x.store && Array.isArray(x.header)) return x;
    if (x && Object.prototype.toString.call(x.entities) === '[object Map]' && Array.isArray(x.header)) return fromMap(x);
    throw new TypeError(name + ': expected STEP text or a parsed model');
  }

  /** The implementation level of a header (rules 10.2) as {v, cc, raw}, or null when it does not read. */
  function levelOf(header) {
    const fd = header.find((h) => upper(typeOf(h) || '') === 'FILE_DESCRIPTION');
    const parts = fd === undefined ? null : splitRecord(fd);
    const a = parts === null ? undefined : parts.attrs[1];
    if (a === undefined || a.length < 2 || a.charCodeAt(0) !== QUOTE || a.charCodeAt(a.length - 1) !== QUOTE) return null;
    const m = /^\s*([0-9]+)\s*;\s*([0-9]+)\s*$/.exec(stringValue(a.slice(1, -1)));
    return m === null ? null : { v: Number(m[1]), cc: Number(m[2]), raw: a };
  }

  /** The header with attribute 1 of its FILE_DESCRIPTION set to `value` (rules 8, 10.2). */
  function withLevel(header, value) {
    return header.map((h) => {
      if (upper(typeOf(h) || '') !== 'FILE_DESCRIPTION') return h;
      const parts = splitRecord(h);
      if (parts === null || parts.attrs.length < 2) return h;
      parts.attrs[1] = value;
      return parts.type + '(' + parts.attrs.join(',') + ')';
    });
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
   * with the added entities `adds` (sorted by id), then the trailer (rules 10). `transform` rewrites each record and
   * header record, and a slice of the source only where `needs` finds something in it.
   */
  function writeFile(header, dataParams, eol, S, decision, record, adds, addRecord, transform, needs) {
    const w = createWriter(eol);
    const tf = transform || ((s) => s);
    w.line('ISO-10303-21;');
    w.line('HEADER;');
    for (const h of header) w.line(tf(h) + ';');
    w.line('ENDSEC;');
    w.line('DATA' + (dataParams || '') + ';');
    const spans = S.eol === eol, flags = S.flags, ends = S.ends;
    let first = -1, last = -1, srcNo = -1, a = 0;
    const flushSpan = () => {
      if (first < 0) return;
      const text = S.srcs[srcNo], start = S.starts[first] - 2 - digitCount(S.ids[first]);
      const s = text.slice(start, ends[last] + 1 + eol.length);
      w.raw(transform && needs.test(s) ? s.split(eol).map(tf).join(eol) : s);
      first = -1;
    };
    const emit = (i, id) => {
      while (a < adds.length && adds[a].id < id) { flushSpan(); w.entity(adds[a].id, tf(addRecord(adds[a]))); a++; }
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
      w.entity(id, tf(record(i, id, d)));
    };
    if (S.table !== null) {
      const table = S.table;
      for (let id = 0; id < table.length; id++) { const i = table[id]; if (i >= 0) emit(i, id); }
    } else {
      for (let k = 0; k < S.count; k++) { const i = S.perm === null ? k : S.perm[k]; if (!hidden(S, i)) emit(i, S.ids[i]); }
    }
    flushSpan();
    for (; a < adds.length; a++) w.entity(adds[a].id, tf(addRecord(adds[a])));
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
   *   idFloor?: number, edition?: 'lowest'|'latest', strings?: 'keep'|'escapedutf8'|'rawutf8', chunks?: boolean}}
   *   [options] idFloor: new ids are given out above this id (rules 4.2); edition and strings: rules 10.2 and 10.3;
   *   chunks: return the output as `chunks`, an array of strings (for a Blob or a stream), and `text` as null
   * @returns {{ok: boolean, text: string|null, chunks?: string[]|null, conflicts: Conflict[], resolved: Conflict[],
   *   renumbered: number[][], stats: object}} renumbered: the pairs [old id, new id], in ascending order
   */
  function merge(baseIn, oursIn, theirsIn, options) {
    const opt = options || {};
    if (opt.idFloor > MAX_ID) throw idRangeError('idFloor must be at most ' + MAX_ID);
    const edition = opt.edition === undefined ? 'lowest' : opt.edition, form = opt.strings === undefined ? 'keep' : opt.strings;
    if (edition !== 'lowest' && edition !== 'latest') throw new RangeError('Unknown edition ' + edition);
    if (form !== 'keep' && form !== 'escapedutf8' && form !== 'rawutf8') throw new RangeError('Unknown strings ' + form);
    const t0 = now();
    const enc = opt.encodings || {};
    const B = asModel(baseIn, 'base', enc.base), O = asModel(oursIn, 'ours', enc.ours), T = asModel(theirsIn, 'theirs', enc.theirs);
    const t1 = now();
    const same = sameValue;
    // The output's edition (rules 10.2): the lowest among the inputs, or edition 3 for `latest` and raw strings;
    // raw characters only in edition 3 (10.3).
    let level = null, high = null;
    for (const m of [B, O, T]) {
      const l = levelOf(m.header) || { v: 2, cc: 1, raw: null };
      if (level === null || l.v < level.v || (l.v === level.v && l.cc < level.cc)) level = l;
      if (high === null || l.v > high.v || (l.v === high.v && l.cc > high.cc)) high = l;
    }
    if (edition === 'latest' || form === 'rawutf8') level = high.v >= 4 ? high : { v: 4, cc: 1, raw: "'4;1'" };
    const edition3 = level.v >= 4;
    const fixed = (s) => valueForm(s, true, edition3);
    const encodings = { base: B.encoding || textInfo(''), ours: O.encoding || textInfo(''), theirs: T.encoding || textInfo('') };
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
          conflicts: list.length, resolved: 0, encodings, edition: null, reencoded: 0, ms: { parse: Math.round(t1 - t0), merge: Math.round(now() - t1), serialize: 0 } } };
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
    const counts = { attributeMerges: 0, setMerges: 0, reencoded: 0 };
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
        !same(os.attrs[0], bs.attrs[0]) !== !same(ts.attrs[0], bs.attrs[0]);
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
        const ob = same(oi, bi), tb = same(ti, bi);
        if (ob && tb) { attrs[i] = bi; continue; }
        if (ob) { attrs[i] = ti; continue; }
        if (tb) { attrs[i] = oi; continue; }
        if (same(oi, ti)) { attrs[i] = oi === ti ? oi : fixed(oi); continue; }
        if (section === 'data' && setMerge && isSetAttribute(table, bs.type, i)) {
          const v = mergeSet(bi, oi, ti);
          if (v !== null) { attrs[i] = v; counts.setMerges++; continue; }
        }
        if (section === 'header' && bs.type === 'FILE_NAME' && i === 1) {
          attrs[i] = (compareText(valueForm(oi, false), valueForm(ti, false)) || compareText(oi, ti)) > 0 ? oi : ti;
          continue;
        }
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
      else if (!same(recAt(SK, k), recAt(SR, j))) collision = true;
    }
    for (const j of addedK) if (indexOf(SR, SK.ids[j]) < 0) ownK++;
    let map = null, topId = Math.max(SB.maxId, SO.maxId, ST.maxId);
    if (collision || (ownR > 0 && ownK > 0)) {
      // With a collision every addition of the renumbered side moves; otherwise all but the shared ones (rules 4.2).
      map = new Map();
      const ids = Float64Array.from(addedR.filter((j) => collision || indexOf(SK, SR.ids[j]) < 0), (j) => SR.ids[j]).sort();
      let next = Math.max(SB.maxId, SK.maxId, idFloor, guardFloor) + 1;
      if (next - 1 + ids.length > MAX_ID) throw idRangeError('New ids would have more than 15 digits');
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
      const oc = oRaw !== undefined && !same(oRaw, b), tc = tRaw !== undefined && !same(tRaw, b);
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
      if (!tc || same(o, t)) {
        if (tc && o !== t) { strings.set(i, fixed(o)); decision[i] = STRING; }
        else if (oNew) { strings.set(i, o); decision[i] = STRING; } else decision[i] = OURS;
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
      const k = moved(id) ? -1 : indexOf(SK, id);
      adds.push({ id: moved(id) ? map.get(id) : id, store: SR, j, rewrite: map !== null,
        fixed: k >= 0 && recAt(SK, k) !== recAt(SR, j) });
    }
    for (const j of addedK) {
      const id = SK.ids[j];
      if (moved(id) || indexOf(SR, id) < 0) adds.push({ id, store: SK, j, rewrite: false });
      // otherwise a shared addition, written once from the renumbered side's copy
    }
    adds.sort((x, y) => x.id - y.id);
    const shared = (id) => !moved(id) && indexOf(SO, id) >= 0 && indexOf(ST, id) >= 0;
    const addRecord = (x) => {
      const rec = x.rewrite ? rewriteRefs(recAt(x.store, x.j), map) : recAt(x.store, x.j);
      return x.fixed ? fixed(rec) : rec;
    };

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
    const lb = levelOf(B.header), lo = levelOf(O.header), held = lb || lo || levelOf(T.header);
    const neutral = held === null ? null : held.raw;
    const hb = keyed(neutral === null ? B.header : withLevel(B.header, neutral));
    const ho = keyed(neutral === null ? O.header : withLevel(O.header, neutral));
    const ht = keyed(neutral === null ? T.header : withLevel(T.header, neutral));
    const header = [];
    for (const key of hb.keys) {
      const b = hb.map.get(key), o = ho.map.get(key), t = ht.map.get(key);
      const oc = o !== undefined && !same(o, b), tc = t !== undefined && !same(t, b);
      if (o === undefined || t === undefined) {
        if (o === undefined && t === undefined) continue;
        if (!(o === undefined ? tc : oc)) continue;
        addConflict({ kind: 'delete-modify', section: 'header', id: key, entity: typeOf(b), attribute: null,
          attributeName: null, ref: null, base: b, ours: o === undefined ? null : o, theirs: t === undefined ? null : t, deletedBy: o === undefined ? 'ours' : 'theirs', duplicateIfKept: null });
        if (partial) header.push(b);
        continue;
      }
      const r = !oc && !tc ? b : !oc ? t : !tc ? o : same(o, t) ? (o === t ? o : fixed(o)) : mergeAttributes('header', key, b, o, t, o, t);
      if (r !== null) header.push(r);
    }
    const addedKeys = [];
    for (const key of ho.keys) if (!hb.map.has(key)) addedKeys.push(key);
    for (const key of ht.keys) if (!hb.map.has(key) && !ho.map.has(key)) addedKeys.push(key);
    addedKeys.sort(compareText);
    for (const key of addedKeys) {
      const o = ho.map.get(key), t = ht.map.get(key);
      if (o !== undefined && t !== undefined && !same(o, t)) {
        addConflict({ kind: 'entity', section: 'header', id: key, entity: typeOf(o), attribute: null, attributeName: null,
          ref: null, base: null, ours: o, theirs: t, deletedBy: null, duplicateIfKept: null });
        continue;
      }
      header.push(o !== undefined ? (t !== undefined && o !== t ? fixed(o) : o) : t);
    }
    // The edition's needs (rules 10.2): parameters of DATA and three header records of edition 2.
    const needs = B.dataParams !== '' || header.some((h) => /^(FILE_POPULATION|SECTION_LANGUAGE|SECTION_CONTEXT)$/.test(upper(typeOf(h) || '')));
    if (needs && (level.v < 3 || (level.v === 3 && level.cc < 1))) level = { v: 3, cc: 1, raw: "'3;1'" };
    const levelText = level.raw === null ? "'2;1'" : level.raw;
    const hasLevel = levelOf(header) !== null || header.some((h) => upper(typeOf(h) || '') === 'FILE_DESCRIPTION');
    const outHeader = hasLevel ? withLevel(header, levelText) : header;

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
      // Strings written again (rules 10.3): all of them for the option strings, else raw characters below edition 3.
      const raw = form === 'rawutf8';
      const [tf, needs] = form !== 'keep' ? [(s) => rewriteStrings(s, raw, counts), STRING_SPECIAL_LINE]
        : edition3 ? [null, null] : [(s) => escapeRaw(s, counts), NON_ASCII];
      chunks = writeFile(outHeader, B.dataParams, B.eol, SB, (i) => decision[i], baseRecord, adds, addRecord, tf, needs);
      if (B.bytes) chunks = opt.chunks ? chunks.map(encodeUtf8) : [encodeUtf8(chunks.join(''))];
    }
    const text = chunks === null || opt.chunks ? null : B.bytes ? chunks[0] : chunks.join('');
    const t3 = now();
    const result = {
      ok, text, conflicts, resolved, renumbered: map === null ? [] : Array.from(map),
      stats: {
        base: { entities: nB }, ours: side.ours, theirs: side.theirs,
        renumbered: map === null ? 0 : map.size, renumberedSide: map === null ? null : (renumberOurs ? 'ours' : 'theirs'),
        merged: { entities: kept + adds.length }, maxId: topId, attributeMerges: counts.attributeMerges, setMerges: counts.setMerges,
        conflicts: conflicts.length, resolved: resolved.length, encodings,
        edition: hasLevel ? stringValue(levelText.slice(1, -1)) : null, reencoded: counts.reencoded,
        ms: { parse: Math.round(t1 - t0), merge: Math.round(t2 - t1), serialize: Math.round(t3 - t2) }
      }
    };
    if (opt.chunks) result.chunks = chunks;
    return result;
  }

  // ------------------------------------------------------------------------------------------------ align

  /**
   * Whether two records have the same masked text (rules 14): equal once every reference outside strings is written
   * as `#`. The references go to ra and rb in order; returns their number, or -1 when the texts differ.
   */
  function maskedEqual(a, b, ra, rb) {
    ra.length = 0; rb.length = 0;
    const na = a.length, nb = b.length;
    let i = 0, j = 0, inString = false;
    while (i < na && j < nb) {
      const c = a.charCodeAt(i), d = b.charCodeAt(j);
      if (!inString && c === HASH && d === HASH && isDigit(a.charCodeAt(i + 1)) && isDigit(b.charCodeAt(j + 1))) {
        let v = 0, w = 0;
        for (i++; i < na && isDigit(a.charCodeAt(i)); i++) v = v * 10 + a.charCodeAt(i) - 48;
        for (j++; j < nb && isDigit(b.charCodeAt(j)); j++) w = w * 10 + b.charCodeAt(j) - 48;
        ra.push(v); rb.push(w);
        continue;
      }
      if (c !== d) return -1;
      if (c === QUOTE) inString = !inString;
      i++; j++;
    }
    return i === na && j === nb ? ra.length : -1;
  }

  /** The record with every reference outside strings written as fn(id); a reference stays where fn gives undefined. */
  function mapRefs(rec, fn) {
    if (rec.indexOf('#') < 0) return rec;
    const n = rec.length;
    let out = '', seg = 0;
    for (let j = 0; j < n; j++) {
      const c = rec.charCodeAt(j);
      if (c === QUOTE) {
        const k = stringEnd(rec, j, n + 1);
        if (k < 0) break;
        j = k;
      } else if (c === HASH && isDigit(rec.charCodeAt(j + 1))) {
        let k = j + 1, id = 0;
        for (; k < n && isDigit(rec.charCodeAt(k)); k++) id = id * 10 + rec.charCodeAt(k) - 48;
        const to = fn(id);
        if (to !== undefined) { out += rec.slice(seg, j + 1) + to; seg = k; }
        j = k - 1;
      }
    }
    return out + rec.slice(seg);
  }

  /**
   * Aligns a side that was written anew to base (rules 14): each side record that can be shown to be a base instance
   * moves to that instance's id, every other one to a new id above all ids.
   * @param {string|Uint8Array|Model} baseIn
   * @param {string|Uint8Array|Model} sideIn
   * @param {{idFloor?: number, encodings?: {base?: string, side?: string}, withMap?: boolean, asModel?: boolean,
   *   onProgress?: function(number)}} [options] withMap: also return `map`, [side id, new id] for every side record in
   *   ascending side ids; asModel: return the aligned side as `model` (for merge) and `text` as null; onProgress:
   *   called with the share done, from 0 to 1
   * @returns {{text: string|Uint8Array|null, stats: object, map?: number[][], model?: Model}}
   */
  function align(baseIn, sideIn, options) {
    const opt = options || {};
    if (opt.idFloor > MAX_ID) throw idRangeError('idFloor must be at most ' + MAX_ID);
    const enc = opt.encodings || {};
    const progress = typeof opt.onProgress === 'function' ? opt.onProgress : () => {};
    const B = asModel(baseIn, 'base', enc.base), Sd = asModel(sideIn, 'side', enc.side);
    progress(0.1);
    const gB = guardsOf(B.store), gS = guardsOf(Sd.store);
    const SB = hideGuards(B.store, gB), SS = hideGuards(Sd.store, gS);
    const nB = SB.count, nS = SS.count;
    // Records are sliced from the source when needed, not held: millions of held strings slow every collection.
    const recB = (i) => (hidden(SB, i) ? null : recAt(SB, i)), recS = (i) => (hidden(SS, i) ? null : recAt(SS, i));
    const at = (S, id) => { const i = indexOf(S, id); return i < 0 || hidden(S, i) ? -1 : i; };
    const pairB = new Int32Array(nB).fill(-1), pairS = new Int32Array(nS).fill(-1);
    const blockedB = new Uint8Array(nB), blockedS = new Uint8Array(nS);
    const stats = { pairs: { globalId: 0, references: 0, loose: 0 }, unpaired: { base: 0, side: 0 },
      blocked: { base: 0, side: 0 }, contradicted: 0, maxId: 0 };
    const pair = (b, s) => { pairB[b] = s; pairS[s] = b; };
    const block = (blocked, i, key) => { if (blocked[i] === 0) { blocked[i] = 1; stats.blocked[key]++; } };

    // One pass over each file, in its source without slicing the records: the GlobalId each record begins with (5.1),
    // and which records another record of the file refers to (14.3).
    const scan = (S, n) => {
      const byGid = new Map(), hasGid = new Uint8Array(n), referred = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        if (hidden(S, i)) continue;
        let x, from, to;
        if (S.dirty !== null && (S.flags[i] & DIRTY) !== 0) { x = S.dirty.get(i); from = 0; to = x.length; }
        else { x = S.srcs[S.src === null ? 0 : S.src[i]]; from = S.starts[i]; to = S.ends[i]; }
        const p = x.indexOf('(', from);
        if (p > from && p + 25 < to && x.charCodeAt(p + 1) === QUOTE && x.charCodeAt(p + 24) === QUOTE) {
          const c = x.charCodeAt(p + 25);
          if (c === COMMA || c === CLOSE) {
            const g = x.slice(p + 1, p + 25);
            if (GLOBAL_ID.test(g)) { hasGid[i] = 1; byGid.set(g, byGid.has(g) ? -1 : i); }
          }
        }
        for (let j = from; j < to; j++) {
          const c = x.charCodeAt(j);
          if (c === QUOTE) { const e = stringEnd(x, j, to + 1); if (e < 0) break; j = e; continue; }
          if (c !== HASH) continue;
          let id = 0, e = j + 1;
          for (; e < to; e++) { const d = x.charCodeAt(e); if (d < 48 || d > 57) break; id = id * 10 + d - 48; }
          if (e > j + 1) { const k = at(S, id); if (k >= 0 && k !== i) referred[k] = 1; }
          j = e - 1;
        }
      }
      return { byGid, hasGid, referred };
    };
    const scanB = scan(SB, nB), scanS = scan(SS, nS);
    const gidB = scanB.hasGid, gidS = scanS.hasGid;

    // 14.1 Rooted pairs: a GlobalId that begins exactly one record in each file.
    const byGidB = scanB.byGid, byGidS = scanS.byGid;
    let front = [];
    for (const [g, b] of byGidB) {
      const s = byGidS.get(g);
      if (b >= 0 && s !== undefined && s >= 0) { pair(b, s); front.push(b, s); stats.pairs.globalId++; }
    }

    // 14.2 Pairs through references, in rounds; every proposal of a round is read before any is decided.
    const propB = new Int32Array(nB), propS = new Int32Array(nS);  // 0 none, partner + 1, or -1 for two partners
    const ra = [], rb = [];
    // The references of the pairs found through references, kept from their test: pair k's from knownAt[k] on.
    let knownB = [], knownS = [], knownAt = null;
    const rounds = (start) => {
      let pairs = start;
      knownAt = null;
      while (pairs.length > 0) {
        const touchedB = [], touchedS = [];
        const propose = (x, y) => {
          if (pairB[x] === y) return;
          const px = propB[x], py = propS[y];
          if (px === 0) touchedB.push(x);
          if (py === 0) touchedS.push(y);
          propB[x] = px === 0 || px === y + 1 ? y + 1 : -1;
          propS[y] = py === 0 || py === x + 1 ? x + 1 : -1;
        };
        const proposeRefs = (refsB, refsS, from, to) => {
          for (let k = from; k < to; k++) {
            const x = at(SB, refsB[k]), y = at(SS, refsS[k]);
            if (x >= 0 && y >= 0) propose(x, y);
          }
        };
        for (let k = 0; k < pairs.length; k += 2) {
          // A pair found through references has equal masked texts, and its references are kept from that test.
          if (knownAt !== null) { proposeRefs(knownB, knownS, knownAt[k >> 1], knownAt[(k >> 1) + 1]); continue; }
          const xb = recB(pairs[k]), ys = recS(pairs[k + 1]);
          const n = maskedEqual(xb, ys, ra, rb);
          if (n > 0) { proposeRefs(ra, rb, 0, n); continue; }
          if (n === 0) continue;
          if (xb.charCodeAt(0) === OPEN || ys.charCodeAt(0) === OPEN) continue;
          const px = splitRecord(xb), py = splitRecord(ys);
          if (px === null || py === null || upper(px.type) !== upper(py.type) || px.attrs.length !== py.attrs.length) continue;
          for (let a = 0; a < px.attrs.length; a++) { const m = maskedEqual(px.attrs[a], py.attrs[a], ra, rb); if (m > 0) proposeRefs(ra, rb, 0, m); }
        }
        const next = [], nextB = [], nextS = [], nextAt = [0];
        for (const x of touchedB) {
          const p = propB[x];
          propB[x] = 0;
          if (p < 0) { block(blockedB, x, 'base'); continue; }
          const y = p - 1;
          if (propS[y] !== x + 1) continue;  // y is named with two partners: blocked below
          if (pairB[x] >= 0 || pairS[y] >= 0) { stats.contradicted++; continue; }
          if (blockedB[x] || blockedS[y]) continue;
          if (gidB[x] || gidS[y]) continue;
          // Equal masked texts have the same type names, and so the same class.
          const n = maskedEqual(recB(x), recS(y), ra, rb);
          if (n < 0) continue;
          pair(x, y);
          stats.pairs.references++;
          next.push(x, y);
          for (let k = 0; k < n; k++) { nextB.push(ra[k]); nextS.push(rb[k]); }
          nextAt.push(nextB.length);
        }
        for (const y of touchedS) { if (propS[y] < 0) block(blockedS, y, 'side'); propS[y] = 0; }
        pairs = next;
        knownB = nextB; knownS = nextS; knownAt = nextAt;
      }
    };
    rounds(front);
    progress(0.5);

    // 14.3 Loose records: nothing in their own file refers to them; paired by a key that is unique in both files.
    const refB = scanB.referred, refS = scanS.referred;
    for (;;) {
      const keysB = new Map(), keysS = new Map();
      for (let x = 0; x < nB; x++) {
        if (hidden(SB, x) || refB[x] || pairB[x] >= 0 || blockedB[x] || gidB[x]) continue;
        const rec = recB(x);
        const key = mapRefs(rec, (id) => { const k = at(SB, id); return k >= 0 && pairB[k] >= 0 ? id : '?'; });
        keysB.set(key, keysB.has(key) ? -1 : x);
      }
      for (let y = 0; y < nS; y++) {
        if (hidden(SS, y) || refS[y] || pairS[y] >= 0 || blockedS[y] || gidS[y]) continue;
        const rec = recS(y);
        const key = mapRefs(rec, (id) => { const k = at(SS, id); return k >= 0 && pairS[k] >= 0 ? SB.ids[pairS[k]] : '?'; });
        keysS.set(key, keysS.has(key) ? -1 : y);
      }
      const found = [];
      for (const [key, y] of keysS) {
        const x = keysB.get(key);
        if (y >= 0 && x !== undefined && x >= 0) { pair(x, y); stats.pairs.loose++; found.push(x, y); }
      }
      if (found.length === 0) break;
      rounds(found);
    }

    progress(0.7);
    // 14.5 Ids: a paired side record takes its base id, the others new ids above M in ascending order of their ids.
    let M = Math.max(B.store.maxId, Sd.store.maxId, opt.idFloor > 0 ? Math.floor(opt.idFloor) : 0);
    for (const g of gB.concat(gS)) M = Math.max(M, g.id, g.value);
    const inOrder = (S, fn) => {
      if (S.table !== null) { for (let id = 0; id < S.table.length; id++) { const i = S.table[id]; if (i >= 0 && !hidden(S, i)) fn(i); } }
      else for (let k = 0; k < S.count; k++) { const i = S.perm === null ? k : S.perm[k]; if (!hidden(S, i)) fn(i); }
    };
    const newId = new Float64Array(nS);
    let next = M;
    inOrder(SS, (y) => { newId[y] = pairS[y] >= 0 ? SB.ids[pairS[y]] : ++next; });
    if (next > MAX_ID) throw idRangeError('New ids would have more than 15 digits');
    for (let y = 0; y < nS; y++) if (!hidden(SS, y) && pairS[y] < 0) stats.unpaired.side++;
    for (let x = 0; x < nB; x++) if (!hidden(SB, x) && pairB[x] < 0) stats.unpaired.base++;
    stats.maxId = next;

    const eol = Sd.eol || SS.eol || '\n', w = createWriter(eol);
    w.line('ISO-10303-21;');
    w.line('HEADER;');
    for (const h of Sd.header) w.line(h + ';');
    w.line('ENDSEC;');
    w.line('DATA' + (Sd.dataParams || '') + ';');
    let written = 0;
    const step = Math.max(1, Math.floor(nS / 100));
    const write = (y) => {
      w.entity(newId[y], mapRefs(recS(y), (id) => { const k = at(SS, id); return k < 0 ? undefined : newId[k]; }));
      if (++written % step === 0) progress(0.7 + 0.25 * written / nS);
    };
    inOrder(SB, (x) => { if (pairB[x] >= 0) write(pairB[x]); });
    inOrder(SS, (y) => { if (pairS[y] < 0) write(y); });
    w.line('ENDSEC;');
    w.line('END-ISO-10303-21;');
    const chunks = w.end();
    const out = { text: null, stats };
    if (opt.withMap) {
      const map = [];
      inOrder(SS, (y) => map.push([SS.ids[y], newId[y]]));
      out.map = map;
    }
    if (opt.asModel) {
      out.model = parse(chunks.join(''));
      out.model.bytes = Sd.bytes;
      out.model.encoding = Sd.encoding;
    } else out.text = Sd.bytes ? encodeUtf8(chunks.join('')) : chunks.join('');
    progress(1);
    return out;
  }

  root.Ifc3Way = Object.freeze({ version: VERSION, parse, createParser, merge, align, serialize, splitRecord });
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
