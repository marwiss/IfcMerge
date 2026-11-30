"""
IFC Three-Way Merge for Python: a simple three-way merge of IFC STEP data (ISO 10303-21), entity instance by entity instance.

The rules it implements are written down in docs/rules.md; section numbers in the comments refer to that file. The
structure follows src/ifc3way.js function by function, under the same names in snake_case, so that a reviewer can
read the two side by side. Where the Python differs, it is to let the C parts of the standard library (bytes methods,
re, array, map) do the work per entity:

- a model keeps one bytes object per entity, its canonical statement b'#id=RECORD;', in file order, with the ids in an
  array and a dense id table (or a dict when ids are sparse); a file laid out one statement per line, as writers do, is
  read with one regular expression, other files statement by statement as in the JavaScript;
- the merge finds the base entities that a side changed or deleted in bulk, and applies the per-record rules of
  src/ifc3way.js only to those;
- the output is joined from the statements in one step.

The method follows the ifcmerge whitepaper (see README.md); no code was taken from ifcmerge.
"""
from __future__ import annotations

import copy
import os
import re
import time
from array import array
from collections import deque
from collections.abc import Mapping
from itertools import chain, compress, islice, repeat
from operator import itemgetter, lt, ne

VERSION = '0.8.0'

# Byte values.
HASH, QUOTE, OPEN, CLOSE, STAR, COMMA, SLASH, SEMI, EQUALS = b"#'()*,/;="

# Merge decisions per base entity.
BASE, OURS, THEIRS, STRING, DELETED, EXCLUDED = range(6)

# Whitespace is every byte with code 32 or lower (rules 2.2).
WHITESPACE = bytes(range(33))
MAX_ID = 999_999_999_999_999  # the largest id, 15 digits, which every implementation holds exactly (rules 2.5)


class ParseError(ValueError):
    """A file that breaks rules 2; `line` tells where, and `input` which of base, ours and theirs (in merge)."""

    def __init__(self, message: str, line: int):
        super().__init__(f'{message} (line {line})')
        self.code = 'IFC3WAY_PARSE'
        self.line = line
        self.input = None


class IdRangeError(ValueError):
    """An id beyond the range of rules 2.5 and 4.2: in a hand-built model, the id floor, or new ids."""

    code = 'IFC3WAY_RANGE'


def string_end(text: bytes, i: int, n: int) -> int:
    """Index of the apostrophe that closes the string opened at i, or -1 when the text ends first (rules 2.3).

    Two apostrophes in a row are an escaped apostrophe; backslash sequences are kept as they are.
    """
    k = i + 1
    while True:
        k = text.find(b"'", k, n)
        if k < 0 or k + 1 >= n:
            return -1
        if text[k + 1] != QUOTE:
            return k
        k += 2


_SPECIAL = re.compile(rb"[;'/]")
_SPACE = re.compile(rb"[\x00-\x20]")


def scan_statement(text: bytes, i: int, n: int) -> tuple[int, bool]:
    """The index of the semicolon that ends the statement starting at i (or -1 when the text ends first), and whether
    the statement holds whitespace or comments outside strings, which the canonical form removes (rules 2.4)."""
    dirty = False
    j = i
    while True:
        m = _SPECIAL.search(text, j, n)
        if m is None:
            return -1, dirty
        k = m.start()
        if not dirty and _SPACE.search(text, j, k) is not None:
            dirty = True
        c = text[k]
        if c == SEMI:
            return k, dirty
        if c == QUOTE:
            e = string_end(text, k, n)
            if e < 0:
                return -1, dirty
            j = e + 1
            continue
        if k + 1 >= n:
            return -1, dirty
        if text[k + 1] == STAR:
            e = text.find(b'*/', k + 2, n)
            if e < 0:
                return -1, dirty
            dirty = True
            j = e + 2
            continue
        j = k + 1


_CANONICAL = re.compile(rb"('[^']*')|/\*.*?\*/|[\x00-\x20]+", re.S)


def canonical(text: bytes, s: int, e: int) -> bytes:
    """The canonical text of text[s:e]: whitespace and comments outside strings removed, strings kept as written."""
    return _CANONICAL.sub(rb'\1', text[s:e])


# ------------------------------------------------------------------------------------------------ entity store

class Model:
    """A parsed STEP file (rules 2).

    header: canonical header records; data_params: the parameters of DATA; eol: the line break of the file;
    max_id: the largest id; entities: a read-only mapping from id to canonical record (as str); stmts, ids, table and
    index: the internal store (one canonical statement per entity in file order, then a None sentinel).
    """

    __slots__ = ('header', 'data_params', 'eol', 'max_id', 'stmts', 'ids', 'table', 'index', 'sorted', 'is_text',
                 'may_guard', 'guards', 'skip', 'shared_with', 'encoding')

    def __init__(self, header, data_params, eol, stmts, ids, is_text, may_guard=True):
        self.may_guard = may_guard  # whether the text may hold guards for STEP ids (rules 4.4)
        self.guards = None
        self.skip = None  # store indexes passed over: the guards, in a copy made by _hide_guards
        self.shared_with = None  # the base model whose statement objects this model shares (share_statements)
        self.header = header
        self.data_params = data_params
        self.eol = eol
        self.stmts = stmts
        self.stmts.append(None)  # sentinel: index -1 means "absent"
        self.ids = ids
        self.max_id = max(ids) if len(ids) else 0
        self.table = None
        self.index = None
        self.sorted = True
        self.is_text = is_text
        self.encoding = None  # the report of rules 2.6 for the input

    @property
    def count(self) -> int:
        return len(self.ids)

    @property
    def entities(self) -> 'EntityView':
        return EntityView(self)


def stmt_record(stmt: bytes) -> bytes:
    """The record of a canonical statement b'#id=RECORD;'."""
    return stmt[stmt.index(b'=') + 1:-1]


def rec_at(S: Model, i: int) -> bytes:
    """The canonical record of entity i."""
    return stmt_record(S.stmts[i])


def index_of(S: Model, id_: int) -> int:
    """The store index of entity id_, or -1."""
    if S.table is not None:
        return S.table[id_] if 0 <= id_ < len(S.table) else -1
    return S.index.get(id_, -1)


def lookup(S: Model, ids) -> 'map':
    """The store indexes of many ids at once (-1 where absent), computed in C."""
    if S.table is not None:
        t = S.table
        top = max(ids) if len(ids) else 0
        if top >= len(t):
            if top > 4 * len(t) + 1048576:  # ids far above the table: look them up one by one
                n = len(t)
                return map(lambda i: t[i] if i < n else -1, ids)
            t = t + array('i', [-1]) * (top + 1 - len(t))
        return map(t.__getitem__, ids)
    return map(S.index.get, ids, repeat(-1))


def finish_store(S: Model, line_of) -> Model:
    """Builds the id index of a store: a dense table when ids are dense, otherwise a dict."""
    n = S.count
    ids = S.ids
    if S.max_id <= n * 4 + 1048576:
        table = array('i', [-1]) * (S.max_id + 1)
        deque(map(table.__setitem__, ids, range(n)), maxlen=0)
        if len(table) - table.count(-1) != n:  # fewer distinct ids than entities: find the duplicate
            seen = array('i', [-1]) * (S.max_id + 1)
            for i, x in enumerate(ids):
                if seen[x] != -1:
                    raise ParseError(f'Duplicate entity id #{x}', line_of(i))
                seen[x] = i
        S.table = table
    else:
        index = dict(zip(ids, range(n)))
        if len(index) != n:
            seen = set()
            for i, x in enumerate(ids):
                if x in seen:
                    raise ParseError(f'Duplicate entity id #{x}', line_of(i))
                seen.add(x)
        S.index = index
    S.sorted = all(map(lt, ids, islice(ids, 1, None)))
    return S


class EntityView(Mapping):
    """A read-only mapping from id to canonical record (str), in file order."""

    def __init__(self, S: Model):
        self._s = S

    def __getitem__(self, id_):
        i = index_of(self._s, id_)
        if i < 0:
            raise KeyError(id_)
        return _str(rec_at(self._s, i))

    def __contains__(self, id_):
        return isinstance(id_, int) and index_of(self._s, id_) >= 0

    def __iter__(self):
        return iter(self._s.ids)

    def __len__(self):
        return self._s.count


def from_map(m: dict) -> Model:
    """A model from a hand-built {'header': [...], 'entities': {id: record}} dict (str or bytes)."""
    enc = lambda v: v.encode('utf-8') if isinstance(v, str) else v
    if not all(isinstance(i, int) and 0 <= i <= MAX_ID for i in m['entities']):
        raise IdRangeError(f'Entity ids must be whole numbers from 0 to {MAX_ID}')
    ids = array('q', m['entities'].keys())
    stmts = [b'#%d=%s;' % (i, enc(r)) for i, r in m['entities'].items()]
    model = Model([enc(h) for h in m['header']], enc(m.get('data_params', b'')), enc(m.get('eol', b'\n')), stmts, ids, True)
    return finish_store(model, lambda i: 0)


# ------------------------------------------------------------------------------------------------ parser

_REC = rb"[A-Za-z0-9_]*\([^;'/\x00-\x20]*(?:'[^']*'[^;'/\x00-\x20]*)*\)"
_STMT = re.compile(rb"[\x00-\x20]*(#([1-9][0-9]{0,14}|0)=" + _REC + rb";)")


_FAST_PIECE = 32 << 20

# The optional speedups in Rust (package ifc-three-way-merge-speedups): the same statements as the fast path below,
# read in one pass. Without them, with another version of them, or with IFC3WAY_PURE set, everything is Python, with
# the same results.
try:
    if os.environ.get('IFC3WAY_PURE'):
        raise ImportError
    import ifc3way_speedups
    # Only the speedups of the same version, which read exactly as this version does.
    _data_statements = ifc3way_speedups.data_statements if ifc3way_speedups.__version__ == VERSION else None
except ImportError:
    _data_statements = None
SPEEDUPS = _data_statements is not None


def _fast_data(data: bytes, i: int, eol: bytes):
    """Reads the DATA section without stepping through it when every statement in it is already canonical and has
    no comment: one regular expression finds the statements, and a check proves that nothing but whitespace lies
    between them. The section is read in pieces of about 32 MB, cut after a statement that ends its line, so that the
    working memory stays small beside the result. Returns (statements, ids, end) or None, in which case the
    statements are read one by one."""
    end = data.rfind(b'END-ISO-10303-21;')
    end = data.rfind(b'ENDSEC', i, end) if end >= 0 else -1
    if end < 0:
        return None
    if _data_statements is not None:
        found = _data_statements(data, i, end)
        if found is None:
            return None
        ids = array('q')
        ids.frombytes(found[1])
        return found[0], ids, end
    stmts, ids, cut_at = [], array('q'), b';' + eol
    while i < end:
        cut = end
        if end - i > _FAST_PIECE:
            cut = data.rfind(cut_at, i, i + _FAST_PIECE) + len(cut_at)
            if cut < len(cut_at):  # no statement ends a line in this piece
                return None
        found = _STMT.findall(data, i, cut)
        part = list(map(itemgetter(0), found))
        if not _only_statements(data, i, cut, part, eol):
            return None
        stmts += part
        ids.extend(map(int, map(itemgetter(1), found)))
        i = cut
    return (stmts, ids, end) if stmts else None


def _only_statements(data: bytes, a: int, b: int, stmts: list, eol: bytes) -> bool:
    """Whether data[a:b] holds the statements found in it and, between them, nothing but whitespace."""
    first = data.find(b'#', a, b)
    if stmts and first >= 0:
        joined = eol.join(stmts)  # one statement per line, the usual layout
        if (data.startswith(joined, first) and not data[a:first].translate(None, WHITESPACE)
                and not data[first + len(joined):b].translate(None, WHITESPACE)):
            return True
    # Any other layout: the bytes that are not whitespace must all lie inside the statements.
    inside = sum(map(len, map(lambda s: s.translate(None, WHITESPACE), stmts)))
    return len(data[a:b].translate(None, WHITESPACE)) == inside


class _Parser:
    def __init__(self, encoding=None):
        self._chunks = []
        self._encoding = encoding

    def push(self, chunk):
        """Adds a piece of the file (bytes or str; all pieces of the same kind)."""
        self._chunks.append(chunk)

    def end(self) -> Model:
        """Reads the collected pieces and returns the model."""
        if not self._chunks:
            return _parse(b'', False)
        if isinstance(self._chunks[0], str):
            return parse(''.join(self._chunks))
        return parse(b''.join(self._chunks), self._encoding)


def create_parser(encoding=None) -> _Parser:
    """A parser fed with push(chunk) and finished with end(). Unlike src/ifc3way.js it collects the pieces and reads
    them at end(), because Python reads a whole file in one call and the fast path needs the text in one piece."""
    return _Parser(encoding)


def _parse(data: bytes, is_text: bool) -> Model:
    n = len(data)
    i = 3 if data.startswith(b'\xef\xbb\xbf') else 0
    k = data.find(b'\n')
    eol = b'\r\n' if k > 0 and data[k - 1] == 13 else b'\n'
    header, stmts, ids = [], [], array('q')
    data_params = None
    # 0 before ISO-10303-21, 1 before HEADER, 2 in HEADER, 3 between sections, 4 in DATA, 5 after END-ISO-10303-21.
    state = 0
    data_sections = 0
    line_at = lambda pos: data.count(b'\n', 0, pos) + 1
    data_at = 0  # where the DATA section's statements begin
    while state != 5:
        i = _skip_gap(data, i, n)
        if i < 0:  # a comment that never ends, starting at -i - 1
            raise ParseError('Unexpected end of input inside a statement, string or comment', line_at(-i - 1))
        if i >= n:
            break
        e, dirty = scan_statement(data, i, n)
        if e < 0:
            raise ParseError('Unexpected end of input inside a statement, string or comment', line_at(i))
        if state == 4 and data[i] == HASH:
            _entity(data, i, e, dirty, stmts, ids, line_at)
        else:
            st = canonical(data, i, e) if dirty else data[i:e]
            if state == 0:
                if st != b'ISO-10303-21':
                    raise ParseError('Expected ISO-10303-21;', line_at(i))
                state = 1
            elif state == 1:
                if st != b'HEADER':
                    raise ParseError('Expected HEADER;', line_at(i))
                state = 2
            elif state == 2:
                if st == b'ENDSEC':
                    state = 3
                elif st.find(b'(') <= 0 or st[-1] != CLOSE:
                    raise ParseError('Bad header record', line_at(i))
                else:
                    header.append(st)
            elif state == 3:
                if st == b'DATA' or st.startswith(b'DATA('):
                    data_sections += 1
                    if data_sections > 1:
                        raise ParseError('Only one DATA section is supported', line_at(i))
                    data_params = st[4:]
                    state = 4
                    data_at = e + 1
                    fast = _fast_data(data, e + 1, eol)
                    if fast is not None:
                        stmts, ids, e = fast[0], fast[1], fast[2] - 1
                elif st == b'END-ISO-10303-21':
                    state = 5
                else:
                    raise ParseError('Expected DATA; or END-ISO-10303-21;', line_at(i))
            else:
                if st != b'ENDSEC':
                    raise ParseError('Expected an entity instance or ENDSEC;', line_at(i))
                state = 3
        i = e + 1
    if state != 5:
        raise ParseError('Missing END-ISO-10303-21;', data.count(b'\n') + 1)
    if data_params is None:
        raise ParseError('Missing DATA section', data.count(b'\n') + 1)
    model = Model(header, data_params, eol, stmts, ids, is_text, data.find(b"'StepIdGuard'") >= 0)

    def line_of(index):
        # The line of entity `index`, found by reading the DATA section again; only needed to report a duplicate id.
        pos, count = data_at, 0
        while True:
            pos = _skip_gap(data, pos, n)
            if data[pos] == HASH:
                if count == index:
                    return line_at(pos)
                count += 1
            pos = scan_statement(data, pos, n)[0] + 1

    return finish_store(model, line_of)


def _skip_gap(data: bytes, i: int, n: int) -> int:
    """The index of the first byte at or after i that is neither whitespace nor inside a comment (n when there is
    none), or -k - 1 when a comment that starts at k never ends."""
    while i < n:
        c = data[i]
        if c <= 32:
            i += 1
            continue
        if c == SLASH and i + 1 < n and data[i + 1] == STAR:
            e = data.find(b'*/', i + 2)
            if e < 0:
                return -i - 1
            i = e + 2
            continue
        break
    return i


def _entity(data, s, e, dirty, stmts, ids, line_at):
    """Reads one entity instance #id=record (rules 2.5) into the store."""
    k = s + 1
    while k < e and 48 <= data[k] <= 57:
        k += 1
    digits = k - s - 1
    id_ = int(data[s + 1:k]) if digits else 0
    if id_ > MAX_ID:
        raise ParseError('Entity id has more than 15 digits', line_at(s))
    if digits > 0 and not dirty and data[k] == EQUALS:
        rec = data[k + 1:e]
    else:
        st = canonical(data, s, e)
        q = st.find(b'=')
        if digits == 0 or q != digits + 1:
            raise ParseError('Bad entity instance name', line_at(s))
        rec = st[q + 1:]
    if rec.find(b'(') < 0 or rec[-1:] != b')':
        raise ParseError(f'Bad record for #{id_}', line_at(s))
    stmts.append(b'#%d=%s;' % (id_, rec))
    ids.append(id_)


def parse(text, encoding=None) -> Model:
    """Parses a STEP file, given as bytes or str, into a model (rules 2). Bytes are read by `encoding`, or by the
    encoding decided per file (rules 2.6)."""
    if isinstance(text, str):
        model = _parse(text.encode('utf-8', 'surrogateescape'), True)
        model.encoding = text_info(text)
        return model
    data, info = read_bytes(bytes(text), encoding)
    model = _parse(data, False)
    model.encoding = info
    return model


# ------------------------------------------------------------------------------------------------ records

_TOKENS = re.compile(rb"'[^']*'|[(),]")
_REF_TOKENS = re.compile(rb"'[^']*'|#([0-9]+)|[(),]")
_STRING_OR_REF = re.compile(rb"('[^']*')|#([0-9]+)")
_REF = re.compile(rb"#[0-9]+")


def split_top(s: bytes, open_: int, close: int) -> list[bytes]:
    """Splits the parenthesised list s[open_] .. s[close] into its top-level items."""
    out = []
    if close == open_ + 1:
        return out
    depth = 0
    start = open_ + 1
    for m in _TOKENS.finditer(s, open_ + 1, close):
        c = s[m.start()]
        if c == OPEN:
            depth += 1
        elif c == CLOSE:
            depth -= 1
        elif c == COMMA and depth == 0:
            out.append(s[start:m.start()])
            start = m.start() + 1
    out.append(s[start:close])
    return out


def split_record(rec: bytes):
    """The type name and attribute texts of a simple record, or None for a complex instance (rules 2.5)."""
    p = rec.find(b'(')
    if p <= 0:
        return None
    return rec[:p], split_top(rec, p, len(rec) - 1)


def type_of(rec: bytes):
    p = rec.find(b'(')
    return rec[:p] if p > 0 else None


def class_name(rec: bytes):
    """The class of a record: its type name in upper case, or for a complex record the type names of its parts in
    upper case, written b'(A,B)' (rules 5.1). Only ASCII letters change case, as in src/ifc3way.js."""
    if rec[:1] != b'(':
        p = rec.find(b'(')
        return rec[:p].upper() if p > 0 else None
    names, depth, last = [], 0, 0
    for m in _TOKENS.finditer(rec):
        c = rec[m.start()]
        if c == OPEN:
            if depth == 1:
                names.append(rec[last:m.start()].upper())
            depth += 1
        elif c == CLOSE:
            depth -= 1
        last = m.end()
    return b'(' + b','.join(names) + b')'


_GLOBAL_ID = re.compile(rb"'[0-9A-Za-z_$]{22}'")


def gid_of(rec: bytes):
    """The GlobalId a simple record begins with: a first attribute that is a string of 22 characters of IFC's base-64
    alphabet (rules 5.1), or None."""
    p = rec.find(b'(')
    if p <= 0 or rec[p + 1:p + 2] != b"'" or rec[p + 24:p + 25] != b"'" or rec[p + 25:p + 26] not in (b',', b')'):
        return None
    g = rec[p + 1:p + 25]
    return g if _GLOBAL_ID.fullmatch(g) else None


def reborn(b: bytes, r: bytes) -> bool:
    """Whether a record that one side changed reads as another instance on the same id (rules 5.1): base's record
    begins with a GlobalId that the side's does not begin with, or base's has none and the class changed."""
    g = gid_of(b)
    return gid_of(r) != g if g is not None else class_name(r) != class_name(b)


_GUARD_VALUE = re.compile(rb"' *([0-9]{1,15}) *'")


def guards_of(S: Model) -> list:
    """The guards for STEP ids in a model (rules 4.4): loose IFCDOCUMENTREFERENCE records named 'StepIdGuard' with
    digits as their Identification, that no other record refers to; [(index, id, value)] in file order, kept on the
    model."""
    if S.guards is not None:
        return S.guards
    found = []
    if S.may_guard:
        for i in range(S.count):
            rec = rec_at(S, i)
            if b"'StepIdGuard'" not in rec:
                continue
            s = split_record(rec)
            if s is None or s[0].upper() != b'IFCDOCUMENTREFERENCE' or len(s[1]) < 3 or s[1][2] != b"'StepIdGuard'":
                continue
            m = _GUARD_VALUE.fullmatch(s[1][1])
            if m is not None:
                found.append((i, S.ids[i], int(m.group(1))))
    out = found
    if found:
        ids = {g[1] for g in found}
        marks = [b'#%d' % g[1] for g in found]
        referred = set()
        for i in range(S.count):
            rec = rec_at(S, i)
            if any(m in rec for m in marks):
                own = S.ids[i]
                for_each_ref(rec, lambda ref, attr, own=own: referred.add(ref) if ref in ids and ref != own else None)
        out = [g for g in found if g[1] not in referred]
    S.guards = out
    return out


def _hide_guards(S: Model, guards: list) -> Model:
    """A copy of the model with its guards taken out: they are not found by id and are passed over when the model
    is walked. The statements are shared, not copied."""
    if not guards:
        return S
    H = copy.copy(S)
    H.skip = {g[0] for g in guards}
    if S.table is not None:
        H.table = array('i', S.table)
        for g in guards:
            H.table[g[1]] = -1
    else:
        H.index = dict(S.index)
        for g in guards:
            del H.index[g[1]]
    return H


def for_each_ref(rec: bytes, fn) -> None:
    """Calls fn(id, attribute_index) for every reference outside strings; the index is None for complex instances."""
    if b'#' not in rec:
        return
    complex_ = rec[0] == OPEN
    depth = 0
    attr = 0
    for m in _REF_TOKENS.finditer(rec):
        if m.group(1) is not None:
            fn(int(m.group(1)), None if complex_ else attr)
            continue
        c = rec[m.start()]
        if c == OPEN:
            depth += 1
        elif c == CLOSE:
            depth -= 1
        elif c == COMMA and depth == 1:
            attr += 1


def rewrite_refs(rec: bytes, map_: dict) -> tuple[bytes, bool]:
    """The record with every reference #n that map_ holds replaced by #map_[n], and whether anything was replaced;
    strings are left alone (rules 4.3)."""
    if b'#' not in rec:
        return rec, False
    hit = False

    def repl(m):
        nonlocal hit
        if m.group(2) is not None:
            to = map_.get(int(m.group(2)))
            if to is not None:
                hit = True
                return b'#%d' % to
        return m.group(0)

    out = _STRING_OR_REF.sub(repl, rec)
    return (out, True) if hit else (rec, False)


def is_ref(tok: bytes) -> bool:
    return _REF.fullmatch(tok) is not None


def ref_list(v: bytes):
    """The items of a list of references, [] for $, or None when the value is anything else (rules 5.4)."""
    if v == b'$':
        return []
    if len(v) < 2 or v[0] != OPEN or v[-1] != CLOSE:
        return None
    items = split_top(v, 0, len(v) - 1)
    return items if all(map(is_ref, items)) else None


# The membership sets and attribute names of IFC2X3, IFC4 and IFC4X3, as the schemas declare them (rules 5.4, 9.1).
# BEGIN SCHEMA TABLES
# Generated by tools/schema_tables.py from buildingSMART's EXPRESS schemas; do not edit by hand.
# SET_TABLES lists, per entity, the indexes of its membership sets (docs/rules.md 5.4); ATTRIBUTE_NAMES
# lists, per entity, its parent and the names of its own explicit attributes, after a digit for the
# schemas that have that line: 1 IFC2X3, 2 IFC4, 4 IFC4X3, added up (docs/rules.md 9.1). Sources,
# (c) buildingSMART International Limited, used in software development with attribution: IFC2X3 and
# IFC4 from reference_schemas/ in github.com/buildingSMART/IFC4.3.x-development, IFC4X3 from annex A
# of the IFC 4.3 documentation.
#   IFC2X3: schema IFC2X3, file IFC2X3_TC1.exp
#   IFC4: schema IFC4, file IFC4_ADD2_TC1.exp
#   IFC4X3: schema IFC4X3_ADD2, file IFC4X3_ADD2.exp
SET_TABLES = {
    'IFC2X3': (
        'IFCACTUATORTYPE:5;IFCAIRTERMINALBOXTYPE:5;IFCAIRTERMINALTYPE:5;IFCAIRTOAIRHEATRECOVERYTYPE:5;'
        'IFCALARMTYPE:5;IFCAPPLIEDVALUERELATIONSHIP:1;IFCAPPROVALPROPERTYRELATIONSHIP:0;IFCBEAMTYPE:5;'
        'IFCBOILERTYPE:5;IFCBUILDINGELEMENTPROXYTYPE:5;IFCCABLECARRIERFITTINGTYPE:5;'
        'IFCCABLECARRIERSEGMENTTYPE:5;IFCCABLESEGMENTTYPE:5;IFCCHILLERTYPE:5;'
        'IFCCLASSIFICATIONITEMRELATIONSHIP:1;IFCCOILTYPE:5;IFCCOLUMNTYPE:5;IFCCOMPLEXPROPERTY:3;'
        'IFCCOMPRESSORTYPE:5;IFCCONDENSERTYPE:5;IFCCONSTRAINTCLASSIFICATIONRELATIONSHIP:1;'
        'IFCCONSTRAINTRELATIONSHIP:3;IFCCONTROLLERTYPE:5;IFCCOOLEDBEAMTYPE:5;IFCCOOLINGTOWERTYPE:5;'
        'IFCCOVERINGTYPE:5;IFCCURTAINWALLTYPE:5;IFCDAMPERTYPE:5;IFCDISCRETEACCESSORYTYPE:5;'
        'IFCDISTRIBUTIONCHAMBERELEMENTTYPE:5;IFCDISTRIBUTIONELEMENTTYPE:5;'
        'IFCDOCUMENTINFORMATIONRELATIONSHIP:1;IFCDOORSTYLE:5;IFCDUCTFITTINGTYPE:5;IFCDUCTSEGMENTTYPE:5;'
        'IFCDUCTSILENCERTYPE:5;IFCELECTRICAPPLIANCETYPE:5;IFCELECTRICFLOWSTORAGEDEVICETYPE:5;'
        'IFCELECTRICGENERATORTYPE:5;IFCELECTRICHEATERTYPE:5;IFCELECTRICMOTORTYPE:5;'
        'IFCELECTRICTIMECONTROLTYPE:5;IFCELEMENTQUANTITY:5;IFCEVAPORATIVECOOLERTYPE:5;IFCEVAPORATORTYPE:5;'
        'IFCEXTENDEDMATERIALPROPERTIES:1;IFCFANTYPE:5;IFCFASTENERTYPE:5;IFCFILTERTYPE:5;'
        'IFCFIRESUPPRESSIONTERMINALTYPE:5;IFCFLOWINSTRUMENTTYPE:5;IFCFLOWMETERTYPE:5;'
        'IFCFURNISHINGELEMENTTYPE:5;IFCFURNITURETYPE:5;IFCGASTERMINALTYPE:5;IFCHEATEXCHANGERTYPE:5;'
        'IFCHUMIDIFIERTYPE:5;IFCJUNCTIONBOXTYPE:5;IFCLAMPTYPE:5;IFCLIGHTFIXTURETYPE:5;'
        'IFCMATERIALCLASSIFICATIONRELATIONSHIP:0;IFCMECHANICALFASTENERTYPE:5;IFCMEMBERTYPE:5;'
        'IFCMOTORCONNECTIONTYPE:5;IFCORGANIZATIONRELATIONSHIP:3;IFCOUTLETTYPE:5;IFCPHYSICALCOMPLEXQUANTITY:2;'
        'IFCPIPEFITTINGTYPE:5;IFCPIPESEGMENTTYPE:5;IFCPLATETYPE:5;IFCPRESENTATIONLAYERASSIGNMENT:2;'
        'IFCPRESENTATIONLAYERWITHSTYLE:2;IFCPROPERTYCONSTRAINTRELATIONSHIP:1;IFCPROPERTYSET:4;'
        'IFCPROTECTIVEDEVICETYPE:5;IFCPUMPTYPE:5;IFCRAILINGTYPE:5;IFCRAMPFLIGHTTYPE:5;IFCRELAGGREGATES:5;'
        'IFCRELASSIGNSTASKS:4;IFCRELASSIGNSTOACTOR:4;IFCRELASSIGNSTOCONTROL:4;IFCRELASSIGNSTOGROUP:4;'
        'IFCRELASSIGNSTOPROCESS:4;IFCRELASSIGNSTOPRODUCT:4;IFCRELASSIGNSTOPROJECTORDER:4;'
        'IFCRELASSIGNSTORESOURCE:4;IFCRELASSOCIATES:4;IFCRELASSOCIATESAPPLIEDVALUE:4;'
        'IFCRELASSOCIATESAPPROVAL:4;IFCRELASSOCIATESCLASSIFICATION:4;IFCRELASSOCIATESCONSTRAINT:4;'
        'IFCRELASSOCIATESDOCUMENT:4;IFCRELASSOCIATESLIBRARY:4;IFCRELASSOCIATESMATERIAL:4;'
        'IFCRELASSOCIATESPROFILEPROPERTIES:4;IFCRELCONNECTSWITHREALIZINGELEMENTS:7;'
        'IFCRELCONTAINEDINSPATIALSTRUCTURE:4;IFCRELCOVERSBLDGELEMENTS:5;IFCRELCOVERSSPACES:5;'
        'IFCRELDEFINESBYPROPERTIES:4;IFCRELDEFINESBYTYPE:4;IFCRELFLOWCONTROLELEMENTS:4;IFCRELNESTS:5;'
        'IFCRELOCCUPIESSPACES:4;IFCRELOVERRIDESPROPERTIES:4,6;IFCRELREFERENCEDINSPATIALSTRUCTURE:4;'
        'IFCRELSCHEDULESCOSTITEMS:4;IFCRELSERVICESBUILDINGS:5;IFCSANITARYTERMINALTYPE:5;IFCSENSORTYPE:5;'
        'IFCSLABTYPE:5;IFCSPACEHEATERTYPE:5;IFCSPACETYPE:5;IFCSTACKTERMINALTYPE:5;IFCSTAIRFLIGHTTYPE:5;'
        'IFCSWITCHINGDEVICETYPE:5;IFCSYSTEMFURNITUREELEMENTTYPE:5;IFCTANKTYPE:5;'
        'IFCTIMESERIESREFERENCERELATIONSHIP:1;IFCTRANSFORMERTYPE:5;IFCTRANSPORTELEMENTTYPE:5;'
        'IFCTUBEBUNDLETYPE:5;IFCTYPEOBJECT:5;IFCTYPEPRODUCT:5;IFCUNITARYEQUIPMENTTYPE:5;IFCVALVETYPE:5;'
        'IFCVIBRATIONISOLATORTYPE:5;IFCWALLTYPE:5;IFCWASTETERMINALTYPE:5;IFCWINDOWSTYLE:5'),
    'IFC4': (
        'IFCACTUATORTYPE:5;IFCAIRTERMINALBOXTYPE:5;IFCAIRTERMINALTYPE:5;IFCAIRTOAIRHEATRECOVERYTYPE:5;'
        'IFCALARMTYPE:5;IFCAPPROVALRELATIONSHIP:3;IFCAUDIOVISUALAPPLIANCETYPE:5;IFCBEAMTYPE:5;'
        'IFCBOILERTYPE:5;IFCBUILDINGELEMENTPARTTYPE:5;IFCBUILDINGELEMENTPROXYTYPE:5;IFCBURNERTYPE:5;'
        'IFCCABLECARRIERFITTINGTYPE:5;IFCCABLECARRIERSEGMENTTYPE:5;IFCCABLEFITTINGTYPE:5;'
        'IFCCABLESEGMENTTYPE:5;IFCCHILLERTYPE:5;IFCCHIMNEYTYPE:5;IFCCIVILELEMENTTYPE:5;IFCCOILTYPE:5;'
        'IFCCOLUMNTYPE:5;IFCCOMMUNICATIONSAPPLIANCETYPE:5;IFCCOMPLEXPROPERTY:3;IFCCOMPLEXPROPERTYTEMPLATE:6;'
        'IFCCOMPRESSORTYPE:5;IFCCONDENSERTYPE:5;IFCCONSTRUCTIONEQUIPMENTRESOURCETYPE:5;'
        'IFCCONSTRUCTIONMATERIALRESOURCETYPE:5;IFCCONSTRUCTIONPRODUCTRESOURCETYPE:5;IFCCONTROLLERTYPE:5;'
        'IFCCOOLEDBEAMTYPE:5;IFCCOOLINGTOWERTYPE:5;IFCCOVERINGTYPE:5;IFCCREWRESOURCETYPE:5;'
        'IFCCURTAINWALLTYPE:5;IFCDAMPERTYPE:5;IFCDISCRETEACCESSORYTYPE:5;IFCDISTRIBUTIONCHAMBERELEMENTTYPE:5;'
        'IFCDISTRIBUTIONELEMENTTYPE:5;IFCDOCUMENTINFORMATIONRELATIONSHIP:3;IFCDOORSTYLE:5;IFCDOORTYPE:5;'
        'IFCDUCTFITTINGTYPE:5;IFCDUCTSEGMENTTYPE:5;IFCDUCTSILENCERTYPE:5;IFCELECTRICAPPLIANCETYPE:5;'
        'IFCELECTRICDISTRIBUTIONBOARDTYPE:5;IFCELECTRICFLOWSTORAGEDEVICETYPE:5;IFCELECTRICGENERATORTYPE:5;'
        'IFCELECTRICMOTORTYPE:5;IFCELECTRICTIMECONTROLTYPE:5;IFCELEMENTASSEMBLYTYPE:5;IFCELEMENTQUANTITY:5;'
        'IFCENGINETYPE:5;IFCEVAPORATIVECOOLERTYPE:5;IFCEVAPORATORTYPE:5;IFCEVENTTYPE:5;'
        'IFCEXTERNALREFERENCERELATIONSHIP:3;IFCFANTYPE:5;IFCFASTENERTYPE:5;IFCFILTERTYPE:5;'
        'IFCFIRESUPPRESSIONTERMINALTYPE:5;IFCFLOWINSTRUMENTTYPE:5;IFCFLOWMETERTYPE:5;IFCFOOTINGTYPE:5;'
        'IFCFURNISHINGELEMENTTYPE:5;IFCFURNITURETYPE:5;IFCGEOGRAPHICELEMENTTYPE:5;IFCHEATEXCHANGERTYPE:5;'
        'IFCHUMIDIFIERTYPE:5;IFCINTERCEPTORTYPE:5;IFCJUNCTIONBOXTYPE:5;IFCLABORRESOURCETYPE:5;IFCLAMPTYPE:5;'
        'IFCLIGHTFIXTURETYPE:5;IFCMATERIALCLASSIFICATIONRELATIONSHIP:0;IFCMATERIALCONSTITUENTSET:2;'
        'IFCMATERIALPROPERTIES:2;IFCMATERIALRELATIONSHIP:3;IFCMECHANICALFASTENERTYPE:5;'
        'IFCMEDICALDEVICETYPE:5;IFCMEMBERTYPE:5;IFCMOTORCONNECTIONTYPE:5;IFCORGANIZATIONRELATIONSHIP:3;'
        'IFCOUTLETTYPE:5;IFCPHYSICALCOMPLEXQUANTITY:2;IFCPILETYPE:5;IFCPIPEFITTINGTYPE:5;'
        'IFCPIPESEGMENTTYPE:5;IFCPLATETYPE:5;IFCPRESENTATIONLAYERASSIGNMENT:2;'
        'IFCPRESENTATIONLAYERWITHSTYLE:2;IFCPROCEDURETYPE:5;IFCPROFILEPROPERTIES:2;IFCPROPERTYSET:4;'
        'IFCPROPERTYSETTEMPLATE:6;IFCPROTECTIVEDEVICETRIPPINGUNITTYPE:5;IFCPROTECTIVEDEVICETYPE:5;'
        'IFCPUMPTYPE:5;IFCRAILINGTYPE:5;IFCRAMPFLIGHTTYPE:5;IFCRAMPTYPE:5;IFCREINFORCINGBARTYPE:5;'
        'IFCREINFORCINGMESHTYPE:5;IFCRELAGGREGATES:5;IFCRELASSIGNSTOACTOR:4;IFCRELASSIGNSTOCONTROL:4;'
        'IFCRELASSIGNSTOGROUP:4;IFCRELASSIGNSTOGROUPBYFACTOR:4;IFCRELASSIGNSTOPROCESS:4;'
        'IFCRELASSIGNSTOPRODUCT:4;IFCRELASSIGNSTORESOURCE:4;IFCRELASSOCIATESAPPROVAL:4;'
        'IFCRELASSOCIATESCLASSIFICATION:4;IFCRELASSOCIATESCONSTRAINT:4;IFCRELASSOCIATESDOCUMENT:4;'
        'IFCRELASSOCIATESLIBRARY:4;IFCRELASSOCIATESMATERIAL:4;IFCRELCONNECTSWITHREALIZINGELEMENTS:7;'
        'IFCRELCONTAINEDINSPATIALSTRUCTURE:4;IFCRELCOVERSBLDGELEMENTS:5;IFCRELCOVERSSPACES:5;'
        'IFCRELDECLARES:5;IFCRELDEFINESBYOBJECT:4;IFCRELDEFINESBYPROPERTIES:4,5;IFCRELDEFINESBYTEMPLATE:4;'
        'IFCRELDEFINESBYTYPE:4;IFCRELFLOWCONTROLELEMENTS:4;IFCRELREFERENCEDINSPATIALSTRUCTURE:4;'
        'IFCRELSERVICESBUILDINGS:5;IFCRESOURCEAPPROVALRELATIONSHIP:2;IFCRESOURCECONSTRAINTRELATIONSHIP:3;'
        'IFCROOFTYPE:5;IFCSANITARYTERMINALTYPE:5;IFCSENSORTYPE:5;IFCSHADINGDEVICETYPE:5;IFCSLABTYPE:5;'
        'IFCSOLARDEVICETYPE:5;IFCSPACEHEATERTYPE:5;IFCSPACETYPE:5;IFCSPATIALZONETYPE:5;'
        'IFCSTACKTERMINALTYPE:5;IFCSTAIRFLIGHTTYPE:5;IFCSTAIRTYPE:5;IFCSUBCONTRACTRESOURCETYPE:5;'
        'IFCSWITCHINGDEVICETYPE:5;IFCSYSTEMFURNITUREELEMENTTYPE:5;IFCTANKTYPE:5;IFCTASKTYPE:5;'
        'IFCTENDONANCHORTYPE:5;IFCTENDONTYPE:5;IFCTRANSFORMERTYPE:5;IFCTRANSPORTELEMENTTYPE:5;'
        'IFCTUBEBUNDLETYPE:5;IFCTYPEOBJECT:5;IFCTYPEPRODUCT:5;IFCUNITARYCONTROLELEMENTTYPE:5;'
        'IFCUNITARYEQUIPMENTTYPE:5;IFCVALVETYPE:5;IFCVIBRATIONISOLATORTYPE:5;IFCWALLTYPE:5;'
        'IFCWASTETERMINALTYPE:5;IFCWINDOWSTYLE:5;IFCWINDOWTYPE:5'),
    'IFC4X3': (
        'IFCACTUATORTYPE:5;IFCAIRTERMINALBOXTYPE:5;IFCAIRTERMINALTYPE:5;IFCAIRTOAIRHEATRECOVERYTYPE:5;'
        'IFCALARMTYPE:5;IFCAPPROVALRELATIONSHIP:3;IFCAUDIOVISUALAPPLIANCETYPE:5;IFCBEAMTYPE:5;'
        'IFCBEARINGTYPE:5;IFCBOILERTYPE:5;IFCBUILDINGELEMENTPARTTYPE:5;IFCBUILDINGELEMENTPROXYTYPE:5;'
        'IFCBUILTELEMENTTYPE:5;IFCBURNERTYPE:5;IFCCABLECARRIERFITTINGTYPE:5;IFCCABLECARRIERSEGMENTTYPE:5;'
        'IFCCABLEFITTINGTYPE:5;IFCCABLESEGMENTTYPE:5;IFCCAISSONFOUNDATIONTYPE:5;IFCCHILLERTYPE:5;'
        'IFCCHIMNEYTYPE:5;IFCCIVILELEMENTTYPE:5;IFCCOILTYPE:5;IFCCOLUMNTYPE:5;'
        'IFCCOMMUNICATIONSAPPLIANCETYPE:5;IFCCOMPLEXPROPERTY:3;IFCCOMPLEXPROPERTYTEMPLATE:6;'
        'IFCCOMPRESSORTYPE:5;IFCCONDENSERTYPE:5;IFCCONSTRUCTIONEQUIPMENTRESOURCETYPE:5;'
        'IFCCONSTRUCTIONMATERIALRESOURCETYPE:5;IFCCONSTRUCTIONPRODUCTRESOURCETYPE:5;IFCCONTROLLERTYPE:5;'
        'IFCCONVEYORSEGMENTTYPE:5;IFCCOOLEDBEAMTYPE:5;IFCCOOLINGTOWERTYPE:5;IFCCOURSETYPE:5;'
        'IFCCOVERINGTYPE:5;IFCCREWRESOURCETYPE:5;IFCCURTAINWALLTYPE:5;IFCDAMPERTYPE:5;'
        'IFCDEEPFOUNDATIONTYPE:5;IFCDISCRETEACCESSORYTYPE:5;IFCDISTRIBUTIONBOARDTYPE:5;'
        'IFCDISTRIBUTIONCHAMBERELEMENTTYPE:5;IFCDISTRIBUTIONELEMENTTYPE:5;'
        'IFCDOCUMENTINFORMATIONRELATIONSHIP:3;IFCDOORTYPE:5;IFCDUCTFITTINGTYPE:5;IFCDUCTSEGMENTTYPE:5;'
        'IFCDUCTSILENCERTYPE:5;IFCELECTRICAPPLIANCETYPE:5;IFCELECTRICDISTRIBUTIONBOARDTYPE:5;'
        'IFCELECTRICFLOWSTORAGEDEVICETYPE:5;IFCELECTRICFLOWTREATMENTDEVICETYPE:5;IFCELECTRICGENERATORTYPE:5;'
        'IFCELECTRICMOTORTYPE:5;IFCELECTRICTIMECONTROLTYPE:5;IFCELEMENTASSEMBLYTYPE:5;IFCELEMENTQUANTITY:5;'
        'IFCENGINETYPE:5;IFCEVAPORATIVECOOLERTYPE:5;IFCEVAPORATORTYPE:5;IFCEVENTTYPE:5;'
        'IFCEXTERNALREFERENCERELATIONSHIP:3;IFCFANTYPE:5;IFCFASTENERTYPE:5;IFCFILTERTYPE:5;'
        'IFCFIRESUPPRESSIONTERMINALTYPE:5;IFCFLOWINSTRUMENTTYPE:5;IFCFLOWMETERTYPE:5;IFCFOOTINGTYPE:5;'
        'IFCFURNISHINGELEMENTTYPE:5;IFCFURNITURETYPE:5;IFCGEOGRAPHICELEMENTTYPE:5;IFCHEATEXCHANGERTYPE:5;'
        'IFCHUMIDIFIERTYPE:5;IFCIMPACTPROTECTIONDEVICETYPE:5;IFCINTERCEPTORTYPE:5;IFCJUNCTIONBOXTYPE:5;'
        'IFCKERBTYPE:5;IFCLABORRESOURCETYPE:5;IFCLAMPTYPE:5;IFCLIGHTFIXTURETYPE:5;IFCLIQUIDTERMINALTYPE:5;'
        'IFCMATERIALCLASSIFICATIONRELATIONSHIP:0;IFCMATERIALCONSTITUENTSET:2;IFCMATERIALPROPERTIES:2;'
        'IFCMATERIALRELATIONSHIP:3;IFCMECHANICALFASTENERTYPE:5;IFCMEDICALDEVICETYPE:5;IFCMEMBERTYPE:5;'
        'IFCMOBILETELECOMMUNICATIONSAPPLIANCETYPE:5;IFCMOORINGDEVICETYPE:5;IFCMOTORCONNECTIONTYPE:5;'
        'IFCNAVIGATIONELEMENTTYPE:5;IFCORGANIZATIONRELATIONSHIP:3;IFCOUTLETTYPE:5;IFCPAVEMENTTYPE:5;'
        'IFCPHYSICALCOMPLEXQUANTITY:2;IFCPILETYPE:5;IFCPIPEFITTINGTYPE:5;IFCPIPESEGMENTTYPE:5;IFCPLATETYPE:5;'
        'IFCPRESENTATIONLAYERASSIGNMENT:2;IFCPRESENTATIONLAYERWITHSTYLE:2;IFCPROCEDURETYPE:5;'
        'IFCPROFILEPROPERTIES:2;IFCPROPERTYSET:4;IFCPROPERTYSETTEMPLATE:6;'
        'IFCPROTECTIVEDEVICETRIPPINGUNITTYPE:5;IFCPROTECTIVEDEVICETYPE:5;IFCPUMPTYPE:5;IFCRAILINGTYPE:5;'
        'IFCRAILTYPE:5;IFCRAMPFLIGHTTYPE:5;IFCRAMPTYPE:5;IFCREINFORCINGBARTYPE:5;IFCREINFORCINGMESHTYPE:5;'
        'IFCRELADHERESTOELEMENT:5;IFCRELAGGREGATES:5;IFCRELASSIGNSTOACTOR:4;IFCRELASSIGNSTOCONTROL:4;'
        'IFCRELASSIGNSTOGROUP:4;IFCRELASSIGNSTOGROUPBYFACTOR:4;IFCRELASSIGNSTOPROCESS:4;'
        'IFCRELASSIGNSTOPRODUCT:4;IFCRELASSIGNSTORESOURCE:4;IFCRELASSOCIATESAPPROVAL:4;'
        'IFCRELASSOCIATESCLASSIFICATION:4;IFCRELASSOCIATESCONSTRAINT:4;IFCRELASSOCIATESDOCUMENT:4;'
        'IFCRELASSOCIATESLIBRARY:4;IFCRELASSOCIATESMATERIAL:4;IFCRELASSOCIATESPROFILEDEF:4;'
        'IFCRELCONNECTSWITHREALIZINGELEMENTS:7;IFCRELCONTAINEDINSPATIALSTRUCTURE:4;'
        'IFCRELCOVERSBLDGELEMENTS:5;IFCRELCOVERSSPACES:5;IFCRELDECLARES:5;IFCRELDEFINESBYOBJECT:4;'
        'IFCRELDEFINESBYPROPERTIES:4,5;IFCRELDEFINESBYTEMPLATE:4;IFCRELDEFINESBYTYPE:4;'
        'IFCRELFLOWCONTROLELEMENTS:4;IFCRELPOSITIONS:5;IFCRELREFERENCEDINSPATIALSTRUCTURE:4;'
        'IFCRELSERVICESBUILDINGS:5;IFCRESOURCEAPPROVALRELATIONSHIP:2;IFCRESOURCECONSTRAINTRELATIONSHIP:3;'
        'IFCROOFTYPE:5;IFCSANITARYTERMINALTYPE:5;IFCSENSORTYPE:5;IFCSHADINGDEVICETYPE:5;IFCSIGNALTYPE:5;'
        'IFCSIGNTYPE:5;IFCSLABTYPE:5;IFCSOLARDEVICETYPE:5;IFCSPACEHEATERTYPE:5;IFCSPACETYPE:5;'
        'IFCSPATIALZONETYPE:5;IFCSTACKTERMINALTYPE:5;IFCSTAIRFLIGHTTYPE:5;IFCSTAIRTYPE:5;'
        'IFCSUBCONTRACTRESOURCETYPE:5;IFCSWITCHINGDEVICETYPE:5;IFCSYSTEMFURNITUREELEMENTTYPE:5;IFCTANKTYPE:5;'
        'IFCTASKTYPE:5;IFCTENDONANCHORTYPE:5;IFCTENDONCONDUITTYPE:5;IFCTENDONTYPE:5;IFCTRACKELEMENTTYPE:5;'
        'IFCTRANSFORMERTYPE:5;IFCTRANSPORTELEMENTTYPE:5;IFCTUBEBUNDLETYPE:5;IFCTYPEOBJECT:5;IFCTYPEPRODUCT:5;'
        'IFCUNITARYCONTROLELEMENTTYPE:5;IFCUNITARYEQUIPMENTTYPE:5;IFCVALVETYPE:5;IFCVEHICLETYPE:5;'
        'IFCVIBRATIONDAMPERTYPE:5;IFCVIBRATIONISOLATORTYPE:5;IFCWALLTYPE:5;IFCWASTETERMINALTYPE:5;'
        'IFCWINDOWTYPE:5'),
}
ATTRIBUTE_NAMES = (
    '1IFC2DCOMPOSITECURVE:IFCCOMPOSITECURVE:;'
    '6IFCACTIONREQUEST:IFCCONTROL:PredefinedType,Status,LongDescription;'
    '1IFCACTIONREQUEST:IFCCONTROL:RequestID;7IFCACTOR:IFCOBJECT:TheActor;'
    '7IFCACTORROLE::Role,UserDefinedRole,Description;'
    '6IFCACTUATOR:IFCDISTRIBUTIONCONTROLELEMENT:PredefinedType;'
    '7IFCACTUATORTYPE:IFCDISTRIBUTIONCONTROLELEMENTTYPE:PredefinedType;'
    '7IFCADDRESS::Purpose,Description,UserDefinedPurpose;6IFCADVANCEDBREP:IFCMANIFOLDSOLIDBREP:;'
    '6IFCADVANCEDBREPWITHVOIDS:IFCADVANCEDBREP:Voids;6IFCADVANCEDFACE:IFCFACESURFACE:;'
    '6IFCAIRTERMINAL:IFCFLOWTERMINAL:PredefinedType;6IFCAIRTERMINALBOX:IFCFLOWCONTROLLER:PredefinedType;'
    '7IFCAIRTERMINALBOXTYPE:IFCFLOWCONTROLLERTYPE:PredefinedType;'
    '7IFCAIRTERMINALTYPE:IFCFLOWTERMINALTYPE:PredefinedType;'
    '6IFCAIRTOAIRHEATRECOVERY:IFCENERGYCONVERSIONDEVICE:PredefinedType;'
    '7IFCAIRTOAIRHEATRECOVERYTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;'
    '6IFCALARM:IFCDISTRIBUTIONCONTROLELEMENT:PredefinedType;'
    '7IFCALARMTYPE:IFCDISTRIBUTIONCONTROLELEMENTTYPE:PredefinedType;'
    '4IFCALIGNMENT:IFCLINEARPOSITIONINGELEMENT:PredefinedType;'
    '4IFCALIGNMENTCANT:IFCLINEARELEMENT:RailHeadDistance;'
    '4IFCALIGNMENTCANTSEGMENT:IFCALIGNMENTPARAMETERSEGMENT:StartDistAlong,HorizontalLength,StartCantLeft,EndCantLeft,StartCantRight,EndCantRight,PredefinedType;'
    '4IFCALIGNMENTHORIZONTAL:IFCLINEARELEMENT:;'
    '4IFCALIGNMENTHORIZONTALSEGMENT:IFCALIGNMENTPARAMETERSEGMENT:StartPoint,StartDirection,StartRadiusOfCurvature,EndRadiusOfCurvature,SegmentLength,GravityCenterLineHeight,PredefinedType;'
    '4IFCALIGNMENTPARAMETERSEGMENT::StartTag,EndTag;'
    '4IFCALIGNMENTSEGMENT:IFCLINEARELEMENT:DesignParameters;4IFCALIGNMENTVERTICAL:IFCLINEARELEMENT:;'
    '4IFCALIGNMENTVERTICALSEGMENT:IFCALIGNMENTPARAMETERSEGMENT:StartDistAlong,HorizontalLength,StartHeight,StartGradient,EndGradient,RadiusOfCurvature,PredefinedType;'
    '1IFCANGULARDIMENSION:IFCDIMENSIONCURVEDIRECTEDCALLOUT:;3IFCANNOTATION:IFCPRODUCT:;'
    '4IFCANNOTATION:IFCPRODUCT:PredefinedType;1IFCANNOTATIONCURVEOCCURRENCE:IFCANNOTATIONOCCURRENCE:;'
    '7IFCANNOTATIONFILLAREA:IFCGEOMETRICREPRESENTATIONITEM:OuterBoundary,InnerBoundaries;'
    '1IFCANNOTATIONFILLAREAOCCURRENCE:IFCANNOTATIONOCCURRENCE:FillStyleTarget,GlobalOrLocal;'
    '1IFCANNOTATIONOCCURRENCE:IFCSTYLEDITEM:;'
    '1IFCANNOTATIONSURFACE:IFCGEOMETRICREPRESENTATIONITEM:Item,TextureCoordinates;'
    '1IFCANNOTATIONSURFACEOCCURRENCE:IFCANNOTATIONOCCURRENCE:;'
    '1IFCANNOTATIONSYMBOLOCCURRENCE:IFCANNOTATIONOCCURRENCE:;'
    '1IFCANNOTATIONTEXTOCCURRENCE:IFCANNOTATIONOCCURRENCE:;'
    '7IFCAPPLICATION::ApplicationDeveloper,Version,ApplicationFullName,ApplicationIdentifier;'
    '1IFCAPPLIEDVALUE::Name,Description,AppliedValue,UnitBasis,ApplicableDate,FixedUntilDate;'
    '6IFCAPPLIEDVALUE::Name,Description,AppliedValue,UnitBasis,ApplicableDate,FixedUntilDate,Category,Condition,ArithmeticOperator,Components;'
    '1IFCAPPLIEDVALUERELATIONSHIP::ComponentOfTotal,Components,ArithmeticOperator,Name,Description;'
    '1IFCAPPROVAL::Description,ApprovalDateTime,ApprovalStatus,ApprovalLevel,ApprovalQualifier,Name,Identifier;'
    '6IFCAPPROVAL::Identifier,Name,Description,TimeOfApproval,Status,Level,Qualifier,RequestingApproval,GivingApproval;'
    '1IFCAPPROVALACTORRELATIONSHIP::Actor,Approval,Role;'
    '1IFCAPPROVALPROPERTYRELATIONSHIP::ApprovedProperties,Approval;'
    '1IFCAPPROVALRELATIONSHIP::RelatedApproval,RelatingApproval,Description,Name;'
    '6IFCAPPROVALRELATIONSHIP:IFCRESOURCELEVELRELATIONSHIP:RelatingApproval,RelatedApprovals;'
    '7IFCARBITRARYCLOSEDPROFILEDEF:IFCPROFILEDEF:OuterCurve;'
    '7IFCARBITRARYOPENPROFILEDEF:IFCPROFILEDEF:Curve;'
    '7IFCARBITRARYPROFILEDEFWITHVOIDS:IFCARBITRARYCLOSEDPROFILEDEF:InnerCurves;'
    '1IFCASSET:IFCGROUP:AssetID,OriginalValue,CurrentValue,TotalReplacementCost,Owner,User,ResponsiblePerson,IncorporationDate,DepreciatedValue;'
    '6IFCASSET:IFCGROUP:Identification,OriginalValue,CurrentValue,TotalReplacementCost,Owner,User,ResponsiblePerson,IncorporationDate,DepreciatedValue;'
    '1IFCASYMMETRICISHAPEPROFILEDEF:IFCISHAPEPROFILEDEF:TopFlangeWidth,TopFlangeThickness,TopFlangeFilletRadius,CentreOfGravityInY;'
    '6IFCASYMMETRICISHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:BottomFlangeWidth,OverallDepth,WebThickness,BottomFlangeThickness,BottomFlangeFilletRadius,TopFlangeWidth,TopFlangeThickness,TopFlangeFilletRadius,BottomFlangeEdgeRadius,BottomFlangeSlope,TopFlangeEdgeRadius,TopFlangeSlope;'
    '6IFCAUDIOVISUALAPPLIANCE:IFCFLOWTERMINAL:PredefinedType;'
    '6IFCAUDIOVISUALAPPLIANCETYPE:IFCFLOWTERMINALTYPE:PredefinedType;'
    '7IFCAXIS1PLACEMENT:IFCPLACEMENT:Axis;7IFCAXIS2PLACEMENT2D:IFCPLACEMENT:RefDirection;'
    '7IFCAXIS2PLACEMENT3D:IFCPLACEMENT:Axis,RefDirection;'
    '4IFCAXIS2PLACEMENTLINEAR:IFCPLACEMENT:Axis,RefDirection;1IFCBEAM:IFCBUILDINGELEMENT:;'
    '2IFCBEAM:IFCBUILDINGELEMENT:PredefinedType;4IFCBEAM:IFCBUILTELEMENT:PredefinedType;'
    '2IFCBEAMSTANDARDCASE:IFCBEAM:;3IFCBEAMTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;'
    '4IFCBEAMTYPE:IFCBUILTELEMENTTYPE:PredefinedType;4IFCBEARING:IFCBUILTELEMENT:PredefinedType;'
    '4IFCBEARINGTYPE:IFCBUILTELEMENTTYPE:PredefinedType;1IFCBEZIERCURVE:IFCBSPLINECURVE:;'
    '7IFCBLOBTEXTURE:IFCSURFACETEXTURE:RasterFormat,RasterCode;'
    '7IFCBLOCK:IFCCSGPRIMITIVE3D:XLength,YLength,ZLength;'
    '6IFCBOILER:IFCENERGYCONVERSIONDEVICE:PredefinedType;'
    '7IFCBOILERTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;'
    '7IFCBOOLEANCLIPPINGRESULT:IFCBOOLEANRESULT:;'
    '7IFCBOOLEANRESULT:IFCGEOMETRICREPRESENTATIONITEM:Operator,FirstOperand,SecondOperand;'
    '4IFCBOREHOLE:IFCGEOTECHNICALASSEMBLY:;7IFCBOUNDARYCONDITION::Name;'
    '6IFCBOUNDARYCURVE:IFCCOMPOSITECURVEONSURFACE:;'
    '1IFCBOUNDARYEDGECONDITION:IFCBOUNDARYCONDITION:LinearStiffnessByLengthX,LinearStiffnessByLengthY,LinearStiffnessByLengthZ,RotationalStiffnessByLengthX,RotationalStiffnessByLengthY,RotationalStiffnessByLengthZ;'
    '6IFCBOUNDARYEDGECONDITION:IFCBOUNDARYCONDITION:TranslationalStiffnessByLengthX,TranslationalStiffnessByLengthY,TranslationalStiffnessByLengthZ,RotationalStiffnessByLengthX,RotationalStiffnessByLengthY,RotationalStiffnessByLengthZ;'
    '1IFCBOUNDARYFACECONDITION:IFCBOUNDARYCONDITION:LinearStiffnessByAreaX,LinearStiffnessByAreaY,LinearStiffnessByAreaZ;'
    '6IFCBOUNDARYFACECONDITION:IFCBOUNDARYCONDITION:TranslationalStiffnessByAreaX,TranslationalStiffnessByAreaY,TranslationalStiffnessByAreaZ;'
    '1IFCBOUNDARYNODECONDITION:IFCBOUNDARYCONDITION:LinearStiffnessX,LinearStiffnessY,LinearStiffnessZ,RotationalStiffnessX,RotationalStiffnessY,RotationalStiffnessZ;'
    '6IFCBOUNDARYNODECONDITION:IFCBOUNDARYCONDITION:TranslationalStiffnessX,TranslationalStiffnessY,TranslationalStiffnessZ,RotationalStiffnessX,RotationalStiffnessY,RotationalStiffnessZ;'
    '7IFCBOUNDARYNODECONDITIONWARPING:IFCBOUNDARYNODECONDITION:WarpingStiffness;'
    '7IFCBOUNDEDCURVE:IFCCURVE:;7IFCBOUNDEDSURFACE:IFCSURFACE:;'
    '7IFCBOUNDINGBOX:IFCGEOMETRICREPRESENTATIONITEM:Corner,XDim,YDim,ZDim;'
    '7IFCBOXEDHALFSPACE:IFCHALFSPACESOLID:Enclosure;4IFCBRIDGE:IFCFACILITY:PredefinedType;'
    '4IFCBRIDGEPART:IFCFACILITYPART:PredefinedType;'
    '7IFCBSPLINECURVE:IFCBOUNDEDCURVE:Degree,ControlPointsList,CurveForm,ClosedCurve,SelfIntersect;'
    '6IFCBSPLINECURVEWITHKNOTS:IFCBSPLINECURVE:KnotMultiplicities,Knots,KnotSpec;'
    '6IFCBSPLINESURFACE:IFCBOUNDEDSURFACE:UDegree,VDegree,ControlPointsList,SurfaceForm,UClosed,VClosed,SelfIntersect;'
    '6IFCBSPLINESURFACEWITHKNOTS:IFCBSPLINESURFACE:UMultiplicities,VMultiplicities,UKnots,VKnots,KnotSpec;'
    '4IFCBUILDING:IFCFACILITY:ElevationOfRefHeight,ElevationOfTerrain,BuildingAddress;'
    '3IFCBUILDING:IFCSPATIALSTRUCTUREELEMENT:ElevationOfRefHeight,ElevationOfTerrain,BuildingAddress;'
    '3IFCBUILDINGELEMENT:IFCELEMENT:;1IFCBUILDINGELEMENTCOMPONENT:IFCBUILDINGELEMENT:;'
    '1IFCBUILDINGELEMENTPART:IFCBUILDINGELEMENTCOMPONENT:;'
    '6IFCBUILDINGELEMENTPART:IFCELEMENTCOMPONENT:PredefinedType;'
    '6IFCBUILDINGELEMENTPARTTYPE:IFCELEMENTCOMPONENTTYPE:PredefinedType;'
    '1IFCBUILDINGELEMENTPROXY:IFCBUILDINGELEMENT:CompositionType;'
    '2IFCBUILDINGELEMENTPROXY:IFCBUILDINGELEMENT:PredefinedType;'
    '4IFCBUILDINGELEMENTPROXY:IFCBUILTELEMENT:PredefinedType;'
    '3IFCBUILDINGELEMENTPROXYTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;'
    '4IFCBUILDINGELEMENTPROXYTYPE:IFCBUILTELEMENTTYPE:PredefinedType;'
    '3IFCBUILDINGELEMENTTYPE:IFCELEMENTTYPE:;7IFCBUILDINGSTOREY:IFCSPATIALSTRUCTUREELEMENT:Elevation;'
    '6IFCBUILDINGSYSTEM:IFCSYSTEM:PredefinedType,LongName;4IFCBUILTELEMENT:IFCELEMENT:;'
    '4IFCBUILTELEMENTTYPE:IFCELEMENTTYPE:;4IFCBUILTSYSTEM:IFCSYSTEM:PredefinedType,LongName;'
    '6IFCBURNER:IFCENERGYCONVERSIONDEVICE:PredefinedType;'
    '6IFCBURNERTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;'
    '6IFCCABLECARRIERFITTING:IFCFLOWFITTING:PredefinedType;'
    '7IFCCABLECARRIERFITTINGTYPE:IFCFLOWFITTINGTYPE:PredefinedType;'
    '6IFCCABLECARRIERSEGMENT:IFCFLOWSEGMENT:PredefinedType;'
    '7IFCCABLECARRIERSEGMENTTYPE:IFCFLOWSEGMENTTYPE:PredefinedType;'
    '6IFCCABLEFITTING:IFCFLOWFITTING:PredefinedType;'
    '6IFCCABLEFITTINGTYPE:IFCFLOWFITTINGTYPE:PredefinedType;'
    '6IFCCABLESEGMENT:IFCFLOWSEGMENT:PredefinedType;'
    '7IFCCABLESEGMENTTYPE:IFCFLOWSEGMENTTYPE:PredefinedType;'
    '4IFCCAISSONFOUNDATION:IFCDEEPFOUNDATION:PredefinedType;'
    '4IFCCAISSONFOUNDATIONTYPE:IFCDEEPFOUNDATIONTYPE:PredefinedType;'
    '1IFCCALENDARDATE::DayComponent,MonthComponent,YearComponent;7IFCCARTESIANPOINT:IFCPOINT:Coordinates;'
    '2IFCCARTESIANPOINTLIST2D:IFCCARTESIANPOINTLIST:CoordList;'
    '4IFCCARTESIANPOINTLIST2D:IFCCARTESIANPOINTLIST:CoordList,TagList;'
    '2IFCCARTESIANPOINTLIST3D:IFCCARTESIANPOINTLIST:CoordList;'
    '4IFCCARTESIANPOINTLIST3D:IFCCARTESIANPOINTLIST:CoordList,TagList;'
    '6IFCCARTESIANPOINTLIST:IFCGEOMETRICREPRESENTATIONITEM:;'
    '7IFCCARTESIANTRANSFORMATIONOPERATOR2D:IFCCARTESIANTRANSFORMATIONOPERATOR:;'
    '7IFCCARTESIANTRANSFORMATIONOPERATOR2DNONUNIFORM:IFCCARTESIANTRANSFORMATIONOPERATOR2D:Scale2;'
    '7IFCCARTESIANTRANSFORMATIONOPERATOR3D:IFCCARTESIANTRANSFORMATIONOPERATOR:Axis3;'
    '7IFCCARTESIANTRANSFORMATIONOPERATOR3DNONUNIFORM:IFCCARTESIANTRANSFORMATIONOPERATOR3D:Scale2,Scale3;'
    '7IFCCARTESIANTRANSFORMATIONOPERATOR:IFCGEOMETRICREPRESENTATIONITEM:Axis1,Axis2,LocalOrigin,Scale;'
    '7IFCCENTERLINEPROFILEDEF:IFCARBITRARYOPENPROFILEDEF:Thickness;'
    '1IFCCHAMFEREDGEFEATURE:IFCEDGEFEATURE:Width,Height;'
    '6IFCCHILLER:IFCENERGYCONVERSIONDEVICE:PredefinedType;'
    '7IFCCHILLERTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;'
    '2IFCCHIMNEY:IFCBUILDINGELEMENT:PredefinedType;4IFCCHIMNEY:IFCBUILTELEMENT:PredefinedType;'
    '2IFCCHIMNEYTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;'
    '4IFCCHIMNEYTYPE:IFCBUILTELEMENTTYPE:PredefinedType;7IFCCIRCLE:IFCCONIC:Radius;'
    '7IFCCIRCLEHOLLOWPROFILEDEF:IFCCIRCLEPROFILEDEF:WallThickness;'
    '7IFCCIRCLEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:Radius;6IFCCIVILELEMENT:IFCELEMENT:;'
    '6IFCCIVILELEMENTTYPE:IFCELEMENTTYPE:;1IFCCLASSIFICATION::Source,Edition,EditionDate,Name;'
    '2IFCCLASSIFICATION:IFCEXTERNALINFORMATION:Source,Edition,EditionDate,Name,Description,Location,ReferenceTokens;'
    '4IFCCLASSIFICATION:IFCEXTERNALINFORMATION:Source,Edition,EditionDate,Name,Description,Specification,ReferenceTokens;'
    '1IFCCLASSIFICATIONITEM::Notation,ItemOf,Title;'
    '1IFCCLASSIFICATIONITEMRELATIONSHIP::RelatingItem,RelatedItems;'
    '1IFCCLASSIFICATIONNOTATION::NotationFacets;1IFCCLASSIFICATIONNOTATIONFACET::NotationValue;'
    '1IFCCLASSIFICATIONREFERENCE:IFCEXTERNALREFERENCE:ReferencedSource;'
    '6IFCCLASSIFICATIONREFERENCE:IFCEXTERNALREFERENCE:ReferencedSource,Description,Sort;'
    '7IFCCLOSEDSHELL:IFCCONNECTEDFACESET:;4IFCCLOTHOID:IFCSPIRAL:ClothoidConstant;'
    '6IFCCOIL:IFCENERGYCONVERSIONDEVICE:PredefinedType;'
    '7IFCCOILTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;'
    '7IFCCOLOURRGB:IFCCOLOURSPECIFICATION:Red,Green,Blue;'
    '6IFCCOLOURRGBLIST:IFCPRESENTATIONITEM:ColourList;1IFCCOLOURSPECIFICATION::Name;'
    '6IFCCOLOURSPECIFICATION:IFCPRESENTATIONITEM:Name;1IFCCOLUMN:IFCBUILDINGELEMENT:;'
    '2IFCCOLUMN:IFCBUILDINGELEMENT:PredefinedType;4IFCCOLUMN:IFCBUILTELEMENT:PredefinedType;'
    '2IFCCOLUMNSTANDARDCASE:IFCCOLUMN:;3IFCCOLUMNTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;'
    '4IFCCOLUMNTYPE:IFCBUILTELEMENTTYPE:PredefinedType;'
    '6IFCCOMMUNICATIONSAPPLIANCE:IFCFLOWTERMINAL:PredefinedType;'
    '6IFCCOMMUNICATIONSAPPLIANCETYPE:IFCFLOWTERMINALTYPE:PredefinedType;'
    '7IFCCOMPLEXPROPERTY:IFCPROPERTY:UsageName,HasProperties;'
    '6IFCCOMPLEXPROPERTYTEMPLATE:IFCPROPERTYTEMPLATE:UsageName,TemplateType,HasPropertyTemplates;'
    '7IFCCOMPOSITECURVE:IFCBOUNDEDCURVE:Segments,SelfIntersect;'
    '6IFCCOMPOSITECURVEONSURFACE:IFCCOMPOSITECURVE:;'
    '3IFCCOMPOSITECURVESEGMENT:IFCGEOMETRICREPRESENTATIONITEM:Transition,SameSense,ParentCurve;'
    '4IFCCOMPOSITECURVESEGMENT:IFCSEGMENT:SameSense,ParentCurve;'
    '7IFCCOMPOSITEPROFILEDEF:IFCPROFILEDEF:Profiles,Label;'
    '6IFCCOMPRESSOR:IFCFLOWMOVINGDEVICE:PredefinedType;'
    '7IFCCOMPRESSORTYPE:IFCFLOWMOVINGDEVICETYPE:PredefinedType;'
    '6IFCCONDENSER:IFCENERGYCONVERSIONDEVICE:PredefinedType;'
    '7IFCCONDENSERTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;1IFCCONDITION:IFCGROUP:;'
    '1IFCCONDITIONCRITERION:IFCCONTROL:Criterion,CriterionDateTime;7IFCCONIC:IFCCURVE:Position;'
    '7IFCCONNECTEDFACESET:IFCTOPOLOGICALREPRESENTATIONITEM:CfsFaces;'
    '7IFCCONNECTIONCURVEGEOMETRY:IFCCONNECTIONGEOMETRY:CurveOnRelatingElement,CurveOnRelatedElement;'
    '7IFCCONNECTIONGEOMETRY::;'
    '7IFCCONNECTIONPOINTECCENTRICITY:IFCCONNECTIONPOINTGEOMETRY:EccentricityInX,EccentricityInY,EccentricityInZ;'
    '7IFCCONNECTIONPOINTGEOMETRY:IFCCONNECTIONGEOMETRY:PointOnRelatingElement,PointOnRelatedElement;'
    '1IFCCONNECTIONPORTGEOMETRY:IFCCONNECTIONGEOMETRY:LocationAtRelatingElement,LocationAtRelatedElement,ProfileOfPort;'
    '7IFCCONNECTIONSURFACEGEOMETRY:IFCCONNECTIONGEOMETRY:SurfaceOnRelatingElement,SurfaceOnRelatedElement;'
    '6IFCCONNECTIONVOLUMEGEOMETRY:IFCCONNECTIONGEOMETRY:VolumeOnRelatingElement,VolumeOnRelatedElement;'
    '7IFCCONSTRAINT::Name,Description,ConstraintGrade,ConstraintSource,CreatingActor,CreationTime,UserDefinedGrade;'
    '1IFCCONSTRAINTAGGREGATIONRELATIONSHIP::Name,Description,RelatingConstraint,RelatedConstraints,LogicalAggregator;'
    '1IFCCONSTRAINTCLASSIFICATIONRELATIONSHIP::ClassifiedConstraint,RelatedClassifications;'
    '1IFCCONSTRAINTRELATIONSHIP::Name,Description,RelatingConstraint,RelatedConstraints;'
    '1IFCCONSTRUCTIONEQUIPMENTRESOURCE:IFCCONSTRUCTIONRESOURCE:;'
    '6IFCCONSTRUCTIONEQUIPMENTRESOURCE:IFCCONSTRUCTIONRESOURCE:PredefinedType;'
    '6IFCCONSTRUCTIONEQUIPMENTRESOURCETYPE:IFCCONSTRUCTIONRESOURCETYPE:PredefinedType;'
    '6IFCCONSTRUCTIONMATERIALRESOURCE:IFCCONSTRUCTIONRESOURCE:PredefinedType;'
    '1IFCCONSTRUCTIONMATERIALRESOURCE:IFCCONSTRUCTIONRESOURCE:Suppliers,UsageRatio;'
    '6IFCCONSTRUCTIONMATERIALRESOURCETYPE:IFCCONSTRUCTIONRESOURCETYPE:PredefinedType;'
    '1IFCCONSTRUCTIONPRODUCTRESOURCE:IFCCONSTRUCTIONRESOURCE:;'
    '6IFCCONSTRUCTIONPRODUCTRESOURCE:IFCCONSTRUCTIONRESOURCE:PredefinedType;'
    '6IFCCONSTRUCTIONPRODUCTRESOURCETYPE:IFCCONSTRUCTIONRESOURCETYPE:PredefinedType;'
    '1IFCCONSTRUCTIONRESOURCE:IFCRESOURCE:ResourceIdentifier,ResourceGroup,ResourceConsumption,BaseQuantity;'
    '6IFCCONSTRUCTIONRESOURCE:IFCRESOURCE:Usage,BaseCosts,BaseQuantity;'
    '6IFCCONSTRUCTIONRESOURCETYPE:IFCTYPERESOURCE:BaseCosts,BaseQuantity;'
    '6IFCCONTEXT:IFCOBJECTDEFINITION:ObjectType,LongName,Phase,RepresentationContexts,UnitsInContext;'
    '7IFCCONTEXTDEPENDENTUNIT:IFCNAMEDUNIT:Name;1IFCCONTROL:IFCOBJECT:;'
    '6IFCCONTROL:IFCOBJECT:Identification;6IFCCONTROLLER:IFCDISTRIBUTIONCONTROLELEMENT:PredefinedType;'
    '7IFCCONTROLLERTYPE:IFCDISTRIBUTIONCONTROLELEMENTTYPE:PredefinedType;'
    '7IFCCONVERSIONBASEDUNIT:IFCNAMEDUNIT:Name,ConversionFactor;'
    '6IFCCONVERSIONBASEDUNITWITHOFFSET:IFCCONVERSIONBASEDUNIT:ConversionOffset;'
    '4IFCCONVEYORSEGMENT:IFCFLOWSEGMENT:PredefinedType;'
    '4IFCCONVEYORSEGMENTTYPE:IFCFLOWSEGMENTTYPE:PredefinedType;'
    '6IFCCOOLEDBEAM:IFCENERGYCONVERSIONDEVICE:PredefinedType;'
    '7IFCCOOLEDBEAMTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;'
    '6IFCCOOLINGTOWER:IFCENERGYCONVERSIONDEVICE:PredefinedType;'
    '7IFCCOOLINGTOWERTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;'
    '1IFCCOORDINATEDUNIVERSALTIMEOFFSET::HourOffset,MinuteOffset,Sense;'
    '6IFCCOORDINATEOPERATION::SourceCRS,TargetCRS;'
    '4IFCCOORDINATEREFERENCESYSTEM::Name,Description,GeodeticDatum;'
    '2IFCCOORDINATEREFERENCESYSTEM::Name,Description,GeodeticDatum,VerticalDatum;'
    '4IFCCOSINESPIRAL:IFCSPIRAL:CosineTerm,ConstantTerm;1IFCCOSTITEM:IFCCONTROL:;'
    '6IFCCOSTITEM:IFCCONTROL:PredefinedType,CostValues,CostQuantities;'
    '6IFCCOSTSCHEDULE:IFCCONTROL:PredefinedType,Status,SubmittedOn,UpdateDate;'
    '1IFCCOSTSCHEDULE:IFCCONTROL:SubmittedBy,PreparedBy,SubmittedOn,Status,TargetUsers,UpdateDate,ID,PredefinedType;'
    '6IFCCOSTVALUE:IFCAPPLIEDVALUE:;1IFCCOSTVALUE:IFCAPPLIEDVALUE:CostType,Condition;'
    '4IFCCOURSE:IFCBUILTELEMENT:PredefinedType;4IFCCOURSETYPE:IFCBUILTELEMENTTYPE:PredefinedType;'
    '3IFCCOVERING:IFCBUILDINGELEMENT:PredefinedType;4IFCCOVERING:IFCBUILTELEMENT:PredefinedType;'
    '3IFCCOVERINGTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;'
    '4IFCCOVERINGTYPE:IFCBUILTELEMENTTYPE:PredefinedType;'
    '1IFCCRANERAILASHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:OverallHeight,BaseWidth2,Radius,HeadWidth,HeadDepth2,HeadDepth3,WebThickness,BaseWidth4,BaseDepth1,BaseDepth2,BaseDepth3,CentreOfGravityInY;'
    '1IFCCRANERAILFSHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:OverallHeight,HeadWidth,Radius,HeadDepth2,HeadDepth3,WebThickness,BaseDepth1,BaseDepth2,CentreOfGravityInY;'
    '1IFCCREWRESOURCE:IFCCONSTRUCTIONRESOURCE:;6IFCCREWRESOURCE:IFCCONSTRUCTIONRESOURCE:PredefinedType;'
    '6IFCCREWRESOURCETYPE:IFCCONSTRUCTIONRESOURCETYPE:PredefinedType;'
    '7IFCCSGPRIMITIVE3D:IFCGEOMETRICREPRESENTATIONITEM:Position;'
    '7IFCCSGSOLID:IFCSOLIDMODEL:TreeRootExpression;'
    '6IFCCSHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:Depth,Width,WallThickness,Girth,InternalFilletRadius;'
    '1IFCCSHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:Depth,Width,WallThickness,Girth,InternalFilletRadius,CentreOfGravityInX;'
    '1IFCCURRENCYRELATIONSHIP::RelatingMonetaryUnit,RelatedMonetaryUnit,ExchangeRate,RateDateTime,RateSource;'
    '6IFCCURRENCYRELATIONSHIP:IFCRESOURCELEVELRELATIONSHIP:RelatingMonetaryUnit,RelatedMonetaryUnit,ExchangeRate,RateDateTime,RateSource;'
    '1IFCCURTAINWALL:IFCBUILDINGELEMENT:;2IFCCURTAINWALL:IFCBUILDINGELEMENT:PredefinedType;'
    '4IFCCURTAINWALL:IFCBUILTELEMENT:PredefinedType;'
    '3IFCCURTAINWALLTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;'
    '4IFCCURTAINWALLTYPE:IFCBUILTELEMENTTYPE:PredefinedType;7IFCCURVE:IFCGEOMETRICREPRESENTATIONITEM:;'
    '7IFCCURVEBOUNDEDPLANE:IFCBOUNDEDSURFACE:BasisSurface,OuterBoundary,InnerBoundaries;'
    '6IFCCURVEBOUNDEDSURFACE:IFCBOUNDEDSURFACE:BasisSurface,Boundaries,ImplicitOuter;'
    '4IFCCURVESEGMENT:IFCSEGMENT:Placement,SegmentStart,SegmentLength,ParentCurve;'
    '1IFCCURVESTYLE:IFCPRESENTATIONSTYLE:CurveFont,CurveWidth,CurveColour;'
    '6IFCCURVESTYLE:IFCPRESENTATIONSTYLE:CurveFont,CurveWidth,CurveColour,ModelOrDraughting;'
    '1IFCCURVESTYLEFONT::Name,PatternList;6IFCCURVESTYLEFONT:IFCPRESENTATIONITEM:Name,PatternList;'
    '1IFCCURVESTYLEFONTANDSCALING::Name,CurveFont,CurveFontScaling;'
    '2IFCCURVESTYLEFONTANDSCALING:IFCPRESENTATIONITEM:Name,CurveFont,CurveFontScaling;'
    '4IFCCURVESTYLEFONTANDSCALING:IFCPRESENTATIONITEM:Name,CurveStyleFont,CurveFontScaling;'
    '1IFCCURVESTYLEFONTPATTERN::VisibleSegmentLength,InvisibleSegmentLength;'
    '6IFCCURVESTYLEFONTPATTERN:IFCPRESENTATIONITEM:VisibleSegmentLength,InvisibleSegmentLength;'
    '6IFCCYLINDRICALSURFACE:IFCELEMENTARYSURFACE:Radius;6IFCDAMPER:IFCFLOWCONTROLLER:PredefinedType;'
    '7IFCDAMPERTYPE:IFCFLOWCONTROLLERTYPE:PredefinedType;1IFCDATEANDTIME::DateComponent,TimeComponent;'
    '4IFCDEEPFOUNDATION:IFCBUILTELEMENT:;4IFCDEEPFOUNDATIONTYPE:IFCBUILTELEMENTTYPE:;'
    '1IFCDEFINEDSYMBOL:IFCGEOMETRICREPRESENTATIONITEM:Definition,Target;'
    '7IFCDERIVEDPROFILEDEF:IFCPROFILEDEF:ParentProfile,Operator,Label;'
    '3IFCDERIVEDUNIT::Elements,UnitType,UserDefinedType;'
    '4IFCDERIVEDUNIT::Elements,UnitType,UserDefinedType,Name;7IFCDERIVEDUNITELEMENT::Unit,Exponent;'
    '1IFCDIAMETERDIMENSION:IFCDIMENSIONCURVEDIRECTEDCALLOUT:;'
    '7IFCDIMENSIONALEXPONENTS::LengthExponent,MassExponent,TimeExponent,ElectricCurrentExponent,ThermodynamicTemperatureExponent,AmountOfSubstanceExponent,LuminousIntensityExponent;'
    '1IFCDIMENSIONCALLOUTRELATIONSHIP:IFCDRAUGHTINGCALLOUTRELATIONSHIP:;'
    '1IFCDIMENSIONCURVE:IFCANNOTATIONCURVEOCCURRENCE:;'
    '1IFCDIMENSIONCURVEDIRECTEDCALLOUT:IFCDRAUGHTINGCALLOUT:;'
    '1IFCDIMENSIONCURVETERMINATOR:IFCTERMINATORSYMBOL:Role;'
    '1IFCDIMENSIONPAIR:IFCDRAUGHTINGCALLOUTRELATIONSHIP:;'
    '7IFCDIRECTION:IFCGEOMETRICREPRESENTATIONITEM:DirectionRatios;'
    '4IFCDIRECTRIXCURVESWEPTAREASOLID:IFCSWEPTAREASOLID:Directrix,StartParam,EndParam;'
    '4IFCDIRECTRIXDERIVEDREFERENCESWEPTAREASOLID:IFCFIXEDREFERENCESWEPTAREASOLID:;'
    '1IFCDISCRETEACCESSORY:IFCELEMENTCOMPONENT:;6IFCDISCRETEACCESSORY:IFCELEMENTCOMPONENT:PredefinedType;'
    '1IFCDISCRETEACCESSORYTYPE:IFCELEMENTCOMPONENTTYPE:;'
    '6IFCDISCRETEACCESSORYTYPE:IFCELEMENTCOMPONENTTYPE:PredefinedType;'
    '4IFCDISTRIBUTIONBOARD:IFCFLOWCONTROLLER:PredefinedType;'
    '4IFCDISTRIBUTIONBOARDTYPE:IFCFLOWCONTROLLERTYPE:PredefinedType;'
    '1IFCDISTRIBUTIONCHAMBERELEMENT:IFCDISTRIBUTIONFLOWELEMENT:;'
    '6IFCDISTRIBUTIONCHAMBERELEMENT:IFCDISTRIBUTIONFLOWELEMENT:PredefinedType;'
    '7IFCDISTRIBUTIONCHAMBERELEMENTTYPE:IFCDISTRIBUTIONFLOWELEMENTTYPE:PredefinedType;'
    '6IFCDISTRIBUTIONCIRCUIT:IFCDISTRIBUTIONSYSTEM:;'
    '6IFCDISTRIBUTIONCONTROLELEMENT:IFCDISTRIBUTIONELEMENT:;'
    '1IFCDISTRIBUTIONCONTROLELEMENT:IFCDISTRIBUTIONELEMENT:ControlElementId;'
    '7IFCDISTRIBUTIONCONTROLELEMENTTYPE:IFCDISTRIBUTIONELEMENTTYPE:;7IFCDISTRIBUTIONELEMENT:IFCELEMENT:;'
    '7IFCDISTRIBUTIONELEMENTTYPE:IFCELEMENTTYPE:;7IFCDISTRIBUTIONFLOWELEMENT:IFCDISTRIBUTIONELEMENT:;'
    '7IFCDISTRIBUTIONFLOWELEMENTTYPE:IFCDISTRIBUTIONELEMENTTYPE:;'
    '1IFCDISTRIBUTIONPORT:IFCPORT:FlowDirection;'
    '6IFCDISTRIBUTIONPORT:IFCPORT:FlowDirection,PredefinedType,SystemType;'
    '6IFCDISTRIBUTIONSYSTEM:IFCSYSTEM:LongName,PredefinedType;'
    '1IFCDOCUMENTELECTRONICFORMAT::FileExtension,MimeContentType,MimeSubtype;'
    '1IFCDOCUMENTINFORMATION::DocumentId,Name,Description,DocumentReferences,Purpose,IntendedUse,Scope,Revision,DocumentOwner,Editors,CreationTime,LastRevisionTime,ElectronicFormat,ValidFrom,ValidUntil,Confidentiality,Status;'
    '6IFCDOCUMENTINFORMATION:IFCEXTERNALINFORMATION:Identification,Name,Description,Location,Purpose,IntendedUse,Scope,Revision,DocumentOwner,Editors,CreationTime,LastRevisionTime,ElectronicFormat,ValidFrom,ValidUntil,Confidentiality,Status;'
    '1IFCDOCUMENTINFORMATIONRELATIONSHIP::RelatingDocument,RelatedDocuments,RelationshipType;'
    '6IFCDOCUMENTINFORMATIONRELATIONSHIP:IFCRESOURCELEVELRELATIONSHIP:RelatingDocument,RelatedDocuments,RelationshipType;'
    '1IFCDOCUMENTREFERENCE:IFCEXTERNALREFERENCE:;'
    '6IFCDOCUMENTREFERENCE:IFCEXTERNALREFERENCE:Description,ReferencedDocument;'
    '1IFCDOOR:IFCBUILDINGELEMENT:OverallHeight,OverallWidth;'
    '2IFCDOOR:IFCBUILDINGELEMENT:OverallHeight,OverallWidth,PredefinedType,OperationType,UserDefinedOperationType;'
    '4IFCDOOR:IFCBUILTELEMENT:OverallHeight,OverallWidth,PredefinedType,OperationType,UserDefinedOperationType;'
    '6IFCDOORLININGPROPERTIES:IFCPREDEFINEDPROPERTYSET:LiningDepth,LiningThickness,ThresholdDepth,ThresholdThickness,TransomThickness,TransomOffset,LiningOffset,ThresholdOffset,CasingThickness,CasingDepth,ShapeAspectStyle,LiningToPanelOffsetX,LiningToPanelOffsetY;'
    '1IFCDOORLININGPROPERTIES:IFCPROPERTYSETDEFINITION:LiningDepth,LiningThickness,ThresholdDepth,ThresholdThickness,TransomThickness,TransomOffset,LiningOffset,ThresholdOffset,CasingThickness,CasingDepth,ShapeAspectStyle;'
    '6IFCDOORPANELPROPERTIES:IFCPREDEFINEDPROPERTYSET:PanelDepth,PanelOperation,PanelWidth,PanelPosition,ShapeAspectStyle;'
    '1IFCDOORPANELPROPERTIES:IFCPROPERTYSETDEFINITION:PanelDepth,PanelOperation,PanelWidth,PanelPosition,ShapeAspectStyle;'
    '2IFCDOORSTANDARDCASE:IFCDOOR:;'
    '3IFCDOORSTYLE:IFCTYPEPRODUCT:OperationType,ConstructionType,ParameterTakesPrecedence,Sizeable;'
    '2IFCDOORTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType,OperationType,ParameterTakesPrecedence,UserDefinedOperationType;'
    '4IFCDOORTYPE:IFCBUILTELEMENTTYPE:PredefinedType,OperationType,ParameterTakesPrecedence,UserDefinedOperationType;'
    '1IFCDRAUGHTINGCALLOUT:IFCGEOMETRICREPRESENTATIONITEM:Contents;'
    '1IFCDRAUGHTINGCALLOUTRELATIONSHIP::Name,Description,RelatingDraughtingCallout,RelatedDraughtingCallout;'
    '7IFCDRAUGHTINGPREDEFINEDCOLOUR:IFCPREDEFINEDCOLOUR:;'
    '7IFCDRAUGHTINGPREDEFINEDCURVEFONT:IFCPREDEFINEDCURVEFONT:;'
    '1IFCDRAUGHTINGPREDEFINEDTEXTFONT:IFCPREDEFINEDTEXTFONT:;'
    '6IFCDUCTFITTING:IFCFLOWFITTING:PredefinedType;7IFCDUCTFITTINGTYPE:IFCFLOWFITTINGTYPE:PredefinedType;'
    '6IFCDUCTSEGMENT:IFCFLOWSEGMENT:PredefinedType;7IFCDUCTSEGMENTTYPE:IFCFLOWSEGMENTTYPE:PredefinedType;'
    '6IFCDUCTSILENCER:IFCFLOWTREATMENTDEVICE:PredefinedType;'
    '7IFCDUCTSILENCERTYPE:IFCFLOWTREATMENTDEVICETYPE:PredefinedType;'
    '4IFCEARTHWORKSCUT:IFCFEATUREELEMENTSUBTRACTION:PredefinedType;'
    '4IFCEARTHWORKSELEMENT:IFCBUILTELEMENT:;4IFCEARTHWORKSFILL:IFCEARTHWORKSELEMENT:PredefinedType;'
    '7IFCEDGE:IFCTOPOLOGICALREPRESENTATIONITEM:EdgeStart,EdgeEnd;'
    '7IFCEDGECURVE:IFCEDGE:EdgeGeometry,SameSense;'
    '1IFCEDGEFEATURE:IFCFEATUREELEMENTSUBTRACTION:FeatureLength;7IFCEDGELOOP:IFCLOOP:EdgeList;'
    '1IFCELECTRICALBASEPROPERTIES:IFCENERGYPROPERTIES:ElectricCurrentType,InputVoltage,InputFrequency,FullLoadCurrent,MinimumCircuitCurrent,MaximumPowerInput,RatedPowerInput,InputPhase;'
    '1IFCELECTRICALCIRCUIT:IFCSYSTEM:;1IFCELECTRICALELEMENT:IFCELEMENT:;'
    '6IFCELECTRICAPPLIANCE:IFCFLOWTERMINAL:PredefinedType;'
    '7IFCELECTRICAPPLIANCETYPE:IFCFLOWTERMINALTYPE:PredefinedType;'
    '6IFCELECTRICDISTRIBUTIONBOARD:IFCFLOWCONTROLLER:PredefinedType;'
    '6IFCELECTRICDISTRIBUTIONBOARDTYPE:IFCFLOWCONTROLLERTYPE:PredefinedType;'
    '1IFCELECTRICDISTRIBUTIONPOINT:IFCFLOWCONTROLLER:DistributionPointFunction,UserDefinedFunction;'
    '6IFCELECTRICFLOWSTORAGEDEVICE:IFCFLOWSTORAGEDEVICE:PredefinedType;'
    '7IFCELECTRICFLOWSTORAGEDEVICETYPE:IFCFLOWSTORAGEDEVICETYPE:PredefinedType;'
    '4IFCELECTRICFLOWTREATMENTDEVICE:IFCFLOWTREATMENTDEVICE:PredefinedType;'
    '4IFCELECTRICFLOWTREATMENTDEVICETYPE:IFCFLOWTREATMENTDEVICETYPE:PredefinedType;'
    '6IFCELECTRICGENERATOR:IFCENERGYCONVERSIONDEVICE:PredefinedType;'
    '7IFCELECTRICGENERATORTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;'
    '1IFCELECTRICHEATERTYPE:IFCFLOWTERMINALTYPE:PredefinedType;'
    '6IFCELECTRICMOTOR:IFCENERGYCONVERSIONDEVICE:PredefinedType;'
    '7IFCELECTRICMOTORTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;'
    '6IFCELECTRICTIMECONTROL:IFCFLOWCONTROLLER:PredefinedType;'
    '7IFCELECTRICTIMECONTROLTYPE:IFCFLOWCONTROLLERTYPE:PredefinedType;7IFCELEMENT:IFCPRODUCT:Tag;'
    '7IFCELEMENTARYSURFACE:IFCSURFACE:Position;'
    '7IFCELEMENTASSEMBLY:IFCELEMENT:AssemblyPlace,PredefinedType;'
    '6IFCELEMENTASSEMBLYTYPE:IFCELEMENTTYPE:PredefinedType;7IFCELEMENTCOMPONENT:IFCELEMENT:;'
    '7IFCELEMENTCOMPONENTTYPE:IFCELEMENTTYPE:;'
    '1IFCELEMENTQUANTITY:IFCPROPERTYSETDEFINITION:MethodOfMeasurement,Quantities;'
    '6IFCELEMENTQUANTITY:IFCQUANTITYSET:MethodOfMeasurement,Quantities;'
    '7IFCELEMENTTYPE:IFCTYPEPRODUCT:ElementType;7IFCELLIPSE:IFCCONIC:SemiAxis1,SemiAxis2;'
    '7IFCELLIPSEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:SemiAxis1,SemiAxis2;'
    '7IFCENERGYCONVERSIONDEVICE:IFCDISTRIBUTIONFLOWELEMENT:;'
    '7IFCENERGYCONVERSIONDEVICETYPE:IFCDISTRIBUTIONFLOWELEMENTTYPE:;'
    '1IFCENERGYPROPERTIES:IFCPROPERTYSETDEFINITION:EnergySequence,UserDefinedEnergySequence;'
    '6IFCENGINE:IFCENERGYCONVERSIONDEVICE:PredefinedType;'
    '6IFCENGINETYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;'
    '1IFCENVIRONMENTALIMPACTVALUE:IFCAPPLIEDVALUE:ImpactType,Category,UserDefinedCategory;'
    '1IFCEQUIPMENTELEMENT:IFCELEMENT:;1IFCEQUIPMENTSTANDARD:IFCCONTROL:;'
    '6IFCEVAPORATIVECOOLER:IFCENERGYCONVERSIONDEVICE:PredefinedType;'
    '7IFCEVAPORATIVECOOLERTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;'
    '6IFCEVAPORATOR:IFCENERGYCONVERSIONDEVICE:PredefinedType;'
    '7IFCEVAPORATORTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;'
    '6IFCEVENT:IFCPROCESS:PredefinedType,EventTriggerType,UserDefinedEventTriggerType,EventOccurenceTime;'
    '6IFCEVENTTIME:IFCSCHEDULINGTIME:ActualDate,EarlyDate,LateDate,ScheduleDate;'
    '6IFCEVENTTYPE:IFCTYPEPROCESS:PredefinedType,EventTriggerType,UserDefinedEventTriggerType;'
    '1IFCEXTENDEDMATERIALPROPERTIES:IFCMATERIALPROPERTIES:ExtendedProperties,Description,Name;'
    '6IFCEXTENDEDPROPERTIES:IFCPROPERTYABSTRACTION:Name,Description,Properties;6IFCEXTERNALINFORMATION::;'
    '7IFCEXTERNALLYDEFINEDHATCHSTYLE:IFCEXTERNALREFERENCE:;'
    '7IFCEXTERNALLYDEFINEDSURFACESTYLE:IFCEXTERNALREFERENCE:;'
    '1IFCEXTERNALLYDEFINEDSYMBOL:IFCEXTERNALREFERENCE:;'
    '7IFCEXTERNALLYDEFINEDTEXTFONT:IFCEXTERNALREFERENCE:;'
    '6IFCEXTERNALREFERENCE::Location,Identification,Name;'
    '1IFCEXTERNALREFERENCE::Location,ItemReference,Name;'
    '6IFCEXTERNALREFERENCERELATIONSHIP:IFCRESOURCELEVELRELATIONSHIP:RelatingReference,RelatedResourceObjects;'
    '6IFCEXTERNALSPATIALELEMENT:IFCEXTERNALSPATIALSTRUCTUREELEMENT:PredefinedType;'
    '6IFCEXTERNALSPATIALSTRUCTUREELEMENT:IFCSPATIALELEMENT:;'
    '7IFCEXTRUDEDAREASOLID:IFCSWEPTAREASOLID:ExtrudedDirection,Depth;'
    '6IFCEXTRUDEDAREASOLIDTAPERED:IFCEXTRUDEDAREASOLID:EndSweptArea;'
    '7IFCFACE:IFCTOPOLOGICALREPRESENTATIONITEM:Bounds;'
    '7IFCFACEBASEDSURFACEMODEL:IFCGEOMETRICREPRESENTATIONITEM:FbsmFaces;'
    '7IFCFACEBOUND:IFCTOPOLOGICALREPRESENTATIONITEM:Bound,Orientation;7IFCFACEOUTERBOUND:IFCFACEBOUND:;'
    '7IFCFACESURFACE:IFCFACE:FaceSurface,SameSense;7IFCFACETEDBREP:IFCMANIFOLDSOLIDBREP:;'
    '6IFCFACETEDBREPWITHVOIDS:IFCFACETEDBREP:Voids;1IFCFACETEDBREPWITHVOIDS:IFCMANIFOLDSOLIDBREP:Voids;'
    '4IFCFACILITY:IFCSPATIALSTRUCTUREELEMENT:;4IFCFACILITYPART:IFCSPATIALSTRUCTUREELEMENT:UsageType;'
    '4IFCFACILITYPARTCOMMON:IFCFACILITYPART:PredefinedType;'
    '7IFCFAILURECONNECTIONCONDITION:IFCSTRUCTURALCONNECTIONCONDITION:TensionFailureX,TensionFailureY,TensionFailureZ,CompressionFailureX,CompressionFailureY,CompressionFailureZ;'
    '6IFCFAN:IFCFLOWMOVINGDEVICE:PredefinedType;7IFCFANTYPE:IFCFLOWMOVINGDEVICETYPE:PredefinedType;'
    '1IFCFASTENER:IFCELEMENTCOMPONENT:;6IFCFASTENER:IFCELEMENTCOMPONENT:PredefinedType;'
    '1IFCFASTENERTYPE:IFCELEMENTCOMPONENTTYPE:;6IFCFASTENERTYPE:IFCELEMENTCOMPONENTTYPE:PredefinedType;'
    '7IFCFEATUREELEMENT:IFCELEMENT:;7IFCFEATUREELEMENTADDITION:IFCFEATUREELEMENT:;'
    '7IFCFEATUREELEMENTSUBTRACTION:IFCFEATUREELEMENT:;1IFCFILLAREASTYLE:IFCPRESENTATIONSTYLE:FillStyles;'
    '4IFCFILLAREASTYLE:IFCPRESENTATIONSTYLE:FillStyles,ModelOrDraughting;'
    '2IFCFILLAREASTYLE:IFCPRESENTATIONSTYLE:FillStyles,ModelorDraughting;'
    '7IFCFILLAREASTYLEHATCHING:IFCGEOMETRICREPRESENTATIONITEM:HatchLineAppearance,StartOfNextHatchLine,PointOfReferenceHatchLine,PatternStart,HatchLineAngle;'
    '7IFCFILLAREASTYLETILES:IFCGEOMETRICREPRESENTATIONITEM:TilingPattern,Tiles,TilingScale;'
    '1IFCFILLAREASTYLETILESYMBOLWITHSTYLE:IFCGEOMETRICREPRESENTATIONITEM:Symbol;'
    '6IFCFILTER:IFCFLOWTREATMENTDEVICE:PredefinedType;'
    '7IFCFILTERTYPE:IFCFLOWTREATMENTDEVICETYPE:PredefinedType;'
    '6IFCFIRESUPPRESSIONTERMINAL:IFCFLOWTERMINAL:PredefinedType;'
    '7IFCFIRESUPPRESSIONTERMINALTYPE:IFCFLOWTERMINALTYPE:PredefinedType;'
    '4IFCFIXEDREFERENCESWEPTAREASOLID:IFCDIRECTRIXCURVESWEPTAREASOLID:FixedReference;'
    '2IFCFIXEDREFERENCESWEPTAREASOLID:IFCSWEPTAREASOLID:Directrix,StartParam,EndParam,FixedReference;'
    '7IFCFLOWCONTROLLER:IFCDISTRIBUTIONFLOWELEMENT:;'
    '7IFCFLOWCONTROLLERTYPE:IFCDISTRIBUTIONFLOWELEMENTTYPE:;7IFCFLOWFITTING:IFCDISTRIBUTIONFLOWELEMENT:;'
    '7IFCFLOWFITTINGTYPE:IFCDISTRIBUTIONFLOWELEMENTTYPE:;'
    '6IFCFLOWINSTRUMENT:IFCDISTRIBUTIONCONTROLELEMENT:PredefinedType;'
    '7IFCFLOWINSTRUMENTTYPE:IFCDISTRIBUTIONCONTROLELEMENTTYPE:PredefinedType;'
    '6IFCFLOWMETER:IFCFLOWCONTROLLER:PredefinedType;'
    '7IFCFLOWMETERTYPE:IFCFLOWCONTROLLERTYPE:PredefinedType;'
    '7IFCFLOWMOVINGDEVICE:IFCDISTRIBUTIONFLOWELEMENT:;'
    '7IFCFLOWMOVINGDEVICETYPE:IFCDISTRIBUTIONFLOWELEMENTTYPE:;'
    '7IFCFLOWSEGMENT:IFCDISTRIBUTIONFLOWELEMENT:;7IFCFLOWSEGMENTTYPE:IFCDISTRIBUTIONFLOWELEMENTTYPE:;'
    '7IFCFLOWSTORAGEDEVICE:IFCDISTRIBUTIONFLOWELEMENT:;'
    '7IFCFLOWSTORAGEDEVICETYPE:IFCDISTRIBUTIONFLOWELEMENTTYPE:;'
    '7IFCFLOWTERMINAL:IFCDISTRIBUTIONFLOWELEMENT:;7IFCFLOWTERMINALTYPE:IFCDISTRIBUTIONFLOWELEMENTTYPE:;'
    '7IFCFLOWTREATMENTDEVICE:IFCDISTRIBUTIONFLOWELEMENT:;'
    '7IFCFLOWTREATMENTDEVICETYPE:IFCDISTRIBUTIONFLOWELEMENTTYPE:;'
    '1IFCFLUIDFLOWPROPERTIES:IFCPROPERTYSETDEFINITION:PropertySource,FlowConditionTimeSeries,VelocityTimeSeries,FlowrateTimeSeries,Fluid,PressureTimeSeries,UserDefinedPropertySource,TemperatureSingleValue,WetBulbTemperatureSingleValue,WetBulbTemperatureTimeSeries,TemperatureTimeSeries,FlowrateSingleValue,FlowConditionSingleValue,VelocitySingleValue,PressureSingleValue;'
    '3IFCFOOTING:IFCBUILDINGELEMENT:PredefinedType;4IFCFOOTING:IFCBUILTELEMENT:PredefinedType;'
    '2IFCFOOTINGTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;'
    '4IFCFOOTINGTYPE:IFCBUILTELEMENTTYPE:PredefinedType;'
    '1IFCFUELPROPERTIES:IFCMATERIALPROPERTIES:CombustionTemperature,CarbonContent,LowerHeatingValue,HigherHeatingValue;'
    '7IFCFURNISHINGELEMENT:IFCELEMENT:;7IFCFURNISHINGELEMENTTYPE:IFCELEMENTTYPE:;'
    '6IFCFURNITURE:IFCFURNISHINGELEMENT:PredefinedType;1IFCFURNITURESTANDARD:IFCCONTROL:;'
    '1IFCFURNITURETYPE:IFCFURNISHINGELEMENTTYPE:AssemblyPlace;'
    '6IFCFURNITURETYPE:IFCFURNISHINGELEMENTTYPE:AssemblyPlace,PredefinedType;'
    '1IFCGASTERMINALTYPE:IFCFLOWTERMINALTYPE:PredefinedType;'
    '1IFCGENERALMATERIALPROPERTIES:IFCMATERIALPROPERTIES:MolecularWeight,Porosity,MassDensity;'
    '1IFCGENERALPROFILEPROPERTIES:IFCPROFILEPROPERTIES:PhysicalWeight,Perimeter,MinimumPlateThickness,MaximumPlateThickness,CrossSectionArea;'
    '4IFCGEOGRAPHICCRS:IFCCOORDINATEREFERENCESYSTEM:PrimeMeridian,AngleUnit,HeightUnit;'
    '6IFCGEOGRAPHICELEMENT:IFCELEMENT:PredefinedType;'
    '6IFCGEOGRAPHICELEMENTTYPE:IFCELEMENTTYPE:PredefinedType;7IFCGEOMETRICCURVESET:IFCGEOMETRICSET:;'
    '7IFCGEOMETRICREPRESENTATIONCONTEXT:IFCREPRESENTATIONCONTEXT:CoordinateSpaceDimension,Precision,WorldCoordinateSystem,TrueNorth;'
    '7IFCGEOMETRICREPRESENTATIONITEM:IFCREPRESENTATIONITEM:;'
    '7IFCGEOMETRICREPRESENTATIONSUBCONTEXT:IFCGEOMETRICREPRESENTATIONCONTEXT:ParentContext,TargetScale,TargetView,UserDefinedTargetView;'
    '7IFCGEOMETRICSET:IFCGEOMETRICREPRESENTATIONITEM:Elements;4IFCGEOMODEL:IFCGEOTECHNICALASSEMBLY:;'
    '4IFCGEOSLICE:IFCGEOTECHNICALASSEMBLY:;4IFCGEOTECHNICALASSEMBLY:IFCGEOTECHNICALELEMENT:;'
    '4IFCGEOTECHNICALELEMENT:IFCELEMENT:;4IFCGEOTECHNICALSTRATUM:IFCGEOTECHNICALELEMENT:PredefinedType;'
    '4IFCGRADIENTCURVE:IFCCOMPOSITECURVE:BaseCurve,EndPoint;'
    '4IFCGRID:IFCPOSITIONINGELEMENT:UAxes,VAxes,WAxes,PredefinedType;'
    '1IFCGRID:IFCPRODUCT:UAxes,VAxes,WAxes;2IFCGRID:IFCPRODUCT:UAxes,VAxes,WAxes,PredefinedType;'
    '7IFCGRIDAXIS::AxisTag,AxisCurve,SameSense;'
    '7IFCGRIDPLACEMENT:IFCOBJECTPLACEMENT:PlacementLocation,PlacementRefDirection;7IFCGROUP:IFCOBJECT:;'
    '7IFCHALFSPACESOLID:IFCGEOMETRICREPRESENTATIONITEM:BaseSurface,AgreementFlag;'
    '6IFCHEATEXCHANGER:IFCENERGYCONVERSIONDEVICE:PredefinedType;'
    '7IFCHEATEXCHANGERTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;'
    '6IFCHUMIDIFIER:IFCENERGYCONVERSIONDEVICE:PredefinedType;'
    '7IFCHUMIDIFIERTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;'
    '1IFCHYGROSCOPICMATERIALPROPERTIES:IFCMATERIALPROPERTIES:UpperVaporResistanceFactor,LowerVaporResistanceFactor,IsothermalMoistureCapacity,VaporPermeability,MoistureDiffusivity;'
    '6IFCIMAGETEXTURE:IFCSURFACETEXTURE:URLReference;1IFCIMAGETEXTURE:IFCSURFACETEXTURE:UrlReference;'
    '4IFCIMPACTPROTECTIONDEVICE:IFCELEMENTCOMPONENT:PredefinedType;'
    '4IFCIMPACTPROTECTIONDEVICETYPE:IFCELEMENTCOMPONENTTYPE:PredefinedType;'
    '6IFCINDEXEDCOLOURMAP:IFCPRESENTATIONITEM:MappedTo,Opacity,Colours,ColourIndex;'
    '6IFCINDEXEDPOLYCURVE:IFCBOUNDEDCURVE:Points,Segments,SelfIntersect;'
    '6IFCINDEXEDPOLYGONALFACE:IFCTESSELLATEDITEM:CoordIndex;'
    '6IFCINDEXEDPOLYGONALFACEWITHVOIDS:IFCINDEXEDPOLYGONALFACE:InnerCoordIndices;'
    '4IFCINDEXEDPOLYGONALTEXTUREMAP:IFCINDEXEDTEXTUREMAP:TexCoordIndices;'
    '6IFCINDEXEDTEXTUREMAP:IFCTEXTURECOORDINATE:MappedTo,TexCoords;'
    '6IFCINDEXEDTRIANGLETEXTUREMAP:IFCINDEXEDTEXTUREMAP:TexCoordIndex;'
    '6IFCINTERCEPTOR:IFCFLOWTREATMENTDEVICE:PredefinedType;'
    '6IFCINTERCEPTORTYPE:IFCFLOWTREATMENTDEVICETYPE:PredefinedType;'
    '6IFCINTERSECTIONCURVE:IFCSURFACECURVE:;'
    '1IFCINVENTORY:IFCGROUP:InventoryType,Jurisdiction,ResponsiblePersons,LastUpdateDate,CurrentValue,OriginalValue;'
    '6IFCINVENTORY:IFCGROUP:PredefinedType,Jurisdiction,ResponsiblePersons,LastUpdateDate,CurrentValue,OriginalValue;'
    '7IFCIRREGULARTIMESERIES:IFCTIMESERIES:Values;7IFCIRREGULARTIMESERIESVALUE::TimeStamp,ListValues;'
    '1IFCISHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:OverallWidth,OverallDepth,WebThickness,FlangeThickness,FilletRadius;'
    '6IFCISHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:OverallWidth,OverallDepth,WebThickness,FlangeThickness,FilletRadius,FlangeEdgeRadius,FlangeSlope;'
    '6IFCJUNCTIONBOX:IFCFLOWFITTING:PredefinedType;7IFCJUNCTIONBOXTYPE:IFCFLOWFITTINGTYPE:PredefinedType;'
    '4IFCKERB:IFCBUILTELEMENT:PredefinedType;4IFCKERBTYPE:IFCBUILTELEMENTTYPE:PredefinedType;'
    '6IFCLABORRESOURCE:IFCCONSTRUCTIONRESOURCE:PredefinedType;'
    '1IFCLABORRESOURCE:IFCCONSTRUCTIONRESOURCE:SkillSet;'
    '6IFCLABORRESOURCETYPE:IFCCONSTRUCTIONRESOURCETYPE:PredefinedType;'
    '6IFCLAGTIME:IFCSCHEDULINGTIME:LagValue,DurationType;6IFCLAMP:IFCFLOWTERMINAL:PredefinedType;'
    '7IFCLAMPTYPE:IFCFLOWTERMINALTYPE:PredefinedType;'
    '1IFCLIBRARYINFORMATION::Name,Version,Publisher,VersionDate,LibraryReference;'
    '6IFCLIBRARYINFORMATION:IFCEXTERNALINFORMATION:Name,Version,Publisher,VersionDate,Location,Description;'
    '1IFCLIBRARYREFERENCE:IFCEXTERNALREFERENCE:;'
    '6IFCLIBRARYREFERENCE:IFCEXTERNALREFERENCE:Description,Language,ReferencedLibrary;'
    '7IFCLIGHTDISTRIBUTIONDATA::MainPlaneAngle,SecondaryPlaneAngle,LuminousIntensity;'
    '6IFCLIGHTFIXTURE:IFCFLOWTERMINAL:PredefinedType;'
    '7IFCLIGHTFIXTURETYPE:IFCFLOWTERMINALTYPE:PredefinedType;'
    '7IFCLIGHTINTENSITYDISTRIBUTION::LightDistributionCurve,DistributionData;'
    '7IFCLIGHTSOURCE:IFCGEOMETRICREPRESENTATIONITEM:Name,LightColour,AmbientIntensity,Intensity;'
    '7IFCLIGHTSOURCEAMBIENT:IFCLIGHTSOURCE:;7IFCLIGHTSOURCEDIRECTIONAL:IFCLIGHTSOURCE:Orientation;'
    '7IFCLIGHTSOURCEGONIOMETRIC:IFCLIGHTSOURCE:Position,ColourAppearance,ColourTemperature,LuminousFlux,LightEmissionSource,LightDistributionDataSource;'
    '7IFCLIGHTSOURCEPOSITIONAL:IFCLIGHTSOURCE:Position,Radius,ConstantAttenuation,DistanceAttenuation,QuadricAttenuation;'
    '7IFCLIGHTSOURCESPOT:IFCLIGHTSOURCEPOSITIONAL:Orientation,ConcentrationExponent,SpreadAngle,BeamWidthAngle;'
    '7IFCLINE:IFCCURVE:Pnt,Dir;1IFCLINEARDIMENSION:IFCDIMENSIONCURVEDIRECTEDCALLOUT:;'
    '4IFCLINEARELEMENT:IFCPRODUCT:;'
    '4IFCLINEARPLACEMENT:IFCOBJECTPLACEMENT:RelativePlacement,CartesianPosition;'
    '4IFCLINEARPOSITIONINGELEMENT:IFCPOSITIONINGELEMENT:;'
    '4IFCLIQUIDTERMINAL:IFCFLOWTERMINAL:PredefinedType;'
    '4IFCLIQUIDTERMINALTYPE:IFCFLOWTERMINALTYPE:PredefinedType;'
    '3IFCLOCALPLACEMENT:IFCOBJECTPLACEMENT:PlacementRelTo,RelativePlacement;'
    '4IFCLOCALPLACEMENT:IFCOBJECTPLACEMENT:RelativePlacement;'
    '1IFCLOCALTIME::HourComponent,MinuteComponent,SecondComponent,Zone,DaylightSavingOffset;'
    '7IFCLOOP:IFCTOPOLOGICALREPRESENTATIONITEM:;'
    '6IFCLSHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:Depth,Width,Thickness,FilletRadius,EdgeRadius,LegSlope;'
    '1IFCLSHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:Depth,Width,Thickness,FilletRadius,EdgeRadius,LegSlope,CentreOfGravityInX,CentreOfGravityInY;'
    '7IFCMANIFOLDSOLIDBREP:IFCSOLIDMODEL:Outer;'
    '6IFCMAPCONVERSION:IFCCOORDINATEOPERATION:Eastings,Northings,OrthogonalHeight,XAxisAbscissa,XAxisOrdinate,Scale;'
    '4IFCMAPCONVERSIONSCALED:IFCMAPCONVERSION:FactorX,FactorY,FactorZ;'
    '7IFCMAPPEDITEM:IFCREPRESENTATIONITEM:MappingSource,MappingTarget;'
    '4IFCMARINEFACILITY:IFCFACILITY:PredefinedType;4IFCMARINEPART:IFCFACILITYPART:PredefinedType;'
    '1IFCMATERIAL::Name;6IFCMATERIAL:IFCMATERIALDEFINITION:Name,Description,Category;'
    '7IFCMATERIALCLASSIFICATIONRELATIONSHIP::MaterialClassifications,ClassifiedMaterial;'
    '6IFCMATERIALCONSTITUENT:IFCMATERIALDEFINITION:Name,Description,Material,Fraction,Category;'
    '6IFCMATERIALCONSTITUENTSET:IFCMATERIALDEFINITION:Name,Description,MaterialConstituents;'
    '6IFCMATERIALDEFINITION::;'
    '7IFCMATERIALDEFINITIONREPRESENTATION:IFCPRODUCTREPRESENTATION:RepresentedMaterial;'
    '1IFCMATERIALLAYER::Material,LayerThickness,IsVentilated;'
    '6IFCMATERIALLAYER:IFCMATERIALDEFINITION:Material,LayerThickness,IsVentilated,Name,Description,Category,Priority;'
    '1IFCMATERIALLAYERSET::MaterialLayers,LayerSetName;'
    '6IFCMATERIALLAYERSET:IFCMATERIALDEFINITION:MaterialLayers,LayerSetName,Description;'
    '1IFCMATERIALLAYERSETUSAGE::ForLayerSet,LayerSetDirection,DirectionSense,OffsetFromReferenceLine;'
    '6IFCMATERIALLAYERSETUSAGE:IFCMATERIALUSAGEDEFINITION:ForLayerSet,LayerSetDirection,DirectionSense,OffsetFromReferenceLine,ReferenceExtent;'
    '6IFCMATERIALLAYERWITHOFFSETS:IFCMATERIALLAYER:OffsetDirection,OffsetValues;'
    '7IFCMATERIALLIST::Materials;'
    '6IFCMATERIALPROFILE:IFCMATERIALDEFINITION:Name,Description,Material,Profile,Priority,Category;'
    '6IFCMATERIALPROFILESET:IFCMATERIALDEFINITION:Name,Description,MaterialProfiles,CompositeProfile;'
    '6IFCMATERIALPROFILESETUSAGE:IFCMATERIALUSAGEDEFINITION:ForProfileSet,CardinalPoint,ReferenceExtent;'
    '6IFCMATERIALPROFILESETUSAGETAPERING:IFCMATERIALPROFILESETUSAGE:ForProfileEndSet,CardinalEndPoint;'
    '6IFCMATERIALPROFILEWITHOFFSETS:IFCMATERIALPROFILE:OffsetValues;1IFCMATERIALPROPERTIES::Material;'
    '6IFCMATERIALPROPERTIES:IFCEXTENDEDPROPERTIES:Material;'
    '2IFCMATERIALRELATIONSHIP:IFCRESOURCELEVELRELATIONSHIP:RelatingMaterial,RelatedMaterials,Expression;'
    '4IFCMATERIALRELATIONSHIP:IFCRESOURCELEVELRELATIONSHIP:RelatingMaterial,RelatedMaterials,MaterialExpression;'
    '6IFCMATERIALUSAGEDEFINITION::;7IFCMEASUREWITHUNIT::ValueComponent,UnitComponent;'
    '1IFCMECHANICALCONCRETEMATERIALPROPERTIES:IFCMECHANICALMATERIALPROPERTIES:CompressiveStrength,MaxAggregateSize,AdmixturesDescription,Workability,ProtectivePoreRatio,WaterImpermeability;'
    '6IFCMECHANICALFASTENER:IFCELEMENTCOMPONENT:NominalDiameter,NominalLength,PredefinedType;'
    '1IFCMECHANICALFASTENER:IFCFASTENER:NominalDiameter,NominalLength;'
    '6IFCMECHANICALFASTENERTYPE:IFCELEMENTCOMPONENTTYPE:PredefinedType,NominalDiameter,NominalLength;'
    '1IFCMECHANICALFASTENERTYPE:IFCFASTENERTYPE:;'
    '1IFCMECHANICALMATERIALPROPERTIES:IFCMATERIALPROPERTIES:DynamicViscosity,YoungModulus,ShearModulus,PoissonRatio,ThermalExpansionCoefficient;'
    '1IFCMECHANICALSTEELMATERIALPROPERTIES:IFCMECHANICALMATERIALPROPERTIES:YieldStress,UltimateStress,UltimateStrain,HardeningModule,ProportionalStress,PlasticStrain,Relaxations;'
    '6IFCMEDICALDEVICE:IFCFLOWTERMINAL:PredefinedType;'
    '6IFCMEDICALDEVICETYPE:IFCFLOWTERMINALTYPE:PredefinedType;1IFCMEMBER:IFCBUILDINGELEMENT:;'
    '2IFCMEMBER:IFCBUILDINGELEMENT:PredefinedType;4IFCMEMBER:IFCBUILTELEMENT:PredefinedType;'
    '2IFCMEMBERSTANDARDCASE:IFCMEMBER:;3IFCMEMBERTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;'
    '4IFCMEMBERTYPE:IFCBUILTELEMENTTYPE:PredefinedType;'
    '1IFCMETRIC:IFCCONSTRAINT:Benchmark,ValueSource,DataValue;'
    '6IFCMETRIC:IFCCONSTRAINT:Benchmark,ValueSource,DataValue,ReferencePath;'
    '6IFCMIRROREDPROFILEDEF:IFCDERIVEDPROFILEDEF:;'
    '4IFCMOBILETELECOMMUNICATIONSAPPLIANCE:IFCFLOWTERMINAL:PredefinedType;'
    '4IFCMOBILETELECOMMUNICATIONSAPPLIANCETYPE:IFCFLOWTERMINALTYPE:PredefinedType;'
    '7IFCMONETARYUNIT::Currency;4IFCMOORINGDEVICE:IFCBUILTELEMENT:PredefinedType;'
    '4IFCMOORINGDEVICETYPE:IFCBUILTELEMENTTYPE:PredefinedType;'
    '6IFCMOTORCONNECTION:IFCENERGYCONVERSIONDEVICE:PredefinedType;'
    '7IFCMOTORCONNECTIONTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;'
    '1IFCMOVE:IFCTASK:MoveFrom,MoveTo,PunchList;7IFCNAMEDUNIT::Dimensions,UnitType;'
    '4IFCNAVIGATIONELEMENT:IFCBUILTELEMENT:PredefinedType;'
    '4IFCNAVIGATIONELEMENTTYPE:IFCBUILTELEMENTTYPE:PredefinedType;'
    '7IFCOBJECT:IFCOBJECTDEFINITION:ObjectType;7IFCOBJECTDEFINITION:IFCROOT:;'
    '6IFCOBJECTIVE:IFCCONSTRAINT:BenchmarkValues,LogicalAggregator,ObjectiveQualifier,UserDefinedQualifier;'
    '1IFCOBJECTIVE:IFCCONSTRAINT:BenchmarkValues,ResultValues,ObjectiveQualifier,UserDefinedQualifier;'
    '3IFCOBJECTPLACEMENT::;4IFCOBJECTPLACEMENT::PlacementRelTo;7IFCOCCUPANT:IFCACTOR:PredefinedType;'
    '3IFCOFFSETCURVE2D:IFCCURVE:BasisCurve,Distance,SelfIntersect;'
    '4IFCOFFSETCURVE2D:IFCOFFSETCURVE:Distance,SelfIntersect;'
    '3IFCOFFSETCURVE3D:IFCCURVE:BasisCurve,Distance,SelfIntersect,RefDirection;'
    '4IFCOFFSETCURVE3D:IFCOFFSETCURVE:Distance,SelfIntersect,RefDirection;'
    '4IFCOFFSETCURVE:IFCCURVE:BasisCurve;4IFCOFFSETCURVEBYDISTANCES:IFCOFFSETCURVE:OffsetValues,Tag;'
    '1IFCONEDIRECTIONREPEATFACTOR:IFCGEOMETRICREPRESENTATIONITEM:RepeatFactor;'
    '4IFCOPENCROSSPROFILEDEF:IFCPROFILEDEF:HorizontalWidths,Widths,Slopes,Tags,OffsetPoint;'
    '1IFCOPENINGELEMENT:IFCFEATUREELEMENTSUBTRACTION:;'
    '6IFCOPENINGELEMENT:IFCFEATUREELEMENTSUBTRACTION:PredefinedType;'
    '2IFCOPENINGSTANDARDCASE:IFCOPENINGELEMENT:;7IFCOPENSHELL:IFCCONNECTEDFACESET:;'
    '1IFCOPTICALMATERIALPROPERTIES:IFCMATERIALPROPERTIES:VisibleTransmittance,SolarTransmittance,ThermalIrTransmittance,ThermalIrEmissivityBack,ThermalIrEmissivityFront,VisibleReflectanceBack,VisibleReflectanceFront,SolarReflectanceFront,SolarReflectanceBack;'
    '1IFCORDERACTION:IFCTASK:ActionID;1IFCORGANIZATION::Id,Name,Description,Roles,Addresses;'
    '6IFCORGANIZATION::Identification,Name,Description,Roles,Addresses;'
    '1IFCORGANIZATIONRELATIONSHIP::Name,Description,RelatingOrganization,RelatedOrganizations;'
    '6IFCORGANIZATIONRELATIONSHIP:IFCRESOURCELEVELRELATIONSHIP:RelatingOrganization,RelatedOrganizations;'
    '7IFCORIENTEDEDGE:IFCEDGE:EdgeElement,Orientation;6IFCOUTERBOUNDARYCURVE:IFCBOUNDARYCURVE:;'
    '6IFCOUTLET:IFCFLOWTERMINAL:PredefinedType;7IFCOUTLETTYPE:IFCFLOWTERMINALTYPE:PredefinedType;'
    '7IFCOWNERHISTORY::OwningUser,OwningApplication,State,ChangeAction,LastModifiedDate,LastModifyingUser,LastModifyingApplication,CreationDate;'
    '7IFCPARAMETERIZEDPROFILEDEF:IFCPROFILEDEF:Position;'
    '7IFCPATH:IFCTOPOLOGICALREPRESENTATIONITEM:EdgeList;4IFCPAVEMENT:IFCBUILTELEMENT:PredefinedType;'
    '4IFCPAVEMENTTYPE:IFCBUILTELEMENTTYPE:PredefinedType;6IFCPCURVE:IFCCURVE:BasisSurface,ReferenceCurve;'
    '1IFCPERFORMANCEHISTORY:IFCCONTROL:LifeCyclePhase;'
    '6IFCPERFORMANCEHISTORY:IFCCONTROL:LifeCyclePhase,PredefinedType;'
    '6IFCPERMEABLECOVERINGPROPERTIES:IFCPREDEFINEDPROPERTYSET:OperationType,PanelPosition,FrameDepth,FrameThickness,ShapeAspectStyle;'
    '1IFCPERMEABLECOVERINGPROPERTIES:IFCPROPERTYSETDEFINITION:OperationType,PanelPosition,FrameDepth,FrameThickness,ShapeAspectStyle;'
    '1IFCPERMIT:IFCCONTROL:PermitID;6IFCPERMIT:IFCCONTROL:PredefinedType,Status,LongDescription;'
    '1IFCPERSON::Id,FamilyName,GivenName,MiddleNames,PrefixTitles,SuffixTitles,Roles,Addresses;'
    '6IFCPERSON::Identification,FamilyName,GivenName,MiddleNames,PrefixTitles,SuffixTitles,Roles,Addresses;'
    '7IFCPERSONANDORGANIZATION::ThePerson,TheOrganization,Roles;'
    '7IFCPHYSICALCOMPLEXQUANTITY:IFCPHYSICALQUANTITY:HasQuantities,Discrimination,Quality,Usage;'
    '7IFCPHYSICALQUANTITY::Name,Description;7IFCPHYSICALSIMPLEQUANTITY:IFCPHYSICALQUANTITY:Unit;'
    '3IFCPILE:IFCBUILDINGELEMENT:PredefinedType,ConstructionType;'
    '4IFCPILE:IFCDEEPFOUNDATION:PredefinedType,ConstructionType;'
    '2IFCPILETYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;'
    '4IFCPILETYPE:IFCDEEPFOUNDATIONTYPE:PredefinedType;6IFCPIPEFITTING:IFCFLOWFITTING:PredefinedType;'
    '7IFCPIPEFITTINGTYPE:IFCFLOWFITTINGTYPE:PredefinedType;6IFCPIPESEGMENT:IFCFLOWSEGMENT:PredefinedType;'
    '7IFCPIPESEGMENTTYPE:IFCFLOWSEGMENTTYPE:PredefinedType;'
    '7IFCPIXELTEXTURE:IFCSURFACETEXTURE:Width,Height,ColourComponents,Pixel;'
    '7IFCPLACEMENT:IFCGEOMETRICREPRESENTATIONITEM:Location;7IFCPLANARBOX:IFCPLANAREXTENT:Placement;'
    '7IFCPLANAREXTENT:IFCGEOMETRICREPRESENTATIONITEM:SizeInX,SizeInY;7IFCPLANE:IFCELEMENTARYSURFACE:;'
    '1IFCPLATE:IFCBUILDINGELEMENT:;2IFCPLATE:IFCBUILDINGELEMENT:PredefinedType;'
    '4IFCPLATE:IFCBUILTELEMENT:PredefinedType;2IFCPLATESTANDARDCASE:IFCPLATE:;'
    '3IFCPLATETYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;'
    '4IFCPLATETYPE:IFCBUILTELEMENTTYPE:PredefinedType;7IFCPOINT:IFCGEOMETRICREPRESENTATIONITEM:;'
    '4IFCPOINTBYDISTANCEEXPRESSION:IFCPOINT:DistanceAlong,OffsetLateral,OffsetVertical,OffsetLongitudinal,BasisCurve;'
    '7IFCPOINTONCURVE:IFCPOINT:BasisCurve,PointParameter;'
    '7IFCPOINTONSURFACE:IFCPOINT:BasisSurface,PointParameterU,PointParameterV;'
    '7IFCPOLYGONALBOUNDEDHALFSPACE:IFCHALFSPACESOLID:Position,PolygonalBoundary;'
    '6IFCPOLYGONALFACESET:IFCTESSELLATEDFACESET:Closed,Faces,PnIndex;7IFCPOLYLINE:IFCBOUNDEDCURVE:Points;'
    '7IFCPOLYLOOP:IFCLOOP:Polygon;'
    '4IFCPOLYNOMIALCURVE:IFCCURVE:Position,CoefficientsX,CoefficientsY,CoefficientsZ;'
    '7IFCPORT:IFCPRODUCT:;4IFCPOSITIONINGELEMENT:IFCPRODUCT:;'
    '7IFCPOSTALADDRESS:IFCADDRESS:InternalLocation,AddressLines,PostalBox,Town,Region,PostalCode,Country;'
    '7IFCPREDEFINEDCOLOUR:IFCPREDEFINEDITEM:;7IFCPREDEFINEDCURVEFONT:IFCPREDEFINEDITEM:;'
    '1IFCPREDEFINEDDIMENSIONSYMBOL:IFCPREDEFINEDSYMBOL:;1IFCPREDEFINEDITEM::Name;'
    '6IFCPREDEFINEDITEM:IFCPRESENTATIONITEM:Name;1IFCPREDEFINEDPOINTMARKERSYMBOL:IFCPREDEFINEDSYMBOL:;'
    '6IFCPREDEFINEDPROPERTIES:IFCPROPERTYABSTRACTION:;'
    '6IFCPREDEFINEDPROPERTYSET:IFCPROPERTYSETDEFINITION:;1IFCPREDEFINEDSYMBOL:IFCPREDEFINEDITEM:;'
    '1IFCPREDEFINEDTERMINATORSYMBOL:IFCPREDEFINEDSYMBOL:;7IFCPREDEFINEDTEXTFONT:IFCPREDEFINEDITEM:;'
    '6IFCPRESENTATIONITEM::;7IFCPRESENTATIONLAYERASSIGNMENT::Name,Description,AssignedItems,Identifier;'
    '7IFCPRESENTATIONLAYERWITHSTYLE:IFCPRESENTATIONLAYERASSIGNMENT:LayerOn,LayerFrozen,LayerBlocked,LayerStyles;'
    '7IFCPRESENTATIONSTYLE::Name;3IFCPRESENTATIONSTYLEASSIGNMENT::Styles;'
    '6IFCPROCEDURE:IFCPROCESS:PredefinedType;'
    '1IFCPROCEDURE:IFCPROCESS:ProcedureID,ProcedureType,UserDefinedProcedureType;'
    '6IFCPROCEDURETYPE:IFCTYPEPROCESS:PredefinedType;1IFCPROCESS:IFCOBJECT:;'
    '6IFCPROCESS:IFCOBJECT:Identification,LongDescription;'
    '7IFCPRODUCT:IFCOBJECT:ObjectPlacement,Representation;'
    '7IFCPRODUCTDEFINITIONSHAPE:IFCPRODUCTREPRESENTATION:;'
    '7IFCPRODUCTREPRESENTATION::Name,Description,Representations;'
    '1IFCPRODUCTSOFCOMBUSTIONPROPERTIES:IFCMATERIALPROPERTIES:SpecificHeatCapacity,N20Content,COContent,CO2Content;'
    '7IFCPROFILEDEF::ProfileType,ProfileName;1IFCPROFILEPROPERTIES::ProfileName,ProfileDefinition;'
    '6IFCPROFILEPROPERTIES:IFCEXTENDEDPROPERTIES:ProfileDefinition;6IFCPROJECT:IFCCONTEXT:;'
    '1IFCPROJECT:IFCOBJECT:LongName,Phase,RepresentationContexts,UnitsInContext;'
    '2IFCPROJECTEDCRS:IFCCOORDINATEREFERENCESYSTEM:MapProjection,MapZone,MapUnit;'
    '4IFCPROJECTEDCRS:IFCCOORDINATEREFERENCESYSTEM:VerticalDatum,MapProjection,MapZone,MapUnit;'
    '1IFCPROJECTIONCURVE:IFCANNOTATIONCURVEOCCURRENCE:;1IFCPROJECTIONELEMENT:IFCFEATUREELEMENTADDITION:;'
    '6IFCPROJECTIONELEMENT:IFCFEATUREELEMENTADDITION:PredefinedType;6IFCPROJECTLIBRARY:IFCCONTEXT:;'
    '1IFCPROJECTORDER:IFCCONTROL:ID,PredefinedType,Status;'
    '6IFCPROJECTORDER:IFCCONTROL:PredefinedType,Status,LongDescription;'
    '1IFCPROJECTORDERRECORD:IFCCONTROL:Records,PredefinedType;1IFCPROPERTY::Name,Description;'
    '2IFCPROPERTY:IFCPROPERTYABSTRACTION:Name,Description;'
    '4IFCPROPERTY:IFCPROPERTYABSTRACTION:Name,Specification;6IFCPROPERTYABSTRACTION::;'
    '1IFCPROPERTYBOUNDEDVALUE:IFCSIMPLEPROPERTY:UpperBoundValue,LowerBoundValue,Unit;'
    '6IFCPROPERTYBOUNDEDVALUE:IFCSIMPLEPROPERTY:UpperBoundValue,LowerBoundValue,Unit,SetPointValue;'
    '1IFCPROPERTYCONSTRAINTRELATIONSHIP::RelatingConstraint,RelatedProperties,Name,Description;'
    '7IFCPROPERTYDEFINITION:IFCROOT:;'
    '1IFCPROPERTYDEPENDENCYRELATIONSHIP::DependingProperty,DependantProperty,Name,Description,Expression;'
    '6IFCPROPERTYDEPENDENCYRELATIONSHIP:IFCRESOURCELEVELRELATIONSHIP:DependingProperty,DependantProperty,Expression;'
    '7IFCPROPERTYENUMERATEDVALUE:IFCSIMPLEPROPERTY:EnumerationValues,EnumerationReference;'
    '1IFCPROPERTYENUMERATION::Name,EnumerationValues,Unit;'
    '6IFCPROPERTYENUMERATION:IFCPROPERTYABSTRACTION:Name,EnumerationValues,Unit;'
    '7IFCPROPERTYLISTVALUE:IFCSIMPLEPROPERTY:ListValues,Unit;'
    '7IFCPROPERTYREFERENCEVALUE:IFCSIMPLEPROPERTY:UsageName,PropertyReference;'
    '7IFCPROPERTYSET:IFCPROPERTYSETDEFINITION:HasProperties;'
    '7IFCPROPERTYSETDEFINITION:IFCPROPERTYDEFINITION:;'
    '6IFCPROPERTYSETTEMPLATE:IFCPROPERTYTEMPLATEDEFINITION:TemplateType,ApplicableEntity,HasPropertyTemplates;'
    '7IFCPROPERTYSINGLEVALUE:IFCSIMPLEPROPERTY:NominalValue,Unit;'
    '1IFCPROPERTYTABLEVALUE:IFCSIMPLEPROPERTY:DefiningValues,DefinedValues,Expression,DefiningUnit,DefinedUnit;'
    '6IFCPROPERTYTABLEVALUE:IFCSIMPLEPROPERTY:DefiningValues,DefinedValues,Expression,DefiningUnit,DefinedUnit,CurveInterpolation;'
    '6IFCPROPERTYTEMPLATE:IFCPROPERTYTEMPLATEDEFINITION:;'
    '6IFCPROPERTYTEMPLATEDEFINITION:IFCPROPERTYDEFINITION:;'
    '6IFCPROTECTIVEDEVICE:IFCFLOWCONTROLLER:PredefinedType;'
    '6IFCPROTECTIVEDEVICETRIPPINGUNIT:IFCDISTRIBUTIONCONTROLELEMENT:PredefinedType;'
    '6IFCPROTECTIVEDEVICETRIPPINGUNITTYPE:IFCDISTRIBUTIONCONTROLELEMENTTYPE:PredefinedType;'
    '7IFCPROTECTIVEDEVICETYPE:IFCFLOWCONTROLLERTYPE:PredefinedType;3IFCPROXY:IFCPRODUCT:ProxyType,Tag;'
    '6IFCPUMP:IFCFLOWMOVINGDEVICE:PredefinedType;7IFCPUMPTYPE:IFCFLOWMOVINGDEVICETYPE:PredefinedType;'
    '1IFCQUANTITYAREA:IFCPHYSICALSIMPLEQUANTITY:AreaValue;'
    '6IFCQUANTITYAREA:IFCPHYSICALSIMPLEQUANTITY:AreaValue,Formula;'
    '1IFCQUANTITYCOUNT:IFCPHYSICALSIMPLEQUANTITY:CountValue;'
    '6IFCQUANTITYCOUNT:IFCPHYSICALSIMPLEQUANTITY:CountValue,Formula;'
    '1IFCQUANTITYLENGTH:IFCPHYSICALSIMPLEQUANTITY:LengthValue;'
    '6IFCQUANTITYLENGTH:IFCPHYSICALSIMPLEQUANTITY:LengthValue,Formula;'
    '4IFCQUANTITYNUMBER:IFCPHYSICALSIMPLEQUANTITY:NumberValue,Formula;'
    '6IFCQUANTITYSET:IFCPROPERTYSETDEFINITION:;1IFCQUANTITYTIME:IFCPHYSICALSIMPLEQUANTITY:TimeValue;'
    '6IFCQUANTITYTIME:IFCPHYSICALSIMPLEQUANTITY:TimeValue,Formula;'
    '1IFCQUANTITYVOLUME:IFCPHYSICALSIMPLEQUANTITY:VolumeValue;'
    '6IFCQUANTITYVOLUME:IFCPHYSICALSIMPLEQUANTITY:VolumeValue,Formula;'
    '1IFCQUANTITYWEIGHT:IFCPHYSICALSIMPLEQUANTITY:WeightValue;'
    '6IFCQUANTITYWEIGHT:IFCPHYSICALSIMPLEQUANTITY:WeightValue,Formula;'
    '1IFCRADIUSDIMENSION:IFCDIMENSIONCURVEDIRECTEDCALLOUT:;4IFCRAIL:IFCBUILTELEMENT:PredefinedType;'
    '3IFCRAILING:IFCBUILDINGELEMENT:PredefinedType;4IFCRAILING:IFCBUILTELEMENT:PredefinedType;'
    '3IFCRAILINGTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;'
    '4IFCRAILINGTYPE:IFCBUILTELEMENTTYPE:PredefinedType;4IFCRAILTYPE:IFCBUILTELEMENTTYPE:PredefinedType;'
    '4IFCRAILWAY:IFCFACILITY:PredefinedType;4IFCRAILWAYPART:IFCFACILITYPART:PredefinedType;'
    '2IFCRAMP:IFCBUILDINGELEMENT:PredefinedType;1IFCRAMP:IFCBUILDINGELEMENT:ShapeType;'
    '4IFCRAMP:IFCBUILTELEMENT:PredefinedType;1IFCRAMPFLIGHT:IFCBUILDINGELEMENT:;'
    '2IFCRAMPFLIGHT:IFCBUILDINGELEMENT:PredefinedType;4IFCRAMPFLIGHT:IFCBUILTELEMENT:PredefinedType;'
    '3IFCRAMPFLIGHTTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;'
    '4IFCRAMPFLIGHTTYPE:IFCBUILTELEMENTTYPE:PredefinedType;'
    '2IFCRAMPTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;4IFCRAMPTYPE:IFCBUILTELEMENTTYPE:PredefinedType;'
    '1IFCRATIONALBEZIERCURVE:IFCBEZIERCURVE:WeightsData;'
    '6IFCRATIONALBSPLINECURVEWITHKNOTS:IFCBSPLINECURVEWITHKNOTS:WeightsData;'
    '6IFCRATIONALBSPLINESURFACEWITHKNOTS:IFCBSPLINESURFACEWITHKNOTS:WeightsData;'
    '7IFCRECTANGLEHOLLOWPROFILEDEF:IFCRECTANGLEPROFILEDEF:WallThickness,InnerFilletRadius,OuterFilletRadius;'
    '7IFCRECTANGLEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:XDim,YDim;'
    '7IFCRECTANGULARPYRAMID:IFCCSGPRIMITIVE3D:XLength,YLength,Height;'
    '7IFCRECTANGULARTRIMMEDSURFACE:IFCBOUNDEDSURFACE:BasisSurface,U1,V1,U2,V2,Usense,Vsense;'
    '6IFCRECURRENCEPATTERN::RecurrenceType,DayComponent,WeekdayComponent,MonthComponent,Position,Interval,Occurrences,TimePeriods;'
    '6IFCREFERENCE::TypeIdentifier,AttributeIdentifier,InstanceName,ListPositions,InnerReference;'
    '1IFCREFERENCESVALUEDOCUMENT::ReferencedDocument,ReferencingValues,Name,Description;'
    '4IFCREFERENT:IFCPOSITIONINGELEMENT:PredefinedType;'
    '7IFCREGULARTIMESERIES:IFCTIMESERIES:TimeStep,Values;'
    '4IFCREINFORCEDSOIL:IFCEARTHWORKSELEMENT:PredefinedType;'
    '1IFCREINFORCEMENTBARPROPERTIES::TotalCrossSectionArea,SteelGrade,BarSurface,EffectiveDepth,NominalBarDiameter,BarCount;'
    '6IFCREINFORCEMENTBARPROPERTIES:IFCPREDEFINEDPROPERTIES:TotalCrossSectionArea,SteelGrade,BarSurface,EffectiveDepth,NominalBarDiameter,BarCount;'
    '6IFCREINFORCEMENTDEFINITIONPROPERTIES:IFCPREDEFINEDPROPERTYSET:DefinitionType,ReinforcementSectionDefinitions;'
    '1IFCREINFORCEMENTDEFINITIONPROPERTIES:IFCPROPERTYSETDEFINITION:DefinitionType,ReinforcementSectionDefinitions;'
    '1IFCREINFORCINGBAR:IFCREINFORCINGELEMENT:NominalDiameter,CrossSectionArea,BarLength,BarRole,BarSurface;'
    '6IFCREINFORCINGBAR:IFCREINFORCINGELEMENT:NominalDiameter,CrossSectionArea,BarLength,PredefinedType,BarSurface;'
    '6IFCREINFORCINGBARTYPE:IFCREINFORCINGELEMENTTYPE:PredefinedType,NominalDiameter,CrossSectionArea,BarLength,BarSurface,BendingShapeCode,BendingParameters;'
    '1IFCREINFORCINGELEMENT:IFCBUILDINGELEMENTCOMPONENT:SteelGrade;'
    '6IFCREINFORCINGELEMENT:IFCELEMENTCOMPONENT:SteelGrade;'
    '6IFCREINFORCINGELEMENTTYPE:IFCELEMENTCOMPONENTTYPE:;'
    '1IFCREINFORCINGMESH:IFCREINFORCINGELEMENT:MeshLength,MeshWidth,LongitudinalBarNominalDiameter,TransverseBarNominalDiameter,LongitudinalBarCrossSectionArea,TransverseBarCrossSectionArea,LongitudinalBarSpacing,TransverseBarSpacing;'
    '6IFCREINFORCINGMESH:IFCREINFORCINGELEMENT:MeshLength,MeshWidth,LongitudinalBarNominalDiameter,TransverseBarNominalDiameter,LongitudinalBarCrossSectionArea,TransverseBarCrossSectionArea,LongitudinalBarSpacing,TransverseBarSpacing,PredefinedType;'
    '6IFCREINFORCINGMESHTYPE:IFCREINFORCINGELEMENTTYPE:PredefinedType,MeshLength,MeshWidth,LongitudinalBarNominalDiameter,TransverseBarNominalDiameter,LongitudinalBarCrossSectionArea,TransverseBarCrossSectionArea,LongitudinalBarSpacing,TransverseBarSpacing,BendingShapeCode,BendingParameters;'
    '4IFCRELADHERESTOELEMENT:IFCRELDECOMPOSES:RelatingElement,RelatedSurfaceFeatures;'
    '1IFCRELAGGREGATES:IFCRELDECOMPOSES:;'
    '6IFCRELAGGREGATES:IFCRELDECOMPOSES:RelatingObject,RelatedObjects;'
    '7IFCRELASSIGNS:IFCRELATIONSHIP:RelatedObjects,RelatedObjectsType;'
    '1IFCRELASSIGNSTASKS:IFCRELASSIGNSTOCONTROL:TimeForTask;'
    '7IFCRELASSIGNSTOACTOR:IFCRELASSIGNS:RelatingActor,ActingRole;'
    '7IFCRELASSIGNSTOCONTROL:IFCRELASSIGNS:RelatingControl;'
    '7IFCRELASSIGNSTOGROUP:IFCRELASSIGNS:RelatingGroup;'
    '6IFCRELASSIGNSTOGROUPBYFACTOR:IFCRELASSIGNSTOGROUP:Factor;'
    '7IFCRELASSIGNSTOPROCESS:IFCRELASSIGNS:RelatingProcess,QuantityInProcess;'
    '7IFCRELASSIGNSTOPRODUCT:IFCRELASSIGNS:RelatingProduct;'
    '1IFCRELASSIGNSTOPROJECTORDER:IFCRELASSIGNSTOCONTROL:;'
    '7IFCRELASSIGNSTORESOURCE:IFCRELASSIGNS:RelatingResource;'
    '7IFCRELASSOCIATES:IFCRELATIONSHIP:RelatedObjects;'
    '1IFCRELASSOCIATESAPPLIEDVALUE:IFCRELASSOCIATES:RelatingAppliedValue;'
    '7IFCRELASSOCIATESAPPROVAL:IFCRELASSOCIATES:RelatingApproval;'
    '7IFCRELASSOCIATESCLASSIFICATION:IFCRELASSOCIATES:RelatingClassification;'
    '7IFCRELASSOCIATESCONSTRAINT:IFCRELASSOCIATES:Intent,RelatingConstraint;'
    '7IFCRELASSOCIATESDOCUMENT:IFCRELASSOCIATES:RelatingDocument;'
    '7IFCRELASSOCIATESLIBRARY:IFCRELASSOCIATES:RelatingLibrary;'
    '7IFCRELASSOCIATESMATERIAL:IFCRELASSOCIATES:RelatingMaterial;'
    '4IFCRELASSOCIATESPROFILEDEF:IFCRELASSOCIATES:RelatingProfileDef;'
    '1IFCRELASSOCIATESPROFILEPROPERTIES:IFCRELASSOCIATES:RelatingProfileProperties,ProfileSectionLocation,ProfileOrientation;'
    '7IFCRELATIONSHIP:IFCROOT:;1IFCRELAXATION::RelaxationValue,InitialStress;'
    '7IFCRELCONNECTS:IFCRELATIONSHIP:;'
    '7IFCRELCONNECTSELEMENTS:IFCRELCONNECTS:ConnectionGeometry,RelatingElement,RelatedElement;'
    '7IFCRELCONNECTSPATHELEMENTS:IFCRELCONNECTSELEMENTS:RelatingPriorities,RelatedPriorities,RelatedConnectionType,RelatingConnectionType;'
    '7IFCRELCONNECTSPORTS:IFCRELCONNECTS:RelatingPort,RelatedPort,RealizingElement;'
    '7IFCRELCONNECTSPORTTOELEMENT:IFCRELCONNECTS:RelatingPort,RelatedElement;'
    '7IFCRELCONNECTSSTRUCTURALACTIVITY:IFCRELCONNECTS:RelatingElement,RelatedStructuralActivity;'
    '1IFCRELCONNECTSSTRUCTURALELEMENT:IFCRELCONNECTS:RelatingElement,RelatedStructuralMember;'
    '7IFCRELCONNECTSSTRUCTURALMEMBER:IFCRELCONNECTS:RelatingStructuralMember,RelatedStructuralConnection,AppliedCondition,AdditionalConditions,SupportedLength,ConditionCoordinateSystem;'
    '7IFCRELCONNECTSWITHECCENTRICITY:IFCRELCONNECTSSTRUCTURALMEMBER:ConnectionConstraint;'
    '7IFCRELCONNECTSWITHREALIZINGELEMENTS:IFCRELCONNECTSELEMENTS:RealizingElements,ConnectionType;'
    '7IFCRELCONTAINEDINSPATIALSTRUCTURE:IFCRELCONNECTS:RelatedElements,RelatingStructure;'
    '7IFCRELCOVERSBLDGELEMENTS:IFCRELCONNECTS:RelatingBuildingElement,RelatedCoverings;'
    '1IFCRELCOVERSSPACES:IFCRELCONNECTS:RelatedSpace,RelatedCoverings;'
    '6IFCRELCOVERSSPACES:IFCRELCONNECTS:RelatingSpace,RelatedCoverings;'
    '6IFCRELDECLARES:IFCRELATIONSHIP:RelatingContext,RelatedDefinitions;'
    '6IFCRELDECOMPOSES:IFCRELATIONSHIP:;1IFCRELDECOMPOSES:IFCRELATIONSHIP:RelatingObject,RelatedObjects;'
    '6IFCRELDEFINES:IFCRELATIONSHIP:;1IFCRELDEFINES:IFCRELATIONSHIP:RelatedObjects;'
    '6IFCRELDEFINESBYOBJECT:IFCRELDEFINES:RelatedObjects,RelatingObject;'
    '6IFCRELDEFINESBYPROPERTIES:IFCRELDEFINES:RelatedObjects,RelatingPropertyDefinition;'
    '1IFCRELDEFINESBYPROPERTIES:IFCRELDEFINES:RelatingPropertyDefinition;'
    '6IFCRELDEFINESBYTEMPLATE:IFCRELDEFINES:RelatedPropertySets,RelatingTemplate;'
    '6IFCRELDEFINESBYTYPE:IFCRELDEFINES:RelatedObjects,RelatingType;'
    '1IFCRELDEFINESBYTYPE:IFCRELDEFINES:RelatingType;'
    '7IFCRELFILLSELEMENT:IFCRELCONNECTS:RelatingOpeningElement,RelatedBuildingElement;'
    '7IFCRELFLOWCONTROLELEMENTS:IFCRELCONNECTS:RelatedControlElements,RelatingFlowElement;'
    '1IFCRELINTERACTIONREQUIREMENTS:IFCRELCONNECTS:DailyInteraction,ImportanceRating,LocationOfInteraction,RelatedSpaceProgram,RelatingSpaceProgram;'
    '2IFCRELINTERFERESELEMENTS:IFCRELCONNECTS:RelatingElement,RelatedElement,InterferenceGeometry,InterferenceType,ImpliedOrder;'
    '4IFCRELINTERFERESELEMENTS:IFCRELCONNECTS:RelatingElement,RelatedElement,InterferenceGeometry,InterferenceType,ImpliedOrder,InterferenceSpace;'
    '1IFCRELNESTS:IFCRELDECOMPOSES:;6IFCRELNESTS:IFCRELDECOMPOSES:RelatingObject,RelatedObjects;'
    '1IFCRELOCCUPIESSPACES:IFCRELASSIGNSTOACTOR:;'
    '1IFCRELOVERRIDESPROPERTIES:IFCRELDEFINESBYPROPERTIES:OverridingProperties;'
    '4IFCRELPOSITIONS:IFCRELCONNECTS:RelatingPositioningElement,RelatedProducts;'
    '1IFCRELPROJECTSELEMENT:IFCRELCONNECTS:RelatingElement,RelatedFeatureElement;'
    '6IFCRELPROJECTSELEMENT:IFCRELDECOMPOSES:RelatingElement,RelatedFeatureElement;'
    '7IFCRELREFERENCEDINSPATIALSTRUCTURE:IFCRELCONNECTS:RelatedElements,RelatingStructure;'
    '1IFCRELSCHEDULESCOSTITEMS:IFCRELASSIGNSTOCONTROL:;'
    '1IFCRELSEQUENCE:IFCRELCONNECTS:RelatingProcess,RelatedProcess,TimeLag,SequenceType;'
    '6IFCRELSEQUENCE:IFCRELCONNECTS:RelatingProcess,RelatedProcess,TimeLag,SequenceType,UserDefinedSequenceType;'
    '7IFCRELSERVICESBUILDINGS:IFCRELCONNECTS:RelatingSystem,RelatedBuildings;'
    '6IFCRELSPACEBOUNDARY1STLEVEL:IFCRELSPACEBOUNDARY:ParentBoundary;'
    '6IFCRELSPACEBOUNDARY2NDLEVEL:IFCRELSPACEBOUNDARY1STLEVEL:CorrespondingBoundary;'
    '7IFCRELSPACEBOUNDARY:IFCRELCONNECTS:RelatingSpace,RelatedBuildingElement,ConnectionGeometry,PhysicalOrVirtualBoundary,InternalOrExternalBoundary;'
    '1IFCRELVOIDSELEMENT:IFCRELCONNECTS:RelatingBuildingElement,RelatedOpeningElement;'
    '6IFCRELVOIDSELEMENT:IFCRELDECOMPOSES:RelatingBuildingElement,RelatedOpeningElement;'
    '6IFCREPARAMETRISEDCOMPOSITECURVESEGMENT:IFCCOMPOSITECURVESEGMENT:ParamLength;'
    '7IFCREPRESENTATION::ContextOfItems,RepresentationIdentifier,RepresentationType,Items;'
    '7IFCREPRESENTATIONCONTEXT::ContextIdentifier,ContextType;7IFCREPRESENTATIONITEM::;'
    '7IFCREPRESENTATIONMAP::MappingOrigin,MappedRepresentation;1IFCRESOURCE:IFCOBJECT:;'
    '6IFCRESOURCE:IFCOBJECT:Identification,LongDescription;'
    '6IFCRESOURCEAPPROVALRELATIONSHIP:IFCRESOURCELEVELRELATIONSHIP:RelatedResourceObjects,RelatingApproval;'
    '6IFCRESOURCECONSTRAINTRELATIONSHIP:IFCRESOURCELEVELRELATIONSHIP:RelatingConstraint,RelatedResourceObjects;'
    '6IFCRESOURCELEVELRELATIONSHIP::Name,Description;'
    '6IFCRESOURCETIME:IFCSCHEDULINGTIME:ScheduleWork,ScheduleUsage,ScheduleStart,ScheduleFinish,ScheduleContour,LevelingDelay,IsOverAllocated,StatusTime,ActualWork,ActualUsage,ActualStart,ActualFinish,RemainingWork,RemainingUsage,Completion;'
    '7IFCREVOLVEDAREASOLID:IFCSWEPTAREASOLID:Axis,Angle;'
    '6IFCREVOLVEDAREASOLIDTAPERED:IFCREVOLVEDAREASOLID:EndSweptArea;'
    '1IFCRIBPLATEPROFILEPROPERTIES:IFCPROFILEPROPERTIES:Thickness,RibHeight,RibWidth,RibSpacing,Direction;'
    '7IFCRIGHTCIRCULARCONE:IFCCSGPRIMITIVE3D:Height,BottomRadius;'
    '7IFCRIGHTCIRCULARCYLINDER:IFCCSGPRIMITIVE3D:Height,Radius;'
    '4IFCRIGIDOPERATION:IFCCOORDINATEOPERATION:FirstCoordinate,SecondCoordinate,Height;'
    '4IFCROAD:IFCFACILITY:PredefinedType;4IFCROADPART:IFCFACILITYPART:PredefinedType;'
    '2IFCROOF:IFCBUILDINGELEMENT:PredefinedType;1IFCROOF:IFCBUILDINGELEMENT:ShapeType;'
    '4IFCROOF:IFCBUILTELEMENT:PredefinedType;2IFCROOFTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;'
    '4IFCROOFTYPE:IFCBUILTELEMENTTYPE:PredefinedType;7IFCROOT::GlobalId,OwnerHistory,Name,Description;'
    '1IFCROUNDEDEDGEFEATURE:IFCEDGEFEATURE:Radius;'
    '7IFCROUNDEDRECTANGLEPROFILEDEF:IFCRECTANGLEPROFILEDEF:RoundingRadius;'
    '6IFCSANITARYTERMINAL:IFCFLOWTERMINAL:PredefinedType;'
    '7IFCSANITARYTERMINALTYPE:IFCFLOWTERMINALTYPE:PredefinedType;'
    '1IFCSCHEDULETIMECONTROL:IFCCONTROL:ActualStart,EarlyStart,LateStart,ScheduleStart,ActualFinish,EarlyFinish,LateFinish,ScheduleFinish,ScheduleDuration,ActualDuration,RemainingTime,FreeFloat,TotalFloat,IsCritical,StatusTime,StartFloat,FinishFloat,Completion;'
    '6IFCSCHEDULINGTIME::Name,DataOrigin,UserDefinedDataOrigin;6IFCSEAMCURVE:IFCSURFACECURVE:;'
    '4IFCSECONDORDERPOLYNOMIALSPIRAL:IFCSPIRAL:QuadraticTerm,LinearTerm,ConstantTerm;'
    '4IFCSECTIONEDSOLID:IFCSOLIDMODEL:Directrix,CrossSections;'
    '4IFCSECTIONEDSOLIDHORIZONTAL:IFCSECTIONEDSOLID:CrossSectionPositions;'
    '7IFCSECTIONEDSPINE:IFCGEOMETRICREPRESENTATIONITEM:SpineCurve,CrossSections,CrossSectionPositions;'
    '4IFCSECTIONEDSURFACE:IFCSURFACE:Directrix,CrossSectionPositions,CrossSections;'
    '1IFCSECTIONPROPERTIES::SectionType,StartProfile,EndProfile;'
    '6IFCSECTIONPROPERTIES:IFCPREDEFINEDPROPERTIES:SectionType,StartProfile,EndProfile;'
    '1IFCSECTIONREINFORCEMENTPROPERTIES::LongitudinalStartPosition,LongitudinalEndPosition,TransversePosition,ReinforcementRole,SectionDefinition,CrossSectionReinforcementDefinitions;'
    '6IFCSECTIONREINFORCEMENTPROPERTIES:IFCPREDEFINEDPROPERTIES:LongitudinalStartPosition,LongitudinalEndPosition,TransversePosition,ReinforcementRole,SectionDefinition,CrossSectionReinforcementDefinitions;'
    '4IFCSEGMENT:IFCGEOMETRICREPRESENTATIONITEM:Transition;'
    '4IFCSEGMENTEDREFERENCECURVE:IFCCOMPOSITECURVE:BaseCurve,EndPoint;'
    '6IFCSENSOR:IFCDISTRIBUTIONCONTROLELEMENT:PredefinedType;'
    '7IFCSENSORTYPE:IFCDISTRIBUTIONCONTROLELEMENTTYPE:PredefinedType;'
    '1IFCSERVICELIFE:IFCCONTROL:ServiceLifeType,ServiceLifeDuration;'
    '1IFCSERVICELIFEFACTOR:IFCPROPERTYSETDEFINITION:PredefinedType,UpperValue,MostUsedValue,LowerValue;'
    '4IFCSEVENTHORDERPOLYNOMIALSPIRAL:IFCSPIRAL:SepticTerm,SexticTerm,QuinticTerm,QuarticTerm,CubicTerm,QuadraticTerm,LinearTerm,ConstantTerm;'
    '2IFCSHADINGDEVICE:IFCBUILDINGELEMENT:PredefinedType;'
    '4IFCSHADINGDEVICE:IFCBUILTELEMENT:PredefinedType;'
    '2IFCSHADINGDEVICETYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;'
    '4IFCSHADINGDEVICETYPE:IFCBUILTELEMENTTYPE:PredefinedType;'
    '7IFCSHAPEASPECT::ShapeRepresentations,Name,Description,ProductDefinitional,PartOfProductDefinitionShape;'
    '7IFCSHAPEMODEL:IFCREPRESENTATION:;7IFCSHAPEREPRESENTATION:IFCSHAPEMODEL:;'
    '7IFCSHELLBASEDSURFACEMODEL:IFCGEOMETRICREPRESENTATIONITEM:SbsmBoundary;'
    '4IFCSIGN:IFCELEMENTCOMPONENT:PredefinedType;4IFCSIGNAL:IFCFLOWTERMINAL:PredefinedType;'
    '4IFCSIGNALTYPE:IFCFLOWTERMINALTYPE:PredefinedType;'
    '4IFCSIGNTYPE:IFCELEMENTCOMPONENTTYPE:PredefinedType;7IFCSIMPLEPROPERTY:IFCPROPERTY:;'
    '6IFCSIMPLEPROPERTYTEMPLATE:IFCPROPERTYTEMPLATE:TemplateType,PrimaryMeasureType,SecondaryMeasureType,Enumerators,PrimaryUnit,SecondaryUnit,Expression,AccessState;'
    '4IFCSINESPIRAL:IFCSPIRAL:SineTerm,LinearTerm,ConstantTerm;'
    '7IFCSITE:IFCSPATIALSTRUCTUREELEMENT:RefLatitude,RefLongitude,RefElevation,LandTitleNumber,SiteAddress;'
    '7IFCSIUNIT:IFCNAMEDUNIT:Prefix,Name;3IFCSLAB:IFCBUILDINGELEMENT:PredefinedType;'
    '4IFCSLAB:IFCBUILTELEMENT:PredefinedType;2IFCSLABELEMENTEDCASE:IFCSLAB:;'
    '2IFCSLABSTANDARDCASE:IFCSLAB:;3IFCSLABTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;'
    '4IFCSLABTYPE:IFCBUILTELEMENTTYPE:PredefinedType;'
    '7IFCSLIPPAGECONNECTIONCONDITION:IFCSTRUCTURALCONNECTIONCONDITION:SlippageX,SlippageY,SlippageZ;'
    '6IFCSOLARDEVICE:IFCENERGYCONVERSIONDEVICE:PredefinedType;'
    '6IFCSOLARDEVICETYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;'
    '7IFCSOLIDMODEL:IFCGEOMETRICREPRESENTATIONITEM:;'
    '1IFCSOUNDPROPERTIES:IFCPROPERTYSETDEFINITION:IsAttenuating,SoundScale,SoundValues;'
    '1IFCSOUNDVALUE:IFCPROPERTYSETDEFINITION:SoundLevelTimeSeries,Frequency,SoundLevelSingleValue;'
    '1IFCSPACE:IFCSPATIALSTRUCTUREELEMENT:InteriorOrExteriorSpace,ElevationWithFlooring;'
    '6IFCSPACE:IFCSPATIALSTRUCTUREELEMENT:PredefinedType,ElevationWithFlooring;'
    '6IFCSPACEHEATER:IFCFLOWTERMINAL:PredefinedType;'
    '1IFCSPACEHEATERTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;'
    '6IFCSPACEHEATERTYPE:IFCFLOWTERMINALTYPE:PredefinedType;'
    '1IFCSPACEPROGRAM:IFCCONTROL:SpaceProgramIdentifier,MaxRequiredArea,MinRequiredArea,RequestedLocation,StandardRequiredArea;'
    '1IFCSPACETHERMALLOADPROPERTIES:IFCPROPERTYSETDEFINITION:ApplicableValueRatio,ThermalLoadSource,PropertySource,SourceDescription,MaximumValue,MinimumValue,ThermalLoadTimeSeriesValues,UserDefinedThermalLoadSource,UserDefinedPropertySource,ThermalLoadType;'
    '1IFCSPACETYPE:IFCSPATIALSTRUCTUREELEMENTTYPE:PredefinedType;'
    '6IFCSPACETYPE:IFCSPATIALSTRUCTUREELEMENTTYPE:PredefinedType,LongName;'
    '6IFCSPATIALELEMENT:IFCPRODUCT:LongName;6IFCSPATIALELEMENTTYPE:IFCTYPEPRODUCT:ElementType;'
    '1IFCSPATIALSTRUCTUREELEMENT:IFCPRODUCT:LongName,CompositionType;'
    '6IFCSPATIALSTRUCTUREELEMENT:IFCSPATIALELEMENT:CompositionType;'
    '1IFCSPATIALSTRUCTUREELEMENTTYPE:IFCELEMENTTYPE:;'
    '6IFCSPATIALSTRUCTUREELEMENTTYPE:IFCSPATIALELEMENTTYPE:;'
    '6IFCSPATIALZONE:IFCSPATIALELEMENT:PredefinedType;'
    '6IFCSPATIALZONETYPE:IFCSPATIALELEMENTTYPE:PredefinedType,LongName;'
    '7IFCSPHERE:IFCCSGPRIMITIVE3D:Radius;6IFCSPHERICALSURFACE:IFCELEMENTARYSURFACE:Radius;'
    '4IFCSPIRAL:IFCCURVE:Position;6IFCSTACKTERMINAL:IFCFLOWTERMINAL:PredefinedType;'
    '7IFCSTACKTERMINALTYPE:IFCFLOWTERMINALTYPE:PredefinedType;'
    '2IFCSTAIR:IFCBUILDINGELEMENT:PredefinedType;1IFCSTAIR:IFCBUILDINGELEMENT:ShapeType;'
    '4IFCSTAIR:IFCBUILTELEMENT:PredefinedType;'
    '1IFCSTAIRFLIGHT:IFCBUILDINGELEMENT:NumberOfRiser,NumberOfTreads,RiserHeight,TreadLength;'
    '2IFCSTAIRFLIGHT:IFCBUILDINGELEMENT:NumberOfRisers,NumberOfTreads,RiserHeight,TreadLength,PredefinedType;'
    '4IFCSTAIRFLIGHT:IFCBUILTELEMENT:NumberOfRisers,NumberOfTreads,RiserHeight,TreadLength,PredefinedType;'
    '3IFCSTAIRFLIGHTTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;'
    '4IFCSTAIRFLIGHTTYPE:IFCBUILTELEMENTTYPE:PredefinedType;'
    '2IFCSTAIRTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;'
    '4IFCSTAIRTYPE:IFCBUILTELEMENTTYPE:PredefinedType;'
    '6IFCSTRUCTURALACTION:IFCSTRUCTURALACTIVITY:DestabilizingLoad;'
    '1IFCSTRUCTURALACTION:IFCSTRUCTURALACTIVITY:DestabilizingLoad,CausedBy;'
    '7IFCSTRUCTURALACTIVITY:IFCPRODUCT:AppliedLoad,GlobalOrLocal;'
    '1IFCSTRUCTURALANALYSISMODEL:IFCSYSTEM:PredefinedType,OrientationOf2DPlane,LoadedBy,HasResults;'
    '6IFCSTRUCTURALANALYSISMODEL:IFCSYSTEM:PredefinedType,OrientationOf2DPlane,LoadedBy,HasResults,SharedPlacement;'
    '7IFCSTRUCTURALCONNECTION:IFCSTRUCTURALITEM:AppliedCondition;7IFCSTRUCTURALCONNECTIONCONDITION::Name;'
    '6IFCSTRUCTURALCURVEACTION:IFCSTRUCTURALACTION:ProjectedOrTrue,PredefinedType;'
    '1IFCSTRUCTURALCURVECONNECTION:IFCSTRUCTURALCONNECTION:;'
    '2IFCSTRUCTURALCURVECONNECTION:IFCSTRUCTURALCONNECTION:Axis;'
    '4IFCSTRUCTURALCURVECONNECTION:IFCSTRUCTURALCONNECTION:AxisDirection;'
    '1IFCSTRUCTURALCURVEMEMBER:IFCSTRUCTURALMEMBER:PredefinedType;'
    '6IFCSTRUCTURALCURVEMEMBER:IFCSTRUCTURALMEMBER:PredefinedType,Axis;'
    '7IFCSTRUCTURALCURVEMEMBERVARYING:IFCSTRUCTURALCURVEMEMBER:;'
    '6IFCSTRUCTURALCURVEREACTION:IFCSTRUCTURALREACTION:PredefinedType;7IFCSTRUCTURALITEM:IFCPRODUCT:;'
    '1IFCSTRUCTURALLINEARACTION:IFCSTRUCTURALACTION:ProjectedOrTrue;'
    '6IFCSTRUCTURALLINEARACTION:IFCSTRUCTURALCURVEACTION:;'
    '1IFCSTRUCTURALLINEARACTIONVARYING:IFCSTRUCTURALLINEARACTION:VaryingAppliedLoadLocation,SubsequentAppliedLoads;'
    '7IFCSTRUCTURALLOAD::Name;6IFCSTRUCTURALLOADCASE:IFCSTRUCTURALLOADGROUP:SelfWeightCoefficients;'
    '6IFCSTRUCTURALLOADCONFIGURATION:IFCSTRUCTURALLOAD:Values,Locations;'
    '7IFCSTRUCTURALLOADGROUP:IFCGROUP:PredefinedType,ActionType,ActionSource,Coefficient,Purpose;'
    '7IFCSTRUCTURALLOADLINEARFORCE:IFCSTRUCTURALLOADSTATIC:LinearForceX,LinearForceY,LinearForceZ,LinearMomentX,LinearMomentY,LinearMomentZ;'
    '6IFCSTRUCTURALLOADORRESULT:IFCSTRUCTURALLOAD:;'
    '7IFCSTRUCTURALLOADPLANARFORCE:IFCSTRUCTURALLOADSTATIC:PlanarForceX,PlanarForceY,PlanarForceZ;'
    '7IFCSTRUCTURALLOADSINGLEDISPLACEMENT:IFCSTRUCTURALLOADSTATIC:DisplacementX,DisplacementY,DisplacementZ,RotationalDisplacementRX,RotationalDisplacementRY,RotationalDisplacementRZ;'
    '7IFCSTRUCTURALLOADSINGLEDISPLACEMENTDISTORTION:IFCSTRUCTURALLOADSINGLEDISPLACEMENT:Distortion;'
    '7IFCSTRUCTURALLOADSINGLEFORCE:IFCSTRUCTURALLOADSTATIC:ForceX,ForceY,ForceZ,MomentX,MomentY,MomentZ;'
    '7IFCSTRUCTURALLOADSINGLEFORCEWARPING:IFCSTRUCTURALLOADSINGLEFORCE:WarpingMoment;'
    '1IFCSTRUCTURALLOADSTATIC:IFCSTRUCTURALLOAD:;6IFCSTRUCTURALLOADSTATIC:IFCSTRUCTURALLOADORRESULT:;'
    '6IFCSTRUCTURALLOADTEMPERATURE:IFCSTRUCTURALLOADSTATIC:DeltaTConstant,DeltaTY,DeltaTZ;'
    '1IFCSTRUCTURALLOADTEMPERATURE:IFCSTRUCTURALLOADSTATIC:DeltaT_Constant,DeltaT_Y,DeltaT_Z;'
    '7IFCSTRUCTURALMEMBER:IFCSTRUCTURALITEM:;'
    '1IFCSTRUCTURALPLANARACTION:IFCSTRUCTURALACTION:ProjectedOrTrue;'
    '6IFCSTRUCTURALPLANARACTION:IFCSTRUCTURALSURFACEACTION:;'
    '1IFCSTRUCTURALPLANARACTIONVARYING:IFCSTRUCTURALPLANARACTION:VaryingAppliedLoadLocation,SubsequentAppliedLoads;'
    '7IFCSTRUCTURALPOINTACTION:IFCSTRUCTURALACTION:;'
    '1IFCSTRUCTURALPOINTCONNECTION:IFCSTRUCTURALCONNECTION:;'
    '6IFCSTRUCTURALPOINTCONNECTION:IFCSTRUCTURALCONNECTION:ConditionCoordinateSystem;'
    '7IFCSTRUCTURALPOINTREACTION:IFCSTRUCTURALREACTION:;'
    '1IFCSTRUCTURALPROFILEPROPERTIES:IFCGENERALPROFILEPROPERTIES:TorsionalConstantX,MomentOfInertiaYZ,MomentOfInertiaY,MomentOfInertiaZ,WarpingConstant,ShearCentreZ,ShearCentreY,ShearDeformationAreaZ,ShearDeformationAreaY,MaximumSectionModulusY,MinimumSectionModulusY,MaximumSectionModulusZ,MinimumSectionModulusZ,TorsionalSectionModulus,CentreOfGravityInX,CentreOfGravityInY;'
    '7IFCSTRUCTURALREACTION:IFCSTRUCTURALACTIVITY:;'
    '7IFCSTRUCTURALRESULTGROUP:IFCGROUP:TheoryType,ResultForLoadGroup,IsLinear;'
    '1IFCSTRUCTURALSTEELPROFILEPROPERTIES:IFCSTRUCTURALPROFILEPROPERTIES:ShearAreaZ,ShearAreaY,PlasticShapeFactorY,PlasticShapeFactorZ;'
    '6IFCSTRUCTURALSURFACEACTION:IFCSTRUCTURALACTION:ProjectedOrTrue,PredefinedType;'
    '7IFCSTRUCTURALSURFACECONNECTION:IFCSTRUCTURALCONNECTION:;'
    '7IFCSTRUCTURALSURFACEMEMBER:IFCSTRUCTURALMEMBER:PredefinedType,Thickness;'
    '6IFCSTRUCTURALSURFACEMEMBERVARYING:IFCSTRUCTURALSURFACEMEMBER:;'
    '1IFCSTRUCTURALSURFACEMEMBERVARYING:IFCSTRUCTURALSURFACEMEMBER:SubsequentThickness,VaryingThicknessLocation;'
    '6IFCSTRUCTURALSURFACEREACTION:IFCSTRUCTURALREACTION:PredefinedType;'
    '1IFCSTRUCTUREDDIMENSIONCALLOUT:IFCDRAUGHTINGCALLOUT:;'
    '7IFCSTYLEDITEM:IFCREPRESENTATIONITEM:Item,Styles,Name;7IFCSTYLEDREPRESENTATION:IFCSTYLEMODEL:;'
    '7IFCSTYLEMODEL:IFCREPRESENTATION:;6IFCSUBCONTRACTRESOURCE:IFCCONSTRUCTIONRESOURCE:PredefinedType;'
    '1IFCSUBCONTRACTRESOURCE:IFCCONSTRUCTIONRESOURCE:SubContractor,JobDescription;'
    '6IFCSUBCONTRACTRESOURCETYPE:IFCCONSTRUCTIONRESOURCETYPE:PredefinedType;'
    '7IFCSUBEDGE:IFCEDGE:ParentEdge;7IFCSURFACE:IFCGEOMETRICREPRESENTATIONITEM:;'
    '6IFCSURFACECURVE:IFCCURVE:Curve3D,AssociatedGeometry,MasterRepresentation;'
    '4IFCSURFACECURVESWEPTAREASOLID:IFCDIRECTRIXCURVESWEPTAREASOLID:ReferenceSurface;'
    '3IFCSURFACECURVESWEPTAREASOLID:IFCSWEPTAREASOLID:Directrix,StartParam,EndParam,ReferenceSurface;'
    '6IFCSURFACEFEATURE:IFCFEATUREELEMENT:PredefinedType;'
    '7IFCSURFACEOFLINEAREXTRUSION:IFCSWEPTSURFACE:ExtrudedDirection,Depth;'
    '7IFCSURFACEOFREVOLUTION:IFCSWEPTSURFACE:AxisPosition;'
    '6IFCSURFACEREINFORCEMENTAREA:IFCSTRUCTURALLOADORRESULT:SurfaceReinforcement1,SurfaceReinforcement2,ShearReinforcement;'
    '7IFCSURFACESTYLE:IFCPRESENTATIONSTYLE:Side,Styles;'
    '1IFCSURFACESTYLELIGHTING::DiffuseTransmissionColour,DiffuseReflectionColour,TransmissionColour,ReflectanceColour;'
    '6IFCSURFACESTYLELIGHTING:IFCPRESENTATIONITEM:DiffuseTransmissionColour,DiffuseReflectionColour,TransmissionColour,ReflectanceColour;'
    '1IFCSURFACESTYLEREFRACTION::RefractionIndex,DispersionFactor;'
    '6IFCSURFACESTYLEREFRACTION:IFCPRESENTATIONITEM:RefractionIndex,DispersionFactor;'
    '6IFCSURFACESTYLERENDERING:IFCSURFACESTYLESHADING:DiffuseColour,TransmissionColour,DiffuseTransmissionColour,ReflectionColour,SpecularColour,SpecularHighlight,ReflectanceMethod;'
    '1IFCSURFACESTYLERENDERING:IFCSURFACESTYLESHADING:Transparency,DiffuseColour,TransmissionColour,DiffuseTransmissionColour,ReflectionColour,SpecularColour,SpecularHighlight,ReflectanceMethod;'
    '1IFCSURFACESTYLESHADING::SurfaceColour;'
    '6IFCSURFACESTYLESHADING:IFCPRESENTATIONITEM:SurfaceColour,Transparency;'
    '1IFCSURFACESTYLEWITHTEXTURES::Textures;6IFCSURFACESTYLEWITHTEXTURES:IFCPRESENTATIONITEM:Textures;'
    '1IFCSURFACETEXTURE::RepeatS,RepeatT,TextureType,TextureTransform;'
    '6IFCSURFACETEXTURE:IFCPRESENTATIONITEM:RepeatS,RepeatT,Mode,TextureTransform,Parameter;'
    '7IFCSWEPTAREASOLID:IFCSOLIDMODEL:SweptArea,Position;'
    '7IFCSWEPTDISKSOLID:IFCSOLIDMODEL:Directrix,Radius,InnerRadius,StartParam,EndParam;'
    '6IFCSWEPTDISKSOLIDPOLYGONAL:IFCSWEPTDISKSOLID:FilletRadius;'
    '7IFCSWEPTSURFACE:IFCSURFACE:SweptCurve,Position;'
    '6IFCSWITCHINGDEVICE:IFCFLOWCONTROLLER:PredefinedType;'
    '7IFCSWITCHINGDEVICETYPE:IFCFLOWCONTROLLERTYPE:PredefinedType;'
    '1IFCSYMBOLSTYLE:IFCPRESENTATIONSTYLE:StyleOfSymbol;7IFCSYSTEM:IFCGROUP:;'
    '6IFCSYSTEMFURNITUREELEMENT:IFCFURNISHINGELEMENT:PredefinedType;'
    '1IFCSYSTEMFURNITUREELEMENTTYPE:IFCFURNISHINGELEMENTTYPE:;'
    '6IFCSYSTEMFURNITUREELEMENTTYPE:IFCFURNISHINGELEMENTTYPE:PredefinedType;1IFCTABLE::Name,Rows;'
    '6IFCTABLE::Name,Rows,Columns;6IFCTABLECOLUMN::Identifier,Name,Description,Unit,ReferencePath;'
    '7IFCTABLEROW::RowCells,IsHeading;6IFCTANK:IFCFLOWSTORAGEDEVICE:PredefinedType;'
    '7IFCTANKTYPE:IFCFLOWSTORAGEDEVICETYPE:PredefinedType;'
    '6IFCTASK:IFCPROCESS:Status,WorkMethod,IsMilestone,Priority,TaskTime,PredefinedType;'
    '1IFCTASK:IFCPROCESS:TaskId,Status,WorkMethod,IsMilestone,Priority;'
    '6IFCTASKTIME:IFCSCHEDULINGTIME:DurationType,ScheduleDuration,ScheduleStart,ScheduleFinish,EarlyStart,EarlyFinish,LateStart,LateFinish,FreeFloat,TotalFloat,IsCritical,StatusTime,ActualDuration,ActualStart,ActualFinish,RemainingTime,Completion;'
    '6IFCTASKTIMERECURRING:IFCTASKTIME:Recurrence;6IFCTASKTYPE:IFCTYPEPROCESS:PredefinedType,WorkMethod;'
    '1IFCTELECOMADDRESS:IFCADDRESS:TelephoneNumbers,FacsimileNumbers,PagerNumber,ElectronicMailAddresses,WWWHomePageURL;'
    '6IFCTELECOMADDRESS:IFCADDRESS:TelephoneNumbers,FacsimileNumbers,PagerNumber,ElectronicMailAddresses,WWWHomePageURL,MessagingIDs;'
    '7IFCTENDON:IFCREINFORCINGELEMENT:PredefinedType,NominalDiameter,CrossSectionArea,TensionForce,PreStress,FrictionCoefficient,AnchorageSlip,MinCurvatureRadius;'
    '1IFCTENDONANCHOR:IFCREINFORCINGELEMENT:;6IFCTENDONANCHOR:IFCREINFORCINGELEMENT:PredefinedType;'
    '6IFCTENDONANCHORTYPE:IFCREINFORCINGELEMENTTYPE:PredefinedType;'
    '4IFCTENDONCONDUIT:IFCREINFORCINGELEMENT:PredefinedType;'
    '4IFCTENDONCONDUITTYPE:IFCREINFORCINGELEMENTTYPE:PredefinedType;'
    '6IFCTENDONTYPE:IFCREINFORCINGELEMENTTYPE:PredefinedType,NominalDiameter,CrossSectionArea,SheathDiameter;'
    '1IFCTERMINATORSYMBOL:IFCANNOTATIONSYMBOLOCCURRENCE:AnnotatedCurve;'
    '6IFCTESSELLATEDFACESET:IFCTESSELLATEDITEM:Coordinates;'
    '6IFCTESSELLATEDITEM:IFCGEOMETRICREPRESENTATIONITEM:;'
    '7IFCTEXTLITERAL:IFCGEOMETRICREPRESENTATIONITEM:Literal,Placement,Path;'
    '7IFCTEXTLITERALWITHEXTENT:IFCTEXTLITERAL:Extent,BoxAlignment;'
    '1IFCTEXTSTYLE:IFCPRESENTATIONSTYLE:TextCharacterAppearance,TextStyle,TextFontStyle;'
    '6IFCTEXTSTYLE:IFCPRESENTATIONSTYLE:TextCharacterAppearance,TextStyle,TextFontStyle,ModelOrDraughting;'
    '7IFCTEXTSTYLEFONTMODEL:IFCPREDEFINEDTEXTFONT:FontFamily,FontStyle,FontVariant,FontWeight,FontSize;'
    '1IFCTEXTSTYLEFORDEFINEDFONT::Colour,BackgroundColour;'
    '6IFCTEXTSTYLEFORDEFINEDFONT:IFCPRESENTATIONITEM:Colour,BackgroundColour;'
    '1IFCTEXTSTYLETEXTMODEL::TextIndent,TextAlign,TextDecoration,LetterSpacing,WordSpacing,TextTransform,LineHeight;'
    '6IFCTEXTSTYLETEXTMODEL:IFCPRESENTATIONITEM:TextIndent,TextAlign,TextDecoration,LetterSpacing,WordSpacing,TextTransform,LineHeight;'
    '1IFCTEXTSTYLEWITHBOXCHARACTERISTICS::BoxHeight,BoxWidth,BoxSlantAngle,BoxRotateAngle,CharacterSpacing;'
    '1IFCTEXTURECOORDINATE::;6IFCTEXTURECOORDINATE:IFCPRESENTATIONITEM:Maps;'
    '7IFCTEXTURECOORDINATEGENERATOR:IFCTEXTURECOORDINATE:Mode,Parameter;'
    '4IFCTEXTURECOORDINATEINDICES::TexCoordIndex,TexCoordsOf;'
    '4IFCTEXTURECOORDINATEINDICESWITHVOIDS:IFCTEXTURECOORDINATEINDICES:InnerTexCoordIndices;'
    '1IFCTEXTUREMAP:IFCTEXTURECOORDINATE:TextureMaps;'
    '6IFCTEXTUREMAP:IFCTEXTURECOORDINATE:Vertices,MappedTo;1IFCTEXTUREVERTEX::Coordinates;'
    '6IFCTEXTUREVERTEX:IFCPRESENTATIONITEM:Coordinates;'
    '6IFCTEXTUREVERTEXLIST:IFCPRESENTATIONITEM:TexCoordsList;'
    '1IFCTHERMALMATERIALPROPERTIES:IFCMATERIALPROPERTIES:SpecificHeatCapacity,BoilingPoint,FreezingPoint,ThermalConductivity;'
    '4IFCTHIRDORDERPOLYNOMIALSPIRAL:IFCSPIRAL:CubicTerm,QuadraticTerm,LinearTerm,ConstantTerm;'
    '6IFCTIMEPERIOD::StartTime,EndTime;'
    '7IFCTIMESERIES::Name,Description,StartTime,EndTime,TimeSeriesDataType,DataOrigin,UserDefinedDataOrigin,Unit;'
    '1IFCTIMESERIESREFERENCERELATIONSHIP::ReferencedTimeSeries,TimeSeriesReferences;'
    '1IFCTIMESERIESSCHEDULE:IFCCONTROL:ApplicableDates,TimeSeriesScheduleType,TimeSeries;'
    '7IFCTIMESERIESVALUE::ListValues;7IFCTOPOLOGICALREPRESENTATIONITEM:IFCREPRESENTATIONITEM:;'
    '7IFCTOPOLOGYREPRESENTATION:IFCSHAPEMODEL:;'
    '6IFCTOROIDALSURFACE:IFCELEMENTARYSURFACE:MajorRadius,MinorRadius;'
    '4IFCTRACKELEMENT:IFCBUILTELEMENT:PredefinedType;'
    '4IFCTRACKELEMENTTYPE:IFCBUILTELEMENTTYPE:PredefinedType;'
    '6IFCTRANSFORMER:IFCENERGYCONVERSIONDEVICE:PredefinedType;'
    '7IFCTRANSFORMERTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;'
    '4IFCTRANSPORTATIONDEVICE:IFCELEMENT:;4IFCTRANSPORTATIONDEVICETYPE:IFCELEMENTTYPE:;'
    '1IFCTRANSPORTELEMENT:IFCELEMENT:OperationType,CapacityByWeight,CapacityByNumber;'
    '2IFCTRANSPORTELEMENT:IFCELEMENT:PredefinedType;'
    '4IFCTRANSPORTELEMENT:IFCTRANSPORTATIONDEVICE:PredefinedType;'
    '3IFCTRANSPORTELEMENTTYPE:IFCELEMENTTYPE:PredefinedType;'
    '4IFCTRANSPORTELEMENTTYPE:IFCTRANSPORTATIONDEVICETYPE:PredefinedType;'
    '7IFCTRAPEZIUMPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:BottomXDim,TopXDim,YDim,TopXOffset;'
    '6IFCTRIANGULATEDFACESET:IFCTESSELLATEDFACESET:Normals,Closed,CoordIndex,PnIndex;'
    '4IFCTRIANGULATEDIRREGULARNETWORK:IFCTRIANGULATEDFACESET:Flags;'
    '7IFCTRIMMEDCURVE:IFCBOUNDEDCURVE:BasisCurve,Trim1,Trim2,SenseAgreement,MasterRepresentation;'
    '6IFCTSHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:Depth,FlangeWidth,WebThickness,FlangeThickness,FilletRadius,FlangeEdgeRadius,WebEdgeRadius,WebSlope,FlangeSlope;'
    '1IFCTSHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:Depth,FlangeWidth,WebThickness,FlangeThickness,FilletRadius,FlangeEdgeRadius,WebEdgeRadius,WebSlope,FlangeSlope,CentreOfGravityInY;'
    '6IFCTUBEBUNDLE:IFCENERGYCONVERSIONDEVICE:PredefinedType;'
    '7IFCTUBEBUNDLETYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;'
    '1IFCTWODIRECTIONREPEATFACTOR:IFCONEDIRECTIONREPEATFACTOR:SecondRepeatFactor;'
    '7IFCTYPEOBJECT:IFCOBJECTDEFINITION:ApplicableOccurrence,HasPropertySets;'
    '6IFCTYPEPROCESS:IFCTYPEOBJECT:Identification,LongDescription,ProcessType;'
    '7IFCTYPEPRODUCT:IFCTYPEOBJECT:RepresentationMaps,Tag;'
    '6IFCTYPERESOURCE:IFCTYPEOBJECT:Identification,LongDescription,ResourceType;'
    '6IFCUNITARYCONTROLELEMENT:IFCDISTRIBUTIONCONTROLELEMENT:PredefinedType;'
    '6IFCUNITARYCONTROLELEMENTTYPE:IFCDISTRIBUTIONCONTROLELEMENTTYPE:PredefinedType;'
    '6IFCUNITARYEQUIPMENT:IFCENERGYCONVERSIONDEVICE:PredefinedType;'
    '7IFCUNITARYEQUIPMENTTYPE:IFCENERGYCONVERSIONDEVICETYPE:PredefinedType;7IFCUNITASSIGNMENT::Units;'
    '6IFCUSHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:Depth,FlangeWidth,WebThickness,FlangeThickness,FilletRadius,EdgeRadius,FlangeSlope;'
    '1IFCUSHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:Depth,FlangeWidth,WebThickness,FlangeThickness,FilletRadius,EdgeRadius,FlangeSlope,CentreOfGravityInX;'
    '6IFCVALVE:IFCFLOWCONTROLLER:PredefinedType;7IFCVALVETYPE:IFCFLOWCONTROLLERTYPE:PredefinedType;'
    '7IFCVECTOR:IFCGEOMETRICREPRESENTATIONITEM:Orientation,Magnitude;'
    '4IFCVEHICLE:IFCTRANSPORTATIONDEVICE:PredefinedType;'
    '4IFCVEHICLETYPE:IFCTRANSPORTATIONDEVICETYPE:PredefinedType;'
    '7IFCVERTEX:IFCTOPOLOGICALREPRESENTATIONITEM:;'
    '1IFCVERTEXBASEDTEXTUREMAP::TextureVertices,TexturePoints;7IFCVERTEXLOOP:IFCLOOP:LoopVertex;'
    '7IFCVERTEXPOINT:IFCVERTEX:VertexGeometry;4IFCVIBRATIONDAMPER:IFCELEMENTCOMPONENT:PredefinedType;'
    '4IFCVIBRATIONDAMPERTYPE:IFCELEMENTCOMPONENTTYPE:PredefinedType;'
    '6IFCVIBRATIONISOLATOR:IFCELEMENTCOMPONENT:PredefinedType;'
    '1IFCVIBRATIONISOLATORTYPE:IFCDISCRETEACCESSORYTYPE:PredefinedType;'
    '6IFCVIBRATIONISOLATORTYPE:IFCELEMENTCOMPONENTTYPE:PredefinedType;3IFCVIRTUALELEMENT:IFCELEMENT:;'
    '4IFCVIRTUALELEMENT:IFCELEMENT:PredefinedType;'
    '7IFCVIRTUALGRIDINTERSECTION::IntersectingAxes,OffsetDistances;'
    '6IFCVOIDINGFEATURE:IFCFEATUREELEMENTSUBTRACTION:PredefinedType;1IFCWALL:IFCBUILDINGELEMENT:;'
    '2IFCWALL:IFCBUILDINGELEMENT:PredefinedType;4IFCWALL:IFCBUILTELEMENT:PredefinedType;'
    '2IFCWALLELEMENTEDCASE:IFCWALL:;7IFCWALLSTANDARDCASE:IFCWALL:;'
    '3IFCWALLTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType;4IFCWALLTYPE:IFCBUILTELEMENTTYPE:PredefinedType;'
    '6IFCWASTETERMINAL:IFCFLOWTERMINAL:PredefinedType;'
    '7IFCWASTETERMINALTYPE:IFCFLOWTERMINALTYPE:PredefinedType;'
    '1IFCWATERPROPERTIES:IFCMATERIALPROPERTIES:IsPotable,Hardness,AlkalinityConcentration,AcidityConcentration,ImpuritiesContent,PHLevel,DissolvedSolidsContent;'
    '4IFCWELLKNOWNTEXT::WellKnownText,CoordinateReferenceSystem;'
    '1IFCWINDOW:IFCBUILDINGELEMENT:OverallHeight,OverallWidth;'
    '2IFCWINDOW:IFCBUILDINGELEMENT:OverallHeight,OverallWidth,PredefinedType,PartitioningType,UserDefinedPartitioningType;'
    '4IFCWINDOW:IFCBUILTELEMENT:OverallHeight,OverallWidth,PredefinedType,PartitioningType,UserDefinedPartitioningType;'
    '6IFCWINDOWLININGPROPERTIES:IFCPREDEFINEDPROPERTYSET:LiningDepth,LiningThickness,TransomThickness,MullionThickness,FirstTransomOffset,SecondTransomOffset,FirstMullionOffset,SecondMullionOffset,ShapeAspectStyle,LiningOffset,LiningToPanelOffsetX,LiningToPanelOffsetY;'
    '1IFCWINDOWLININGPROPERTIES:IFCPROPERTYSETDEFINITION:LiningDepth,LiningThickness,TransomThickness,MullionThickness,FirstTransomOffset,SecondTransomOffset,FirstMullionOffset,SecondMullionOffset,ShapeAspectStyle;'
    '6IFCWINDOWPANELPROPERTIES:IFCPREDEFINEDPROPERTYSET:OperationType,PanelPosition,FrameDepth,FrameThickness,ShapeAspectStyle;'
    '1IFCWINDOWPANELPROPERTIES:IFCPROPERTYSETDEFINITION:OperationType,PanelPosition,FrameDepth,FrameThickness,ShapeAspectStyle;'
    '2IFCWINDOWSTANDARDCASE:IFCWINDOW:;'
    '3IFCWINDOWSTYLE:IFCTYPEPRODUCT:ConstructionType,OperationType,ParameterTakesPrecedence,Sizeable;'
    '2IFCWINDOWTYPE:IFCBUILDINGELEMENTTYPE:PredefinedType,PartitioningType,ParameterTakesPrecedence,UserDefinedPartitioningType;'
    '4IFCWINDOWTYPE:IFCBUILTELEMENTTYPE:PredefinedType,PartitioningType,ParameterTakesPrecedence,UserDefinedPartitioningType;'
    '6IFCWORKCALENDAR:IFCCONTROL:WorkingTimes,ExceptionTimes,PredefinedType;'
    '6IFCWORKCONTROL:IFCCONTROL:CreationDate,Creators,Purpose,Duration,TotalFloat,StartTime,FinishTime;'
    '1IFCWORKCONTROL:IFCCONTROL:Identifier,CreationDate,Creators,Purpose,Duration,TotalFloat,StartTime,FinishTime,WorkControlType,UserDefinedControlType;'
    '1IFCWORKPLAN:IFCWORKCONTROL:;6IFCWORKPLAN:IFCWORKCONTROL:PredefinedType;'
    '1IFCWORKSCHEDULE:IFCWORKCONTROL:;6IFCWORKSCHEDULE:IFCWORKCONTROL:PredefinedType;'
    '2IFCWORKTIME:IFCSCHEDULINGTIME:RecurrencePattern,Start,Finish;'
    '4IFCWORKTIME:IFCSCHEDULINGTIME:RecurrencePattern,StartDate,FinishDate;1IFCZONE:IFCGROUP:;'
    '6IFCZONE:IFCSYSTEM:LongName;'
    '7IFCZSHAPEPROFILEDEF:IFCPARAMETERIZEDPROFILEDEF:Depth,FlangeWidth,WebThickness,FlangeThickness,FilletRadius,EdgeRadius')
# END SCHEMA TABLES

# The single-byte encodings, their alphabets and the data of Unicode NFC (rules 2.6 to 2.8).
# BEGIN TEXT TABLES
# Generated by tools/text_tables.py; do not edit by hand. TEXT_CODEPAGES holds, per encoding, the
# code points of bytes 0x80 to 0xFF in hex, "-" where the encoding does not define the byte, from
# Python's codecs; TEXT_CHARS the class of each such character (docs/rules.md 2.7); TEXT_ALPHABETS
# the alphabets of appendix A; NFC_DECOMPOSITIONS and NFC_CLASSES the canonical decompositions
# ("+" for a primary composite) and combining classes of Unicode 16.0.0 (docs/rules.md 2.8).
# The Unicode data is derived from the Unicode Character Database, Copyright (c) 1991-2024
# Unicode, Inc., distributed under the Unicode License v3 (https://www.unicode.org/license.txt).
TEXT_CANDIDATES = (
    'windows-1252', 'windows-1250', 'windows-1257', 'windows-1254', 'windows-1251',
    'koi8-r', 'windows-1253', 'iso-8859-2', 'iso-8859-5', 'iso-8859-7',
)
TEXT_CODEPAGES = {
    'windows-1252': ('20ac - 201a 192 201e 2026 2020 2021 2c6 2030 160 2039 152 - 17d - - 2018 2019 201c 201d 2022 201'
        '3 2014 2dc 2122 161 203a 153 - 17e 178 a0 a1 a2 a3 a4 a5 a6 a7 a8 a9 aa ab ac ad ae af b0 b1 b2 '
        'b3 b4 b5 b6 b7 b8 b9 ba bb bc bd be bf c0 c1 c2 c3 c4 c5 c6 c7 c8 c9 ca cb cc cd ce cf d0 d1 d2 '
        'd3 d4 d5 d6 d7 d8 d9 da db dc dd de df e0 e1 e2 e3 e4 e5 e6 e7 e8 e9 ea eb ec ed ee ef f0 f1 f2 '
        'f3 f4 f5 f6 f7 f8 f9 fa fb fc fd fe ff '),
    'windows-1250': ('20ac - 201a - 201e 2026 2020 2021 - 2030 160 2039 15a 164 17d 179 - 2018 2019 201c 201d 2022 201'
        '3 2014 - 2122 161 203a 15b 165 17e 17a a0 2c7 2d8 141 a4 104 a6 a7 a8 a9 15e ab ac ad ae 17b b0 '
        'b1 2db 142 b4 b5 b6 b7 b8 105 15f bb 13d 2dd 13e 17c 154 c1 c2 102 c4 139 106 c7 10c c9 118 cb 1'
        '1a cd ce 10e 110 143 147 d3 d4 150 d6 d7 158 16e da 170 dc dd 162 df 155 e1 e2 103 e4 13a 107 e7'
        ' 10d e9 119 eb 11b ed ee 10f 111 144 148 f3 f4 151 f6 f7 159 16f fa 171 fc fd 163 2d9 '),
    'windows-1257': ('20ac - 201a - 201e 2026 2020 2021 - 2030 - 2039 - a8 2c7 b8 - 2018 2019 201c 201d 2022 2013 2014'
        ' - 2122 - 203a - af 2db - a0 - a2 a3 a4 - a6 a7 d8 a9 156 ab ac ad ae c6 b0 b1 b2 b3 b4 b5 b6 b7'
        ' f8 b9 157 bb bc bd be e6 104 12e 100 106 c4 c5 118 112 10c c9 179 116 122 136 12a 13b 160 143 1'
        '45 d3 14c d5 d6 d7 172 141 15a 16a dc 17b 17d df 105 12f 101 107 e4 e5 119 113 10d e9 17a 117 12'
        '3 137 12b 13c 161 144 146 f3 14d f5 f6 f7 173 142 15b 16b fc 17c 17e 2d9 '),
    'windows-1254': ('20ac - 201a 192 201e 2026 2020 2021 2c6 2030 160 2039 152 - - - - 2018 2019 201c 201d 2022 2013 '
        '2014 2dc 2122 161 203a 153 - - 178 a0 a1 a2 a3 a4 a5 a6 a7 a8 a9 aa ab ac ad ae af b0 b1 b2 b3 b'
        '4 b5 b6 b7 b8 b9 ba bb bc bd be bf c0 c1 c2 c3 c4 c5 c6 c7 c8 c9 ca cb cc cd ce cf 11e d1 d2 d3 '
        'd4 d5 d6 d7 d8 d9 da db dc 130 15e df e0 e1 e2 e3 e4 e5 e6 e7 e8 e9 ea eb ec ed ee ef 11f f1 f2 '
        'f3 f4 f5 f6 f7 f8 f9 fa fb fc 131 15f ff '),
    'windows-1251': ('402 403 201a 453 201e 2026 2020 2021 20ac 2030 409 2039 40a 40c 40b 40f 452 2018 2019 201c 201d '
        '2022 2013 2014 - 2122 459 203a 45a 45c 45b 45f a0 40e 45e 408 a4 490 a6 a7 401 a9 404 ab ac ad a'
        'e 407 b0 b1 406 456 491 b5 b6 b7 451 2116 454 bb 458 405 455 457 410 411 412 413 414 415 416 417'
        ' 418 419 41a 41b 41c 41d 41e 41f 420 421 422 423 424 425 426 427 428 429 42a 42b 42c 42d 42e 42f'
        ' 430 431 432 433 434 435 436 437 438 439 43a 43b 43c 43d 43e 43f 440 441 442 443 444 445 446 447'
        ' 448 449 44a 44b 44c 44d 44e 44f '),
    'koi8-r': ('2500 2502 250c 2510 2514 2518 251c 2524 252c 2534 253c 2580 2584 2588 258c 2590 2591 2592 2593 2'
        '320 25a0 2219 221a 2248 2264 2265 a0 2321 b0 b2 b7 f7 2550 2551 2552 451 2553 2554 2555 2556 255'
        '7 2558 2559 255a 255b 255c 255d 255e 255f 2560 2561 401 2562 2563 2564 2565 2566 2567 2568 2569 '
        '256a 256b 256c a9 44e 430 431 446 434 435 444 433 445 438 439 43a 43b 43c 43d 43e 43f 44f 440 44'
        '1 442 443 436 432 44c 44b 437 448 44d 449 447 44a 42e 410 411 426 414 415 424 413 425 418 419 41'
        'a 41b 41c 41d 41e 41f 42f 420 421 422 423 416 412 42c 42b 417 428 42d 429 427 42a '),
    'windows-1253': ('20ac - 201a 192 201e 2026 2020 2021 - 2030 - 2039 - - - - - 2018 2019 201c 201d 2022 2013 2014 -'
        ' 2122 - 203a - - - - a0 385 386 a3 a4 a5 a6 a7 a8 a9 - ab ac ad ae 2015 b0 b1 b2 b3 384 b5 b6 b7'
        ' 388 389 38a bb 38c bd 38e 38f 390 391 392 393 394 395 396 397 398 399 39a 39b 39c 39d 39e 39f 3'
        'a0 3a1 - 3a3 3a4 3a5 3a6 3a7 3a8 3a9 3aa 3ab 3ac 3ad 3ae 3af 3b0 3b1 3b2 3b3 3b4 3b5 3b6 3b7 3b8'
        ' 3b9 3ba 3bb 3bc 3bd 3be 3bf 3c0 3c1 3c2 3c3 3c4 3c5 3c6 3c7 3c8 3c9 3ca 3cb 3cc 3cd 3ce - '),
    'iso-8859-2': ('80 81 82 83 84 85 86 87 88 89 8a 8b 8c 8d 8e 8f 90 91 92 93 94 95 96 97 98 99 9a 9b 9c 9d 9e 9f '
        'a0 104 2d8 141 a4 13d 15a a7 a8 160 15e 164 179 ad 17d 17b b0 105 2db 142 b4 13e 15b 2c7 b8 161 '
        '15f 165 17a 2dd 17e 17c 154 c1 c2 102 c4 139 106 c7 10c c9 118 cb 11a cd ce 10e 110 143 147 d3 d'
        '4 150 d6 d7 158 16e da 170 dc dd 162 df 155 e1 e2 103 e4 13a 107 e7 10d e9 119 eb 11b ed ee 10f '
        '111 144 148 f3 f4 151 f6 f7 159 16f fa 171 fc fd 163 2d9 '),
    'iso-8859-5': ('80 81 82 83 84 85 86 87 88 89 8a 8b 8c 8d 8e 8f 90 91 92 93 94 95 96 97 98 99 9a 9b 9c 9d 9e 9f '
        'a0 401 402 403 404 405 406 407 408 409 40a 40b 40c ad 40e 40f 410 411 412 413 414 415 416 417 41'
        '8 419 41a 41b 41c 41d 41e 41f 420 421 422 423 424 425 426 427 428 429 42a 42b 42c 42d 42e 42f 43'
        '0 431 432 433 434 435 436 437 438 439 43a 43b 43c 43d 43e 43f 440 441 442 443 444 445 446 447 44'
        '8 449 44a 44b 44c 44d 44e 44f 2116 451 452 453 454 455 456 457 458 459 45a 45b 45c a7 45e 45f '),
    'iso-8859-7': ('80 81 82 83 84 85 86 87 88 89 8a 8b 8c 8d 8e 8f 90 91 92 93 94 95 96 97 98 99 9a 9b 9c 9d 9e 9f '
        'a0 2018 2019 a3 20ac 20af a6 a7 a8 a9 37a ab ac ad - 2015 b0 b1 b2 b3 384 385 386 b7 388 389 38a'
        ' bb 38c bd 38e 38f 390 391 392 393 394 395 396 397 398 399 39a 39b 39c 39d 39e 39f 3a0 3a1 - 3a3'
        ' 3a4 3a5 3a6 3a7 3a8 3a9 3aa 3ab 3ac 3ad 3ae 3af 3b0 3b1 3b2 3b3 3b4 3b5 3b6 3b7 3b8 3b9 3ba 3bb'
        ' 3bc 3bd 3be 3bf 3c0 3c1 3c2 3c3 3c4 3c5 3c6 3c7 3c8 3c9 3ca 3cb 3cc 3cd 3ce - '),
    'iso-8859-1': ('80 81 82 83 84 85 86 87 88 89 8a 8b 8c 8d 8e 8f 90 91 92 93 94 95 96 97 98 99 9a 9b 9c 9d 9e 9f '
        'a0 a1 a2 a3 a4 a5 a6 a7 a8 a9 aa ab ac ad ae af b0 b1 b2 b3 b4 b5 b6 b7 b8 b9 ba bb bc bd be bf '
        'c0 c1 c2 c3 c4 c5 c6 c7 c8 c9 ca cb cc cd ce cf d0 d1 d2 d3 d4 d5 d6 d7 d8 d9 da db dc dd de df '
        'e0 e1 e2 e3 e4 e5 e6 e7 e8 e9 ea eb ec ed ee ef f0 f1 f2 f3 f4 f5 f6 f7 f8 f9 fa fb fc fd fe ff '),
    'iso-8859-4': ('80 81 82 83 84 85 86 87 88 89 8a 8b 8c 8d 8e 8f 90 91 92 93 94 95 96 97 98 99 9a 9b 9c 9d 9e 9f '
        'a0 104 138 156 a4 128 13b a7 a8 160 112 122 166 ad 17d af b0 105 2db 157 b4 129 13c 2c7 b8 161 1'
        '13 123 167 14a 17e 14b 100 c1 c2 c3 c4 c5 c6 12e 10c c9 118 cb 116 cd ce 12a 110 145 14c 136 d4 '
        'd5 d6 d7 d8 172 da db dc 168 16a df 101 e1 e2 e3 e4 e5 e6 12f 10d e9 119 eb 117 ed ee 12b 111 14'
        '6 14d 137 f4 f5 f6 f7 f8 173 fa fb fc 169 16b 2d9 '),
    'iso-8859-9': ('80 81 82 83 84 85 86 87 88 89 8a 8b 8c 8d 8e 8f 90 91 92 93 94 95 96 97 98 99 9a 9b 9c 9d 9e 9f '
        'a0 a1 a2 a3 a4 a5 a6 a7 a8 a9 aa ab ac ad ae af b0 b1 b2 b3 b4 b5 b6 b7 b8 b9 ba bb bc bd be bf '
        'c0 c1 c2 c3 c4 c5 c6 c7 c8 c9 ca cb cc cd ce cf 11e d1 d2 d3 d4 d5 d6 d7 d8 d9 da db dc 130 15e '
        'df e0 e1 e2 e3 e4 e5 e6 e7 e8 e9 ea eb ec ed ee ef 11f f1 f2 f3 f4 f5 f6 f7 f8 f9 fa fb fc 131 1'
        '5f ff '),
    'iso-8859-3': ('80 81 82 83 84 85 86 87 88 89 8a 8b 8c 8d 8e 8f 90 91 92 93 94 95 96 97 98 99 9a 9b 9c 9d 9e 9f '
        'a0 126 2d8 a3 a4 - 124 a7 a8 130 15e 11e 134 ad - 17b b0 127 b2 b3 b4 b5 125 b7 b8 131 15f 11f 1'
        '35 bd - 17c c0 c1 c2 - c4 10a 108 c7 c8 c9 ca cb cc cd ce cf - d1 d2 d3 d4 120 d6 d7 11c d9 da d'
        'b dc 16c 15c df e0 e1 e2 - e4 10b 109 e7 e8 e9 ea eb ec ed ee ef - f1 f2 f3 f4 121 f6 f7 11d f9 '
        'fa fb fc 16d 15d 2d9 '),
    'iso-8859-6': ('80 81 82 83 84 85 86 87 88 89 8a 8b 8c 8d 8e 8f 90 91 92 93 94 95 96 97 98 99 9a 9b 9c 9d 9e 9f '
        'a0 - - - a4 - - - - - - - 60c ad - - - - - - - - - - - - - 61b - - - 61f - 621 622 623 624 625 6'
        '26 627 628 629 62a 62b 62c 62d 62e 62f 630 631 632 633 634 635 636 637 638 639 63a - - - - - 640'
        ' 641 642 643 644 645 646 647 648 649 64a 64b 64c 64d 64e 64f 650 651 652 - - - - - - - - - - - -'
        ' - '),
    'iso-8859-8': ('80 81 82 83 84 85 86 87 88 89 8a 8b 8c 8d 8e 8f 90 91 92 93 94 95 96 97 98 99 9a 9b 9c 9d 9e 9f '
        'a0 - a2 a3 a4 a5 a6 a7 a8 a9 d7 ab ac ad ae af b0 b1 b2 b3 b4 b5 b6 b7 b8 b9 f7 bb bc bd be - - '
        '- - - - - - - - - - - - - - - - - - - - - - - - - - - - - - 2017 5d0 5d1 5d2 5d3 5d4 5d5 5d6 5d7'
        ' 5d8 5d9 5da 5db 5dc 5dd 5de 5df 5e0 5e1 5e2 5e3 5e4 5e5 5e6 5e7 5e8 5e9 5ea - - 200e 200f - '),
}
TEXT_ALPHABETS = {
    'windows-1252': ('åäöé', 'æøåéèóòô', 'äöåšž', 'äõöüšž', 'äöüß', 'àâæçéèêëîïôœùûüÿ', 'áéíñóúü', 'àèéìíîòóùú', 'áâãàçéêíóôõú', 'áéëïóöü', 'áðéíóúýþæö', 'àçèéíïòóúü',),
    'windows-1250': ('áčďéěíňóřšťúůýž', 'áäčďéíĺľňóôŕšťúýž', 'ąćęłńóśźż', 'áéíóöőúüű', 'čšž', 'čćđšž', 'ăâîşţ',),
    'windows-1257': ('äõöüšž', 'āčēģīķļņšūž', 'ąčęėįšųūž',),
    'windows-1254': ('âçğıîöşûü',),
    'windows-1251': ('абвгдежзийклмнопрстуфхцчшщъыьэюяё', 'абвгґдеєжзиіїйклмнопрстуфхцчшщьюя', 'абвгдеёжзійклмнопрстуўфхцчшыьэюя', 'абвгдежзийклмнопрстуфхцчшщъьюя', 'абвгдђежзијклљмнњопрстћуфхцчџш', 'абвгдѓежзѕијклљмнњопрстќуфхцчџш',),
    'koi8-r': ('абвгдежзийклмнопрстуфхцчшщъыьэюяё', 'абвгґдеєжзиіїйклмнопрстуфхцчшщьюя', 'абвгдеёжзійклмнопрстуўфхцчшыьэюя', 'абвгдежзийклмнопрстуфхцчшщъьюя', 'абвгдђежзијклљмнњопрстћуфхцчџш', 'абвгдѓежзѕијклљмнњопрстќуфхцчџш',),
    'windows-1253': ('αβγδεζηθικλμνξοπρσςτυφχψωάέήίόύώϊϋΐΰ',),
    'iso-8859-2': ('áčďéěíňóřšťúůýž', 'áäčďéíĺľňóôŕšťúýž', 'ąćęłńóśźż', 'áéíóöőúüű', 'čšž', 'čćđšž', 'ăâîşţ',),
    'iso-8859-5': ('абвгдежзийклмнопрстуфхцчшщъыьэюяё', 'абвгґдеєжзиіїйклмнопрстуфхцчшщьюя', 'абвгдеёжзійклмнопрстуўфхцчшыьэюя', 'абвгдежзийклмнопрстуфхцчшщъьюя', 'абвгдђежзијклљмнњопрстћуфхцчџш', 'абвгдѓежзѕијклљмнњопрстќуфхцчџш',),
    'iso-8859-7': ('αβγδεζηθικλμνξοπρσςτυφχψωάέήίόύώϊϋΐΰ',),
}
TEXT_CHARS = (
    '80=x 81=x 82=x 83=x 84=x 85=x 86=x 87=x 88=x 89=x 8a=x 8b=x 8c=x 8d=x 8e=x 8f=x 90=x 91=x 92=x 93=x '
    '94=x 95=x 96=x 97=x 98=x 99=x 9a=x 9b=x 9c=x 9d=x 9e=x 9f=x a0=c a1=c a2=c a3=c a4=s a5=c a6=c a7=c '
    'a8=c a9=c aa=c ab=c ac=c ad=s ae=c af=c b0=c b1=c b2=c b3=c b4=c b5=c b6=s b7=c b8=c b9=c ba=c bb=c '
    'bc=c bd=c be=c bf=c c0=uLe0 c1=uLe1 c2=uLe2 c3=uLe3 c4=uLe4 c5=uLe5 c6=uLe6 c7=uLe7 c8=uLe8 c9=uLe9 '
    'ca=uLea cb=uLeb cc=uLec cd=uLed ce=uLee cf=uLef d0=uLf0 d1=uLf1 d2=uLf2 d3=uLf3 d4=uLf4 d5=uLf5 d6=u'
    'Lf6 d7=c d8=uLf8 d9=uLf9 da=uLfa db=uLfb dc=uLfc dd=uLfd de=uLfe df=lLdf e0=lLe0 e1=lLe1 e2=lLe2 e3='
    'lLe3 e4=lLe4 e5=lLe5 e6=lLe6 e7=lLe7 e8=lLe8 e9=lLe9 ea=lLea eb=lLeb ec=lLec ed=lLed ee=lLee ef=lLef'
    ' f0=lLf0 f1=lLf1 f2=lLf2 f3=lLf3 f4=lLf4 f5=lLf5 f6=lLf6 f7=c f8=lLf8 f9=lLf9 fa=lLfa fb=lLfb fc=lLf'
    'c fd=lLfd fe=lLfe ff=lLff 100=uL101 101=lL101 102=uL103 103=lL103 104=uL105 105=lL105 106=uL107 107='
    'lL107 108=uL109 109=lL109 10a=uL10b 10b=lL10b 10c=uL10d 10d=lL10d 10e=uL10f 10f=lL10f 110=uL111 111='
    'lL111 112=uL113 113=lL113 116=uL117 117=lL117 118=uL119 119=lL119 11a=uL11b 11b=lL11b 11c=uL11d 11d='
    'lL11d 11e=uL11f 11f=lL11f 120=uL121 121=lL121 122=uL123 123=lL123 124=uL125 125=lL125 126=uL127 127='
    'lL127 128=uL129 129=lL129 12a=uL12b 12b=lL12b 12e=uL12f 12f=lL12f 130=uL130 131=lL131 134=uL135 135='
    'lL135 136=uL137 137=lL137 138=lL138 139=uL13a 13a=lL13a 13b=uL13c 13c=lL13c 13d=uL13e 13e=lL13e 141='
    'uL142 142=lL142 143=uL144 144=lL144 145=uL146 146=lL146 147=uL148 148=lL148 14a=uL14b 14b=lL14b 14c='
    'uL14d 14d=lL14d 150=uL151 151=lL151 152=uL153 153=lL153 154=uL155 155=lL155 156=uL157 157=lL157 158='
    'uL159 159=lL159 15a=uL15b 15b=lL15b 15c=uL15d 15d=lL15d 15e=uL15f 15f=lL15f 160=uL161 161=lL161 162='
    'uL163 163=lL163 164=uL165 165=lL165 166=uL167 167=lL167 168=uL169 169=lL169 16a=uL16b 16b=lL16b 16c='
    'uL16d 16d=lL16d 16e=uL16f 16f=lL16f 170=uL171 171=lL171 172=uL173 173=lL173 178=uLff 179=uL17a 17a=l'
    'L17a 17b=uL17c 17c=lL17c 17d=uL17e 17e=lL17e 192=lL192 2c6=oO2c6 2c7=oO2c7 2d8=s 2d9=s 2db=s 2dc=s 2'
    'dd=s 37a=oG37a 384=s 385=s 386=uG3ac 388=uG3ad 389=uG3ae 38a=uG3af 38c=uG3cc 38e=uG3cd 38f=uG3ce 390'
    '=lG390 391=uG3b1 392=uG3b2 393=uG3b3 394=uG3b4 395=uG3b5 396=uG3b6 397=uG3b7 398=uG3b8 399=uG3b9 39a'
    '=uG3ba 39b=uG3bb 39c=uG3bc 39d=uG3bd 39e=uG3be 39f=uG3bf 3a0=uG3c0 3a1=uG3c1 3a3=uG3c3 3a4=uG3c4 3a5'
    '=uG3c5 3a6=uG3c6 3a7=uG3c7 3a8=uG3c8 3a9=uG3c9 3aa=uG3ca 3ab=uG3cb 3ac=lG3ac 3ad=lG3ad 3ae=lG3ae 3af'
    '=lG3af 3b0=lG3b0 3b1=lG3b1 3b2=lG3b2 3b3=lG3b3 3b4=lG3b4 3b5=lG3b5 3b6=lG3b6 3b7=lG3b7 3b8=lG3b8 3b9'
    '=lG3b9 3ba=lG3ba 3bb=lG3bb 3bc=lG3bc 3bd=lG3bd 3be=lG3be 3bf=lG3bf 3c0=lG3c0 3c1=lG3c1 3c2=lG3c2 3c3'
    '=lG3c3 3c4=lG3c4 3c5=lG3c5 3c6=lG3c6 3c7=lG3c7 3c8=lG3c8 3c9=lG3c9 3ca=lG3ca 3cb=lG3cb 3cc=lG3cc 3cd'
    '=lG3cd 3ce=lG3ce 401=uC451 402=uC452 403=uC453 404=uC454 405=uC455 406=uC456 407=uC457 408=uC458 409'
    '=uC459 40a=uC45a 40b=uC45b 40c=uC45c 40e=uC45e 40f=uC45f 410=uC430 411=uC431 412=uC432 413=uC433 414'
    '=uC434 415=uC435 416=uC436 417=uC437 418=uC438 419=uC439 41a=uC43a 41b=uC43b 41c=uC43c 41d=uC43d 41e'
    '=uC43e 41f=uC43f 420=uC440 421=uC441 422=uC442 423=uC443 424=uC444 425=uC445 426=uC446 427=uC447 428'
    '=uC448 429=uC449 42a=uC44a 42b=uC44b 42c=uC44c 42d=uC44d 42e=uC44e 42f=uC44f 430=lC430 431=lC431 432'
    '=lC432 433=lC433 434=lC434 435=lC435 436=lC436 437=lC437 438=lC438 439=lC439 43a=lC43a 43b=lC43b 43c'
    '=lC43c 43d=lC43d 43e=lC43e 43f=lC43f 440=lC440 441=lC441 442=lC442 443=lC443 444=lC444 445=lC445 446'
    '=lC446 447=lC447 448=lC448 449=lC449 44a=lC44a 44b=lC44b 44c=lC44c 44d=lC44d 44e=lC44e 44f=lC44f 451'
    '=lC451 452=lC452 453=lC453 454=lC454 455=lC455 456=lC456 457=lC457 458=lC458 459=lC459 45a=lC45a 45b'
    '=lC45b 45c=lC45c 45e=lC45e 45f=lC45f 490=uC491 491=lC491 5d0=oO5d0 5d1=oO5d1 5d2=oO5d2 5d3=oO5d3 5d4'
    '=oO5d4 5d5=oO5d5 5d6=oO5d6 5d7=oO5d7 5d8=oO5d8 5d9=oO5d9 5da=oO5da 5db=oO5db 5dc=oO5dc 5dd=oO5dd 5de'
    '=oO5de 5df=oO5df 5e0=oO5e0 5e1=oO5e1 5e2=oO5e2 5e3=oO5e3 5e4=oO5e4 5e5=oO5e5 5e6=oO5e6 5e7=oO5e7 5e8'
    '=oO5e8 5e9=oO5e9 5ea=oO5ea 60c=s 61b=s 61f=s 621=oO621 622=oO622 623=oO623 624=oO624 625=oO625 626=o'
    'O626 627=oO627 628=oO628 629=oO629 62a=oO62a 62b=oO62b 62c=oO62c 62d=oO62d 62e=oO62e 62f=oO62f 630=o'
    'O630 631=oO631 632=oO632 633=oO633 634=oO634 635=oO635 636=oO636 637=oO637 638=oO638 639=oO639 63a=o'
    'O63a 640=oO640 641=oO641 642=oO642 643=oO643 644=oO644 645=oO645 646=oO646 647=oO647 648=oO648 649=o'
    'O649 64a=oO64a 64b=s 64c=s 64d=s 64e=s 64f=s 650=s 651=s 652=s 200e=s 200f=s 2013=c 2014=c 2015=s 20'
    '17=s 2018=c 2019=c 201a=c 201c=c 201d=c 201e=c 2020=s 2021=s 2022=c 2026=c 2030=c 2039=c 203a=c 20ac'
    '=c 20af=s 2116=s 2122=c 2219=s 221a=s 2248=s 2264=s 2265=s 2320=s 2321=s 2500=s 2502=s 250c=s 2510=s'
    ' 2514=s 2518=s 251c=s 2524=s 252c=s 2534=s 253c=s 2550=s 2551=s 2552=s 2553=s 2554=s 2555=s 2556=s 2'
    '557=s 2558=s 2559=s 255a=s 255b=s 255c=s 255d=s 255e=s 255f=s 2560=s 2561=s 2562=s 2563=s 2564=s 256'
    '5=s 2566=s 2567=s 2568=s 2569=s 256a=s 256b=s 256c=s 2580=s 2584=s 2588=s 258c=s 2590=s 2591=s 2592='
    's 2593=s 25a0=s '
)
NFC_DECOMPOSITIONS = (
    'c0:41,300+ c1:41,301+ c2:41,302+ c3:41,303+ c4:41,308+ c5:41,30a+ c7:43,327+ c8:45,300+ c9:45,301+ c'
    'a:45,302+ cb:45,308+ cc:49,300+ cd:49,301+ ce:49,302+ cf:49,308+ d1:4e,303+ d2:4f,300+ d3:4f,301+ d4'
    ':4f,302+ d5:4f,303+ d6:4f,308+ d9:55,300+ da:55,301+ db:55,302+ dc:55,308+ dd:59,301+ e0:61,300+ e1:'
    '61,301+ e2:61,302+ e3:61,303+ e4:61,308+ e5:61,30a+ e7:63,327+ e8:65,300+ e9:65,301+ ea:65,302+ eb:6'
    '5,308+ ec:69,300+ ed:69,301+ ee:69,302+ ef:69,308+ f1:6e,303+ f2:6f,300+ f3:6f,301+ f4:6f,302+ f5:6f'
    ',303+ f6:6f,308+ f9:75,300+ fa:75,301+ fb:75,302+ fc:75,308+ fd:79,301+ ff:79,308+ 100:41,304+ 101:6'
    '1,304+ 102:41,306+ 103:61,306+ 104:41,328+ 105:61,328+ 106:43,301+ 107:63,301+ 108:43,302+ 109:63,30'
    '2+ 10a:43,307+ 10b:63,307+ 10c:43,30c+ 10d:63,30c+ 10e:44,30c+ 10f:64,30c+ 112:45,304+ 113:65,304+ 1'
    '14:45,306+ 115:65,306+ 116:45,307+ 117:65,307+ 118:45,328+ 119:65,328+ 11a:45,30c+ 11b:65,30c+ 11c:4'
    '7,302+ 11d:67,302+ 11e:47,306+ 11f:67,306+ 120:47,307+ 121:67,307+ 122:47,327+ 123:67,327+ 124:48,30'
    '2+ 125:68,302+ 128:49,303+ 129:69,303+ 12a:49,304+ 12b:69,304+ 12c:49,306+ 12d:69,306+ 12e:49,328+ 1'
    '2f:69,328+ 130:49,307+ 134:4a,302+ 135:6a,302+ 136:4b,327+ 137:6b,327+ 139:4c,301+ 13a:6c,301+ 13b:4'
    'c,327+ 13c:6c,327+ 13d:4c,30c+ 13e:6c,30c+ 143:4e,301+ 144:6e,301+ 145:4e,327+ 146:6e,327+ 147:4e,30'
    'c+ 148:6e,30c+ 14c:4f,304+ 14d:6f,304+ 14e:4f,306+ 14f:6f,306+ 150:4f,30b+ 151:6f,30b+ 154:52,301+ 1'
    '55:72,301+ 156:52,327+ 157:72,327+ 158:52,30c+ 159:72,30c+ 15a:53,301+ 15b:73,301+ 15c:53,302+ 15d:7'
    '3,302+ 15e:53,327+ 15f:73,327+ 160:53,30c+ 161:73,30c+ 162:54,327+ 163:74,327+ 164:54,30c+ 165:74,30'
    'c+ 168:55,303+ 169:75,303+ 16a:55,304+ 16b:75,304+ 16c:55,306+ 16d:75,306+ 16e:55,30a+ 16f:75,30a+ 1'
    '70:55,30b+ 171:75,30b+ 172:55,328+ 173:75,328+ 174:57,302+ 175:77,302+ 176:59,302+ 177:79,302+ 178:5'
    '9,308+ 179:5a,301+ 17a:7a,301+ 17b:5a,307+ 17c:7a,307+ 17d:5a,30c+ 17e:7a,30c+ 1a0:4f,31b+ 1a1:6f,31'
    'b+ 1af:55,31b+ 1b0:75,31b+ 1cd:41,30c+ 1ce:61,30c+ 1cf:49,30c+ 1d0:69,30c+ 1d1:4f,30c+ 1d2:6f,30c+ 1'
    'd3:55,30c+ 1d4:75,30c+ 1d5:dc,304+ 1d6:fc,304+ 1d7:dc,301+ 1d8:fc,301+ 1d9:dc,30c+ 1da:fc,30c+ 1db:d'
    'c,300+ 1dc:fc,300+ 1de:c4,304+ 1df:e4,304+ 1e0:226,304+ 1e1:227,304+ 1e2:c6,304+ 1e3:e6,304+ 1e6:47,'
    '30c+ 1e7:67,30c+ 1e8:4b,30c+ 1e9:6b,30c+ 1ea:4f,328+ 1eb:6f,328+ 1ec:1ea,304+ 1ed:1eb,304+ 1ee:1b7,3'
    '0c+ 1ef:292,30c+ 1f0:6a,30c+ 1f4:47,301+ 1f5:67,301+ 1f8:4e,300+ 1f9:6e,300+ 1fa:c5,301+ 1fb:e5,301+'
    ' 1fc:c6,301+ 1fd:e6,301+ 1fe:d8,301+ 1ff:f8,301+ 200:41,30f+ 201:61,30f+ 202:41,311+ 203:61,311+ 204'
    ':45,30f+ 205:65,30f+ 206:45,311+ 207:65,311+ 208:49,30f+ 209:69,30f+ 20a:49,311+ 20b:69,311+ 20c:4f,'
    '30f+ 20d:6f,30f+ 20e:4f,311+ 20f:6f,311+ 210:52,30f+ 211:72,30f+ 212:52,311+ 213:72,311+ 214:55,30f+'
    ' 215:75,30f+ 216:55,311+ 217:75,311+ 218:53,326+ 219:73,326+ 21a:54,326+ 21b:74,326+ 21e:48,30c+ 21f'
    ':68,30c+ 226:41,307+ 227:61,307+ 228:45,327+ 229:65,327+ 22a:d6,304+ 22b:f6,304+ 22c:d5,304+ 22d:f5,'
    '304+ 22e:4f,307+ 22f:6f,307+ 230:22e,304+ 231:22f,304+ 232:59,304+ 233:79,304+ 340:300 341:301 343:3'
    '13 344:308,301 374:2b9 37e:3b 385:a8,301+ 386:391,301+ 387:b7 388:395,301+ 389:397,301+ 38a:399,301+'
    ' 38c:39f,301+ 38e:3a5,301+ 38f:3a9,301+ 390:3ca,301+ 3aa:399,308+ 3ab:3a5,308+ 3ac:3b1,301+ 3ad:3b5,'
    '301+ 3ae:3b7,301+ 3af:3b9,301+ 3b0:3cb,301+ 3ca:3b9,308+ 3cb:3c5,308+ 3cc:3bf,301+ 3cd:3c5,301+ 3ce:'
    '3c9,301+ 3d3:3d2,301+ 3d4:3d2,308+ 400:415,300+ 401:415,308+ 403:413,301+ 407:406,308+ 40c:41a,301+ '
    '40d:418,300+ 40e:423,306+ 419:418,306+ 439:438,306+ 450:435,300+ 451:435,308+ 453:433,301+ 457:456,3'
    '08+ 45c:43a,301+ 45d:438,300+ 45e:443,306+ 476:474,30f+ 477:475,30f+ 4c1:416,306+ 4c2:436,306+ 4d0:4'
    '10,306+ 4d1:430,306+ 4d2:410,308+ 4d3:430,308+ 4d6:415,306+ 4d7:435,306+ 4da:4d8,308+ 4db:4d9,308+ 4'
    'dc:416,308+ 4dd:436,308+ 4de:417,308+ 4df:437,308+ 4e2:418,304+ 4e3:438,304+ 4e4:418,308+ 4e5:438,30'
    '8+ 4e6:41e,308+ 4e7:43e,308+ 4ea:4e8,308+ 4eb:4e9,308+ 4ec:42d,308+ 4ed:44d,308+ 4ee:423,304+ 4ef:44'
    '3,304+ 4f0:423,308+ 4f1:443,308+ 4f2:423,30b+ 4f3:443,30b+ 4f4:427,308+ 4f5:447,308+ 4f8:42b,308+ 4f'
    '9:44b,308+ 622:627,653+ 623:627,654+ 624:648,654+ 625:627,655+ 626:64a,654+ 6c0:6d5,654+ 6c2:6c1,654'
    '+ 6d3:6d2,654+ 929:928,93c+ 931:930,93c+ 934:933,93c+ 958:915,93c 959:916,93c 95a:917,93c 95b:91c,93'
    'c 95c:921,93c 95d:922,93c 95e:92b,93c 95f:92f,93c 9cb:9c7,9be+ 9cc:9c7,9d7+ 9dc:9a1,9bc 9dd:9a2,9bc '
    '9df:9af,9bc a33:a32,a3c a36:a38,a3c a59:a16,a3c a5a:a17,a3c a5b:a1c,a3c a5e:a2b,a3c b48:b47,b56+ b4b'
    ':b47,b3e+ b4c:b47,b57+ b5c:b21,b3c b5d:b22,b3c b94:b92,bd7+ bca:bc6,bbe+ bcb:bc7,bbe+ bcc:bc6,bd7+ c'
    '48:c46,c56+ cc0:cbf,cd5+ cc7:cc6,cd5+ cc8:cc6,cd6+ cca:cc6,cc2+ ccb:cca,cd5+ d4a:d46,d3e+ d4b:d47,d3'
    'e+ d4c:d46,d57+ dda:dd9,dca+ ddc:dd9,dcf+ ddd:ddc,dca+ dde:dd9,ddf+ f43:f42,fb7 f4d:f4c,fb7 f52:f51,'
    'fb7 f57:f56,fb7 f5c:f5b,fb7 f69:f40,fb5 f73:f71,f72 f75:f71,f74 f76:fb2,f80 f78:fb3,f80 f81:f71,f80 '
    'f93:f92,fb7 f9d:f9c,fb7 fa2:fa1,fb7 fa7:fa6,fb7 fac:fab,fb7 fb9:f90,fb5 1026:1025,102e+ 1b06:1b05,1b'
    '35+ 1b08:1b07,1b35+ 1b0a:1b09,1b35+ 1b0c:1b0b,1b35+ 1b0e:1b0d,1b35+ 1b12:1b11,1b35+ 1b3b:1b3a,1b35+ '
    '1b3d:1b3c,1b35+ 1b40:1b3e,1b35+ 1b41:1b3f,1b35+ 1b43:1b42,1b35+ 1e00:41,325+ 1e01:61,325+ 1e02:42,30'
    '7+ 1e03:62,307+ 1e04:42,323+ 1e05:62,323+ 1e06:42,331+ 1e07:62,331+ 1e08:c7,301+ 1e09:e7,301+ 1e0a:4'
    '4,307+ 1e0b:64,307+ 1e0c:44,323+ 1e0d:64,323+ 1e0e:44,331+ 1e0f:64,331+ 1e10:44,327+ 1e11:64,327+ 1e'
    '12:44,32d+ 1e13:64,32d+ 1e14:112,300+ 1e15:113,300+ 1e16:112,301+ 1e17:113,301+ 1e18:45,32d+ 1e19:65'
    ',32d+ 1e1a:45,330+ 1e1b:65,330+ 1e1c:228,306+ 1e1d:229,306+ 1e1e:46,307+ 1e1f:66,307+ 1e20:47,304+ 1'
    'e21:67,304+ 1e22:48,307+ 1e23:68,307+ 1e24:48,323+ 1e25:68,323+ 1e26:48,308+ 1e27:68,308+ 1e28:48,32'
    '7+ 1e29:68,327+ 1e2a:48,32e+ 1e2b:68,32e+ 1e2c:49,330+ 1e2d:69,330+ 1e2e:cf,301+ 1e2f:ef,301+ 1e30:4'
    'b,301+ 1e31:6b,301+ 1e32:4b,323+ 1e33:6b,323+ 1e34:4b,331+ 1e35:6b,331+ 1e36:4c,323+ 1e37:6c,323+ 1e'
    '38:1e36,304+ 1e39:1e37,304+ 1e3a:4c,331+ 1e3b:6c,331+ 1e3c:4c,32d+ 1e3d:6c,32d+ 1e3e:4d,301+ 1e3f:6d'
    ',301+ 1e40:4d,307+ 1e41:6d,307+ 1e42:4d,323+ 1e43:6d,323+ 1e44:4e,307+ 1e45:6e,307+ 1e46:4e,323+ 1e4'
    '7:6e,323+ 1e48:4e,331+ 1e49:6e,331+ 1e4a:4e,32d+ 1e4b:6e,32d+ 1e4c:d5,301+ 1e4d:f5,301+ 1e4e:d5,308+'
    ' 1e4f:f5,308+ 1e50:14c,300+ 1e51:14d,300+ 1e52:14c,301+ 1e53:14d,301+ 1e54:50,301+ 1e55:70,301+ 1e56'
    ':50,307+ 1e57:70,307+ 1e58:52,307+ 1e59:72,307+ 1e5a:52,323+ 1e5b:72,323+ 1e5c:1e5a,304+ 1e5d:1e5b,3'
    '04+ 1e5e:52,331+ 1e5f:72,331+ 1e60:53,307+ 1e61:73,307+ 1e62:53,323+ 1e63:73,323+ 1e64:15a,307+ 1e65'
    ':15b,307+ 1e66:160,307+ 1e67:161,307+ 1e68:1e62,307+ 1e69:1e63,307+ 1e6a:54,307+ 1e6b:74,307+ 1e6c:5'
    '4,323+ 1e6d:74,323+ 1e6e:54,331+ 1e6f:74,331+ 1e70:54,32d+ 1e71:74,32d+ 1e72:55,324+ 1e73:75,324+ 1e'
    '74:55,330+ 1e75:75,330+ 1e76:55,32d+ 1e77:75,32d+ 1e78:168,301+ 1e79:169,301+ 1e7a:16a,308+ 1e7b:16b'
    ',308+ 1e7c:56,303+ 1e7d:76,303+ 1e7e:56,323+ 1e7f:76,323+ 1e80:57,300+ 1e81:77,300+ 1e82:57,301+ 1e8'
    '3:77,301+ 1e84:57,308+ 1e85:77,308+ 1e86:57,307+ 1e87:77,307+ 1e88:57,323+ 1e89:77,323+ 1e8a:58,307+'
    ' 1e8b:78,307+ 1e8c:58,308+ 1e8d:78,308+ 1e8e:59,307+ 1e8f:79,307+ 1e90:5a,302+ 1e91:7a,302+ 1e92:5a,'
    '323+ 1e93:7a,323+ 1e94:5a,331+ 1e95:7a,331+ 1e96:68,331+ 1e97:74,308+ 1e98:77,30a+ 1e99:79,30a+ 1e9b'
    ':17f,307+ 1ea0:41,323+ 1ea1:61,323+ 1ea2:41,309+ 1ea3:61,309+ 1ea4:c2,301+ 1ea5:e2,301+ 1ea6:c2,300+'
    ' 1ea7:e2,300+ 1ea8:c2,309+ 1ea9:e2,309+ 1eaa:c2,303+ 1eab:e2,303+ 1eac:1ea0,302+ 1ead:1ea1,302+ 1eae'
    ':102,301+ 1eaf:103,301+ 1eb0:102,300+ 1eb1:103,300+ 1eb2:102,309+ 1eb3:103,309+ 1eb4:102,303+ 1eb5:1'
    '03,303+ 1eb6:1ea0,306+ 1eb7:1ea1,306+ 1eb8:45,323+ 1eb9:65,323+ 1eba:45,309+ 1ebb:65,309+ 1ebc:45,30'
    '3+ 1ebd:65,303+ 1ebe:ca,301+ 1ebf:ea,301+ 1ec0:ca,300+ 1ec1:ea,300+ 1ec2:ca,309+ 1ec3:ea,309+ 1ec4:c'
    'a,303+ 1ec5:ea,303+ 1ec6:1eb8,302+ 1ec7:1eb9,302+ 1ec8:49,309+ 1ec9:69,309+ 1eca:49,323+ 1ecb:69,323'
    '+ 1ecc:4f,323+ 1ecd:6f,323+ 1ece:4f,309+ 1ecf:6f,309+ 1ed0:d4,301+ 1ed1:f4,301+ 1ed2:d4,300+ 1ed3:f4'
    ',300+ 1ed4:d4,309+ 1ed5:f4,309+ 1ed6:d4,303+ 1ed7:f4,303+ 1ed8:1ecc,302+ 1ed9:1ecd,302+ 1eda:1a0,301'
    '+ 1edb:1a1,301+ 1edc:1a0,300+ 1edd:1a1,300+ 1ede:1a0,309+ 1edf:1a1,309+ 1ee0:1a0,303+ 1ee1:1a1,303+ '
    '1ee2:1a0,323+ 1ee3:1a1,323+ 1ee4:55,323+ 1ee5:75,323+ 1ee6:55,309+ 1ee7:75,309+ 1ee8:1af,301+ 1ee9:1'
    'b0,301+ 1eea:1af,300+ 1eeb:1b0,300+ 1eec:1af,309+ 1eed:1b0,309+ 1eee:1af,303+ 1eef:1b0,303+ 1ef0:1af'
    ',323+ 1ef1:1b0,323+ 1ef2:59,300+ 1ef3:79,300+ 1ef4:59,323+ 1ef5:79,323+ 1ef6:59,309+ 1ef7:79,309+ 1e'
    'f8:59,303+ 1ef9:79,303+ 1f00:3b1,313+ 1f01:3b1,314+ 1f02:1f00,300+ 1f03:1f01,300+ 1f04:1f00,301+ 1f0'
    '5:1f01,301+ 1f06:1f00,342+ 1f07:1f01,342+ 1f08:391,313+ 1f09:391,314+ 1f0a:1f08,300+ 1f0b:1f09,300+ '
    '1f0c:1f08,301+ 1f0d:1f09,301+ 1f0e:1f08,342+ 1f0f:1f09,342+ 1f10:3b5,313+ 1f11:3b5,314+ 1f12:1f10,30'
    '0+ 1f13:1f11,300+ 1f14:1f10,301+ 1f15:1f11,301+ 1f18:395,313+ 1f19:395,314+ 1f1a:1f18,300+ 1f1b:1f19'
    ',300+ 1f1c:1f18,301+ 1f1d:1f19,301+ 1f20:3b7,313+ 1f21:3b7,314+ 1f22:1f20,300+ 1f23:1f21,300+ 1f24:1'
    'f20,301+ 1f25:1f21,301+ 1f26:1f20,342+ 1f27:1f21,342+ 1f28:397,313+ 1f29:397,314+ 1f2a:1f28,300+ 1f2'
    'b:1f29,300+ 1f2c:1f28,301+ 1f2d:1f29,301+ 1f2e:1f28,342+ 1f2f:1f29,342+ 1f30:3b9,313+ 1f31:3b9,314+ '
    '1f32:1f30,300+ 1f33:1f31,300+ 1f34:1f30,301+ 1f35:1f31,301+ 1f36:1f30,342+ 1f37:1f31,342+ 1f38:399,3'
    '13+ 1f39:399,314+ 1f3a:1f38,300+ 1f3b:1f39,300+ 1f3c:1f38,301+ 1f3d:1f39,301+ 1f3e:1f38,342+ 1f3f:1f'
    '39,342+ 1f40:3bf,313+ 1f41:3bf,314+ 1f42:1f40,300+ 1f43:1f41,300+ 1f44:1f40,301+ 1f45:1f41,301+ 1f48'
    ':39f,313+ 1f49:39f,314+ 1f4a:1f48,300+ 1f4b:1f49,300+ 1f4c:1f48,301+ 1f4d:1f49,301+ 1f50:3c5,313+ 1f'
    '51:3c5,314+ 1f52:1f50,300+ 1f53:1f51,300+ 1f54:1f50,301+ 1f55:1f51,301+ 1f56:1f50,342+ 1f57:1f51,342'
    '+ 1f59:3a5,314+ 1f5b:1f59,300+ 1f5d:1f59,301+ 1f5f:1f59,342+ 1f60:3c9,313+ 1f61:3c9,314+ 1f62:1f60,3'
    '00+ 1f63:1f61,300+ 1f64:1f60,301+ 1f65:1f61,301+ 1f66:1f60,342+ 1f67:1f61,342+ 1f68:3a9,313+ 1f69:3a'
    '9,314+ 1f6a:1f68,300+ 1f6b:1f69,300+ 1f6c:1f68,301+ 1f6d:1f69,301+ 1f6e:1f68,342+ 1f6f:1f69,342+ 1f7'
    '0:3b1,300+ 1f71:3ac 1f72:3b5,300+ 1f73:3ad 1f74:3b7,300+ 1f75:3ae 1f76:3b9,300+ 1f77:3af 1f78:3bf,30'
    '0+ 1f79:3cc 1f7a:3c5,300+ 1f7b:3cd 1f7c:3c9,300+ 1f7d:3ce 1f80:1f00,345+ 1f81:1f01,345+ 1f82:1f02,34'
    '5+ 1f83:1f03,345+ 1f84:1f04,345+ 1f85:1f05,345+ 1f86:1f06,345+ 1f87:1f07,345+ 1f88:1f08,345+ 1f89:1f'
    '09,345+ 1f8a:1f0a,345+ 1f8b:1f0b,345+ 1f8c:1f0c,345+ 1f8d:1f0d,345+ 1f8e:1f0e,345+ 1f8f:1f0f,345+ 1f'
    '90:1f20,345+ 1f91:1f21,345+ 1f92:1f22,345+ 1f93:1f23,345+ 1f94:1f24,345+ 1f95:1f25,345+ 1f96:1f26,34'
    '5+ 1f97:1f27,345+ 1f98:1f28,345+ 1f99:1f29,345+ 1f9a:1f2a,345+ 1f9b:1f2b,345+ 1f9c:1f2c,345+ 1f9d:1f'
    '2d,345+ 1f9e:1f2e,345+ 1f9f:1f2f,345+ 1fa0:1f60,345+ 1fa1:1f61,345+ 1fa2:1f62,345+ 1fa3:1f63,345+ 1f'
    'a4:1f64,345+ 1fa5:1f65,345+ 1fa6:1f66,345+ 1fa7:1f67,345+ 1fa8:1f68,345+ 1fa9:1f69,345+ 1faa:1f6a,34'
    '5+ 1fab:1f6b,345+ 1fac:1f6c,345+ 1fad:1f6d,345+ 1fae:1f6e,345+ 1faf:1f6f,345+ 1fb0:3b1,306+ 1fb1:3b1'
    ',304+ 1fb2:1f70,345+ 1fb3:3b1,345+ 1fb4:3ac,345+ 1fb6:3b1,342+ 1fb7:1fb6,345+ 1fb8:391,306+ 1fb9:391'
    ',304+ 1fba:391,300+ 1fbb:386 1fbc:391,345+ 1fbe:3b9 1fc1:a8,342+ 1fc2:1f74,345+ 1fc3:3b7,345+ 1fc4:3'
    'ae,345+ 1fc6:3b7,342+ 1fc7:1fc6,345+ 1fc8:395,300+ 1fc9:388 1fca:397,300+ 1fcb:389 1fcc:397,345+ 1fc'
    'd:1fbf,300+ 1fce:1fbf,301+ 1fcf:1fbf,342+ 1fd0:3b9,306+ 1fd1:3b9,304+ 1fd2:3ca,300+ 1fd3:390 1fd6:3b'
    '9,342+ 1fd7:3ca,342+ 1fd8:399,306+ 1fd9:399,304+ 1fda:399,300+ 1fdb:38a 1fdd:1ffe,300+ 1fde:1ffe,301'
    '+ 1fdf:1ffe,342+ 1fe0:3c5,306+ 1fe1:3c5,304+ 1fe2:3cb,300+ 1fe3:3b0 1fe4:3c1,313+ 1fe5:3c1,314+ 1fe6'
    ':3c5,342+ 1fe7:3cb,342+ 1fe8:3a5,306+ 1fe9:3a5,304+ 1fea:3a5,300+ 1feb:38e 1fec:3a1,314+ 1fed:a8,300'
    '+ 1fee:385 1fef:60 1ff2:1f7c,345+ 1ff3:3c9,345+ 1ff4:3ce,345+ 1ff6:3c9,342+ 1ff7:1ff6,345+ 1ff8:39f,'
    '300+ 1ff9:38c 1ffa:3a9,300+ 1ffb:38f 1ffc:3a9,345+ 1ffd:b4 2000:2002 2001:2003 2126:3a9 212a:4b 212b'
    ':c5 219a:2190,338+ 219b:2192,338+ 21ae:2194,338+ 21cd:21d0,338+ 21ce:21d4,338+ 21cf:21d2,338+ 2204:2'
    '203,338+ 2209:2208,338+ 220c:220b,338+ 2224:2223,338+ 2226:2225,338+ 2241:223c,338+ 2244:2243,338+ 2'
    '247:2245,338+ 2249:2248,338+ 2260:3d,338+ 2262:2261,338+ 226d:224d,338+ 226e:3c,338+ 226f:3e,338+ 22'
    '70:2264,338+ 2271:2265,338+ 2274:2272,338+ 2275:2273,338+ 2278:2276,338+ 2279:2277,338+ 2280:227a,33'
    '8+ 2281:227b,338+ 2284:2282,338+ 2285:2283,338+ 2288:2286,338+ 2289:2287,338+ 22ac:22a2,338+ 22ad:22'
    'a8,338+ 22ae:22a9,338+ 22af:22ab,338+ 22e0:227c,338+ 22e1:227d,338+ 22e2:2291,338+ 22e3:2292,338+ 22'
    'ea:22b2,338+ 22eb:22b3,338+ 22ec:22b4,338+ 22ed:22b5,338+ 2329:3008 232a:3009 2adc:2add,338 304c:304'
    'b,3099+ 304e:304d,3099+ 3050:304f,3099+ 3052:3051,3099+ 3054:3053,3099+ 3056:3055,3099+ 3058:3057,30'
    '99+ 305a:3059,3099+ 305c:305b,3099+ 305e:305d,3099+ 3060:305f,3099+ 3062:3061,3099+ 3065:3064,3099+ '
    '3067:3066,3099+ 3069:3068,3099+ 3070:306f,3099+ 3071:306f,309a+ 3073:3072,3099+ 3074:3072,309a+ 3076'
    ':3075,3099+ 3077:3075,309a+ 3079:3078,3099+ 307a:3078,309a+ 307c:307b,3099+ 307d:307b,309a+ 3094:304'
    '6,3099+ 309e:309d,3099+ 30ac:30ab,3099+ 30ae:30ad,3099+ 30b0:30af,3099+ 30b2:30b1,3099+ 30b4:30b3,30'
    '99+ 30b6:30b5,3099+ 30b8:30b7,3099+ 30ba:30b9,3099+ 30bc:30bb,3099+ 30be:30bd,3099+ 30c0:30bf,3099+ '
    '30c2:30c1,3099+ 30c5:30c4,3099+ 30c7:30c6,3099+ 30c9:30c8,3099+ 30d0:30cf,3099+ 30d1:30cf,309a+ 30d3'
    ':30d2,3099+ 30d4:30d2,309a+ 30d6:30d5,3099+ 30d7:30d5,309a+ 30d9:30d8,3099+ 30da:30d8,309a+ 30dc:30d'
    'b,3099+ 30dd:30db,309a+ 30f4:30a6,3099+ 30f7:30ef,3099+ 30f8:30f0,3099+ 30f9:30f1,3099+ 30fa:30f2,30'
    '99+ 30fe:30fd,3099+ f900:8c48 f901:66f4 f902:8eca f903:8cc8 f904:6ed1 f905:4e32 f906:53e5 f907:9f9c '
    'f908:9f9c f909:5951 f90a:91d1 f90b:5587 f90c:5948 f90d:61f6 f90e:7669 f90f:7f85 f910:863f f911:87ba '
    'f912:88f8 f913:908f f914:6a02 f915:6d1b f916:70d9 f917:73de f918:843d f919:916a f91a:99f1 f91b:4e82 '
    'f91c:5375 f91d:6b04 f91e:721b f91f:862d f920:9e1e f921:5d50 f922:6feb f923:85cd f924:8964 f925:62c9 '
    'f926:81d8 f927:881f f928:5eca f929:6717 f92a:6d6a f92b:72fc f92c:90ce f92d:4f86 f92e:51b7 f92f:52de '
    'f930:64c4 f931:6ad3 f932:7210 f933:76e7 f934:8001 f935:8606 f936:865c f937:8def f938:9732 f939:9b6f '
    'f93a:9dfa f93b:788c f93c:797f f93d:7da0 f93e:83c9 f93f:9304 f940:9e7f f941:8ad6 f942:58df f943:5f04 '
    'f944:7c60 f945:807e f946:7262 f947:78ca f948:8cc2 f949:96f7 f94a:58d8 f94b:5c62 f94c:6a13 f94d:6dda '
    'f94e:6f0f f94f:7d2f f950:7e37 f951:964b f952:52d2 f953:808b f954:51dc f955:51cc f956:7a1c f957:7dbe '
    'f958:83f1 f959:9675 f95a:8b80 f95b:62cf f95c:6a02 f95d:8afe f95e:4e39 f95f:5be7 f960:6012 f961:7387 '
    'f962:7570 f963:5317 f964:78fb f965:4fbf f966:5fa9 f967:4e0d f968:6ccc f969:6578 f96a:7d22 f96b:53c3 '
    'f96c:585e f96d:7701 f96e:8449 f96f:8aaa f970:6bba f971:8fb0 f972:6c88 f973:62fe f974:82e5 f975:63a0 '
    'f976:7565 f977:4eae f978:5169 f979:51c9 f97a:6881 f97b:7ce7 f97c:826f f97d:8ad2 f97e:91cf f97f:52f5 '
    'f980:5442 f981:5973 f982:5eec f983:65c5 f984:6ffe f985:792a f986:95ad f987:9a6a f988:9e97 f989:9ece '
    'f98a:529b f98b:66c6 f98c:6b77 f98d:8f62 f98e:5e74 f98f:6190 f990:6200 f991:649a f992:6f23 f993:7149 '
    'f994:7489 f995:79ca f996:7df4 f997:806f f998:8f26 f999:84ee f99a:9023 f99b:934a f99c:5217 f99d:52a3 '
    'f99e:54bd f99f:70c8 f9a0:88c2 f9a1:8aaa f9a2:5ec9 f9a3:5ff5 f9a4:637b f9a5:6bae f9a6:7c3e f9a7:7375 '
    'f9a8:4ee4 f9a9:56f9 f9aa:5be7 f9ab:5dba f9ac:601c f9ad:73b2 f9ae:7469 f9af:7f9a f9b0:8046 f9b1:9234 '
    'f9b2:96f6 f9b3:9748 f9b4:9818 f9b5:4f8b f9b6:79ae f9b7:91b4 f9b8:96b8 f9b9:60e1 f9ba:4e86 f9bb:50da '
    'f9bc:5bee f9bd:5c3f f9be:6599 f9bf:6a02 f9c0:71ce f9c1:7642 f9c2:84fc f9c3:907c f9c4:9f8d f9c5:6688 '
    'f9c6:962e f9c7:5289 f9c8:677b f9c9:67f3 f9ca:6d41 f9cb:6e9c f9cc:7409 f9cd:7559 f9ce:786b f9cf:7d10 '
    'f9d0:985e f9d1:516d f9d2:622e f9d3:9678 f9d4:502b f9d5:5d19 f9d6:6dea f9d7:8f2a f9d8:5f8b f9d9:6144 '
    'f9da:6817 f9db:7387 f9dc:9686 f9dd:5229 f9de:540f f9df:5c65 f9e0:6613 f9e1:674e f9e2:68a8 f9e3:6ce5 '
    'f9e4:7406 f9e5:75e2 f9e6:7f79 f9e7:88cf f9e8:88e1 f9e9:91cc f9ea:96e2 f9eb:533f f9ec:6eba f9ed:541d '
    'f9ee:71d0 f9ef:7498 f9f0:85fa f9f1:96a3 f9f2:9c57 f9f3:9e9f f9f4:6797 f9f5:6dcb f9f6:81e8 f9f7:7acb '
    'f9f8:7b20 f9f9:7c92 f9fa:72c0 f9fb:7099 f9fc:8b58 f9fd:4ec0 f9fe:8336 f9ff:523a fa00:5207 fa01:5ea6 '
    'fa02:62d3 fa03:7cd6 fa04:5b85 fa05:6d1e fa06:66b4 fa07:8f3b fa08:884c fa09:964d fa0a:898b fa0b:5ed3 '
    'fa0c:5140 fa0d:55c0 fa10:585a fa12:6674 fa15:51de fa16:732a fa17:76ca fa18:793c fa19:795e fa1a:7965 '
    'fa1b:798f fa1c:9756 fa1d:7cbe fa1e:7fbd fa20:8612 fa22:8af8 fa25:9038 fa26:90fd fa2a:98ef fa2b:98fc '
    'fa2c:9928 fa2d:9db4 fa2e:90de fa2f:96b7 fa30:4fae fa31:50e7 fa32:514d fa33:52c9 fa34:52e4 fa35:5351 '
    'fa36:559d fa37:5606 fa38:5668 fa39:5840 fa3a:58a8 fa3b:5c64 fa3c:5c6e fa3d:6094 fa3e:6168 fa3f:618e '
    'fa40:61f2 fa41:654f fa42:65e2 fa43:6691 fa44:6885 fa45:6d77 fa46:6e1a fa47:6f22 fa48:716e fa49:722b '
    'fa4a:7422 fa4b:7891 fa4c:793e fa4d:7949 fa4e:7948 fa4f:7950 fa50:7956 fa51:795d fa52:798d fa53:798e '
    'fa54:7a40 fa55:7a81 fa56:7bc0 fa57:7df4 fa58:7e09 fa59:7e41 fa5a:7f72 fa5b:8005 fa5c:81ed fa5d:8279 '
    'fa5e:8279 fa5f:8457 fa60:8910 fa61:8996 fa62:8b01 fa63:8b39 fa64:8cd3 fa65:8d08 fa66:8fb6 fa67:9038 '
    'fa68:96e3 fa69:97ff fa6a:983b fa6b:6075 fa6c:242ee fa6d:8218 fa70:4e26 fa71:51b5 fa72:5168 fa73:4f80'
    ' fa74:5145 fa75:5180 fa76:52c7 fa77:52fa fa78:559d fa79:5555 fa7a:5599 fa7b:55e2 fa7c:585a fa7d:58b3'
    ' fa7e:5944 fa7f:5954 fa80:5a62 fa81:5b28 fa82:5ed2 fa83:5ed9 fa84:5f69 fa85:5fad fa86:60d8 fa87:614e'
    ' fa88:6108 fa89:618e fa8a:6160 fa8b:61f2 fa8c:6234 fa8d:63c4 fa8e:641c fa8f:6452 fa90:6556 fa91:6674'
    ' fa92:6717 fa93:671b fa94:6756 fa95:6b79 fa96:6bba fa97:6d41 fa98:6edb fa99:6ecb fa9a:6f22 fa9b:701e'
    ' fa9c:716e fa9d:77a7 fa9e:7235 fa9f:72af faa0:732a faa1:7471 faa2:7506 faa3:753b faa4:761d faa5:761f'
    ' faa6:76ca faa7:76db faa8:76f4 faa9:774a faaa:7740 faab:78cc faac:7ab1 faad:7bc0 faae:7c7b faaf:7d5b'
    ' fab0:7df4 fab1:7f3e fab2:8005 fab3:8352 fab4:83ef fab5:8779 fab6:8941 fab7:8986 fab8:8996 fab9:8abf'
    ' faba:8af8 fabb:8acb fabc:8b01 fabd:8afe fabe:8aed fabf:8b39 fac0:8b8a fac1:8d08 fac2:8f38 fac3:9072'
    ' fac4:9199 fac5:9276 fac6:967c fac7:96e3 fac8:9756 fac9:97db faca:97ff facb:980b facc:983b facd:9b12'
    ' face:9f9c facf:2284a fad0:22844 fad1:233d5 fad2:3b9d fad3:4018 fad4:4039 fad5:25249 fad6:25cd0 fad7'
    ':27ed3 fad8:9f43 fad9:9f8e fb1d:5d9,5b4 fb1f:5f2,5b7 fb2a:5e9,5c1 fb2b:5e9,5c2 fb2c:fb49,5c1 fb2d:fb'
    '49,5c2 fb2e:5d0,5b7 fb2f:5d0,5b8 fb30:5d0,5bc fb31:5d1,5bc fb32:5d2,5bc fb33:5d3,5bc fb34:5d4,5bc fb'
    '35:5d5,5bc fb36:5d6,5bc fb38:5d8,5bc fb39:5d9,5bc fb3a:5da,5bc fb3b:5db,5bc fb3c:5dc,5bc fb3e:5de,5b'
    'c fb40:5e0,5bc fb41:5e1,5bc fb43:5e3,5bc fb44:5e4,5bc fb46:5e6,5bc fb47:5e7,5bc fb48:5e8,5bc fb49:5e'
    '9,5bc fb4a:5ea,5bc fb4b:5d5,5b9 fb4c:5d1,5bf fb4d:5db,5bf fb4e:5e4,5bf 105c9:105d2,307+ 105e4:105da,'
    '307+ 1109a:11099,110ba+ 1109c:1109b,110ba+ 110ab:110a5,110ba+ 1112e:11131,11127+ 1112f:11132,11127+ '
    '1134b:11347,1133e+ 1134c:11347,11357+ 11383:11382,113c9+ 11385:11384,113bb+ 1138e:1138b,113c2+ 11391'
    ':11390,113c9+ 113c5:113c2,113c2+ 113c7:113c2,113b8+ 113c8:113c2,113c9+ 114bb:114b9,114ba+ 114bc:114b'
    '9,114b0+ 114be:114b9,114bd+ 115ba:115b8,115af+ 115bb:115b9,115af+ 11938:11935,11930+ 16121:1611e,161'
    '1e+ 16122:1611e,16129+ 16123:1611e,1611f+ 16124:16129,1611f+ 16125:1611e,16120+ 16126:16121,1611f+ 1'
    '6127:16122,1611f+ 16128:16121,16120+ 16d68:16d67,16d67+ 16d69:16d63,16d67+ 16d6a:16d69,16d67+ 1d15e:'
    '1d157,1d165 1d15f:1d158,1d165 1d160:1d15f,1d16e 1d161:1d15f,1d16f 1d162:1d15f,1d170 1d163:1d15f,1d17'
    '1 1d164:1d15f,1d172 1d1bb:1d1b9,1d165 1d1bc:1d1ba,1d165 1d1bd:1d1bb,1d16e 1d1be:1d1bc,1d16e 1d1bf:1d'
    '1bb,1d16f 1d1c0:1d1bc,1d16f 2f800:4e3d 2f801:4e38 2f802:4e41 2f803:20122 2f804:4f60 2f805:4fae 2f806'
    ':4fbb 2f807:5002 2f808:507a 2f809:5099 2f80a:50e7 2f80b:50cf 2f80c:349e 2f80d:2063a 2f80e:514d 2f80f'
    ':5154 2f810:5164 2f811:5177 2f812:2051c 2f813:34b9 2f814:5167 2f815:518d 2f816:2054b 2f817:5197 2f81'
    '8:51a4 2f819:4ecc 2f81a:51ac 2f81b:51b5 2f81c:291df 2f81d:51f5 2f81e:5203 2f81f:34df 2f820:523b 2f82'
    '1:5246 2f822:5272 2f823:5277 2f824:3515 2f825:52c7 2f826:52c9 2f827:52e4 2f828:52fa 2f829:5305 2f82a'
    ':5306 2f82b:5317 2f82c:5349 2f82d:5351 2f82e:535a 2f82f:5373 2f830:537d 2f831:537f 2f832:537f 2f833:'
    '537f 2f834:20a2c 2f835:7070 2f836:53ca 2f837:53df 2f838:20b63 2f839:53eb 2f83a:53f1 2f83b:5406 2f83c'
    ':549e 2f83d:5438 2f83e:5448 2f83f:5468 2f840:54a2 2f841:54f6 2f842:5510 2f843:5553 2f844:5563 2f845:'
    '5584 2f846:5584 2f847:5599 2f848:55ab 2f849:55b3 2f84a:55c2 2f84b:5716 2f84c:5606 2f84d:5717 2f84e:5'
    '651 2f84f:5674 2f850:5207 2f851:58ee 2f852:57ce 2f853:57f4 2f854:580d 2f855:578b 2f856:5832 2f857:58'
    '31 2f858:58ac 2f859:214e4 2f85a:58f2 2f85b:58f7 2f85c:5906 2f85d:591a 2f85e:5922 2f85f:5962 2f860:21'
    '6a8 2f861:216ea 2f862:59ec 2f863:5a1b 2f864:5a27 2f865:59d8 2f866:5a66 2f867:36ee 2f868:36fc 2f869:5'
    'b08 2f86a:5b3e 2f86b:5b3e 2f86c:219c8 2f86d:5bc3 2f86e:5bd8 2f86f:5be7 2f870:5bf3 2f871:21b18 2f872:'
    '5bff 2f873:5c06 2f874:5f53 2f875:5c22 2f876:3781 2f877:5c60 2f878:5c6e 2f879:5cc0 2f87a:5c8d 2f87b:2'
    '1de4 2f87c:5d43 2f87d:21de6 2f87e:5d6e 2f87f:5d6b 2f880:5d7c 2f881:5de1 2f882:5de2 2f883:382f 2f884:'
    '5dfd 2f885:5e28 2f886:5e3d 2f887:5e69 2f888:3862 2f889:22183 2f88a:387c 2f88b:5eb0 2f88c:5eb3 2f88d:'
    '5eb6 2f88e:5eca 2f88f:2a392 2f890:5efe 2f891:22331 2f892:22331 2f893:8201 2f894:5f22 2f895:5f22 2f89'
    '6:38c7 2f897:232b8 2f898:261da 2f899:5f62 2f89a:5f6b 2f89b:38e3 2f89c:5f9a 2f89d:5fcd 2f89e:5fd7 2f8'
    '9f:5ff9 2f8a0:6081 2f8a1:393a 2f8a2:391c 2f8a3:6094 2f8a4:226d4 2f8a5:60c7 2f8a6:6148 2f8a7:614c 2f8'
    'a8:614e 2f8a9:614c 2f8aa:617a 2f8ab:618e 2f8ac:61b2 2f8ad:61a4 2f8ae:61af 2f8af:61de 2f8b0:61f2 2f8b'
    '1:61f6 2f8b2:6210 2f8b3:621b 2f8b4:625d 2f8b5:62b1 2f8b6:62d4 2f8b7:6350 2f8b8:22b0c 2f8b9:633d 2f8b'
    'a:62fc 2f8bb:6368 2f8bc:6383 2f8bd:63e4 2f8be:22bf1 2f8bf:6422 2f8c0:63c5 2f8c1:63a9 2f8c2:3a2e 2f8c'
    '3:6469 2f8c4:647e 2f8c5:649d 2f8c6:6477 2f8c7:3a6c 2f8c8:654f 2f8c9:656c 2f8ca:2300a 2f8cb:65e3 2f8c'
    'c:66f8 2f8cd:6649 2f8ce:3b19 2f8cf:6691 2f8d0:3b08 2f8d1:3ae4 2f8d2:5192 2f8d3:5195 2f8d4:6700 2f8d5'
    ':669c 2f8d6:80ad 2f8d7:43d9 2f8d8:6717 2f8d9:671b 2f8da:6721 2f8db:675e 2f8dc:6753 2f8dd:233c3 2f8de'
    ':3b49 2f8df:67fa 2f8e0:6785 2f8e1:6852 2f8e2:6885 2f8e3:2346d 2f8e4:688e 2f8e5:681f 2f8e6:6914 2f8e7'
    ':3b9d 2f8e8:6942 2f8e9:69a3 2f8ea:69ea 2f8eb:6aa8 2f8ec:236a3 2f8ed:6adb 2f8ee:3c18 2f8ef:6b21 2f8f0'
    ':238a7 2f8f1:6b54 2f8f2:3c4e 2f8f3:6b72 2f8f4:6b9f 2f8f5:6bba 2f8f6:6bbb 2f8f7:23a8d 2f8f8:21d0b 2f8'
    'f9:23afa 2f8fa:6c4e 2f8fb:23cbc 2f8fc:6cbf 2f8fd:6ccd 2f8fe:6c67 2f8ff:6d16 2f900:6d3e 2f901:6d77 2f'
    '902:6d41 2f903:6d69 2f904:6d78 2f905:6d85 2f906:23d1e 2f907:6d34 2f908:6e2f 2f909:6e6e 2f90a:3d33 2f'
    '90b:6ecb 2f90c:6ec7 2f90d:23ed1 2f90e:6df9 2f90f:6f6e 2f910:23f5e 2f911:23f8e 2f912:6fc6 2f913:7039 '
    '2f914:701e 2f915:701b 2f916:3d96 2f917:704a 2f918:707d 2f919:7077 2f91a:70ad 2f91b:20525 2f91c:7145 '
    '2f91d:24263 2f91e:719c 2f91f:243ab 2f920:7228 2f921:7235 2f922:7250 2f923:24608 2f924:7280 2f925:729'
    '5 2f926:24735 2f927:24814 2f928:737a 2f929:738b 2f92a:3eac 2f92b:73a5 2f92c:3eb8 2f92d:3eb8 2f92e:74'
    '47 2f92f:745c 2f930:7471 2f931:7485 2f932:74ca 2f933:3f1b 2f934:7524 2f935:24c36 2f936:753e 2f937:24'
    'c92 2f938:7570 2f939:2219f 2f93a:7610 2f93b:24fa1 2f93c:24fb8 2f93d:25044 2f93e:3ffc 2f93f:4008 2f94'
    '0:76f4 2f941:250f3 2f942:250f2 2f943:25119 2f944:25133 2f945:771e 2f946:771f 2f947:771f 2f948:774a 2'
    'f949:4039 2f94a:778b 2f94b:4046 2f94c:4096 2f94d:2541d 2f94e:784e 2f94f:788c 2f950:78cc 2f951:40e3 2'
    'f952:25626 2f953:7956 2f954:2569a 2f955:256c5 2f956:798f 2f957:79eb 2f958:412f 2f959:7a40 2f95a:7a4a'
    ' 2f95b:7a4f 2f95c:2597c 2f95d:25aa7 2f95e:25aa7 2f95f:7aee 2f960:4202 2f961:25bab 2f962:7bc6 2f963:7'
    'bc9 2f964:4227 2f965:25c80 2f966:7cd2 2f967:42a0 2f968:7ce8 2f969:7ce3 2f96a:7d00 2f96b:25f86 2f96c:'
    '7d63 2f96d:4301 2f96e:7dc7 2f96f:7e02 2f970:7e45 2f971:4334 2f972:26228 2f973:26247 2f974:4359 2f975'
    ':262d9 2f976:7f7a 2f977:2633e 2f978:7f95 2f979:7ffa 2f97a:8005 2f97b:264da 2f97c:26523 2f97d:8060 2f'
    '97e:265a8 2f97f:8070 2f980:2335f 2f981:43d5 2f982:80b2 2f983:8103 2f984:440b 2f985:813e 2f986:5ab5 2'
    'f987:267a7 2f988:267b5 2f989:23393 2f98a:2339c 2f98b:8201 2f98c:8204 2f98d:8f9e 2f98e:446b 2f98f:829'
    '1 2f990:828b 2f991:829d 2f992:52b3 2f993:82b1 2f994:82b3 2f995:82bd 2f996:82e6 2f997:26b3c 2f998:82e'
    '5 2f999:831d 2f99a:8363 2f99b:83ad 2f99c:8323 2f99d:83bd 2f99e:83e7 2f99f:8457 2f9a0:8353 2f9a1:83ca'
    ' 2f9a2:83cc 2f9a3:83dc 2f9a4:26c36 2f9a5:26d6b 2f9a6:26cd5 2f9a7:452b 2f9a8:84f1 2f9a9:84f3 2f9aa:85'
    '16 2f9ab:273ca 2f9ac:8564 2f9ad:26f2c 2f9ae:455d 2f9af:4561 2f9b0:26fb1 2f9b1:270d2 2f9b2:456b 2f9b3'
    ':8650 2f9b4:865c 2f9b5:8667 2f9b6:8669 2f9b7:86a9 2f9b8:8688 2f9b9:870e 2f9ba:86e2 2f9bb:8779 2f9bc:'
    '8728 2f9bd:876b 2f9be:8786 2f9bf:45d7 2f9c0:87e1 2f9c1:8801 2f9c2:45f9 2f9c3:8860 2f9c4:8863 2f9c5:2'
    '7667 2f9c6:88d7 2f9c7:88de 2f9c8:4635 2f9c9:88fa 2f9ca:34bb 2f9cb:278ae 2f9cc:27966 2f9cd:46be 2f9ce'
    ':46c7 2f9cf:8aa0 2f9d0:8aed 2f9d1:8b8a 2f9d2:8c55 2f9d3:27ca8 2f9d4:8cab 2f9d5:8cc1 2f9d6:8d1b 2f9d7'
    ':8d77 2f9d8:27f2f 2f9d9:20804 2f9da:8dcb 2f9db:8dbc 2f9dc:8df0 2f9dd:208de 2f9de:8ed4 2f9df:8f38 2f9'
    'e0:285d2 2f9e1:285ed 2f9e2:9094 2f9e3:90f1 2f9e4:9111 2f9e5:2872e 2f9e6:911b 2f9e7:9238 2f9e8:92d7 2'
    'f9e9:92d8 2f9ea:927c 2f9eb:93f9 2f9ec:9415 2f9ed:28bfa 2f9ee:958b 2f9ef:4995 2f9f0:95b7 2f9f1:28d77 '
    '2f9f2:49e6 2f9f3:96c3 2f9f4:5db2 2f9f5:9723 2f9f6:29145 2f9f7:2921a 2f9f8:4a6e 2f9f9:4a76 2f9fa:97e0'
    ' 2f9fb:2940a 2f9fc:4ab2 2f9fd:29496 2f9fe:980b 2f9ff:980b 2fa00:9829 2fa01:295b6 2fa02:98e2 2fa03:4b'
    '33 2fa04:9929 2fa05:99a7 2fa06:99c2 2fa07:99fe 2fa08:4bce 2fa09:29b30 2fa0a:9b12 2fa0b:9c40 2fa0c:9c'
    'fd 2fa0d:4cce 2fa0e:4ced 2fa0f:9d67 2fa10:2a0ce 2fa11:4cf8 2fa12:2a105 2fa13:2a20e 2fa14:2a291 2fa15'
    ':9ebb 2fa16:4d56 2fa17:9ef9 2fa18:9efe 2fa19:9f05 2fa1a:9f0f 2fa1b:9f16 2fa1c:9f3b 2fa1d:2a600 '
)
NFC_CLASSES = (
    '300-314:230 315:232 316-319:220 31a:232 31b:216 31c-320:220 321-322:202 323-326:220 327-328:202 329-'
    '333:220 334-338:1 339-33c:220 33d-344:230 345:240 346:230 347-349:220 34a-34c:230 34d-34e:220 350-35'
    '2:230 353-356:220 357:230 358:232 359-35a:220 35b:230 35c:233 35d-35e:234 35f:233 360-361:234 362:23'
    '3 363-36f:230 483-487:230 591:220 592-595:230 596:220 597-599:230 59a:222 59b:220 59c-5a1:230 5a2-5a'
    '7:220 5a8-5a9:230 5aa:220 5ab-5ac:230 5ad:222 5ae:228 5af:230 5b0:10 5b1:11 5b2:12 5b3:13 5b4:14 5b5'
    ':15 5b6:16 5b7:17 5b8:18 5b9-5ba:19 5bb:20 5bc:21 5bd:22 5bf:23 5c1:24 5c2:25 5c4:230 5c5:220 5c7:18'
    ' 610-617:230 618:30 619:31 61a:32 64b:27 64c:28 64d:29 64e:30 64f:31 650:32 651:33 652:34 653-654:23'
    '0 655-656:220 657-65b:230 65c:220 65d-65e:230 65f:220 670:35 6d6-6dc:230 6df-6e2:230 6e3:220 6e4:230'
    ' 6e7-6e8:230 6ea:220 6eb-6ec:230 6ed:220 711:36 730:230 731:220 732-733:230 734:220 735-736:230 737-'
    '739:220 73a:230 73b-73c:220 73d:230 73e:220 73f-741:230 742:220 743:230 744:220 745:230 746:220 747:'
    '230 748:220 749-74a:230 7eb-7f1:230 7f2:220 7f3:230 7fd:220 816-819:230 81b-823:230 825-827:230 829-'
    '82d:230 859-85b:220 897-898:230 899-89b:220 89c-89f:230 8ca-8ce:230 8cf-8d3:220 8d4-8e1:230 8e3:220 '
    '8e4-8e5:230 8e6:220 8e7-8e8:230 8e9:220 8ea-8ec:230 8ed-8ef:220 8f0:27 8f1:28 8f2:29 8f3-8f5:230 8f6'
    ':220 8f7-8f8:230 8f9-8fa:220 8fb-8ff:230 93c:7 94d:9 951:230 952:220 953-954:230 9bc:7 9cd:9 9fe:230'
    ' a3c:7 a4d:9 abc:7 acd:9 b3c:7 b4d:9 bcd:9 c3c:7 c4d:9 c55:84 c56:91 cbc:7 ccd:9 d3b-d3c:9 d4d:9 dca'
    ':9 e38-e39:103 e3a:9 e48-e4b:107 eb8-eb9:118 eba:9 ec8-ecb:122 f18-f19:220 f35:220 f37:220 f39:216 f'
    '71:129 f72:130 f74:132 f7a-f7d:130 f80:130 f82-f83:230 f84:9 f86-f87:230 fc6:220 1037:7 1039-103a:9 '
    '108d:220 135d-135f:230 1714-1715:9 1734:9 17d2:9 17dd:230 18a9:228 1939:222 193a:230 193b:220 1a17:2'
    '30 1a18:220 1a60:9 1a75-1a7c:230 1a7f:220 1ab0-1ab4:230 1ab5-1aba:220 1abb-1abc:230 1abd:220 1abf-1a'
    'c0:220 1ac1-1ac2:230 1ac3-1ac4:220 1ac5-1ac9:230 1aca:220 1acb-1ace:230 1b34:7 1b44:9 1b6b:230 1b6c:'
    '220 1b6d-1b73:230 1baa-1bab:9 1be6:7 1bf2-1bf3:9 1c37:7 1cd0-1cd2:230 1cd4:1 1cd5-1cd9:220 1cda-1cdb'
    ':230 1cdc-1cdf:220 1ce0:230 1ce2-1ce8:1 1ced:220 1cf4:230 1cf8-1cf9:230 1dc0-1dc1:230 1dc2:220 1dc3-'
    '1dc9:230 1dca:220 1dcb-1dcc:230 1dcd:234 1dce:214 1dcf:220 1dd0:202 1dd1-1df5:230 1df6:232 1df7-1df8'
    ':228 1df9:220 1dfa:218 1dfb:230 1dfc:233 1dfd:220 1dfe:230 1dff:220 20d0-20d1:230 20d2-20d3:1 20d4-2'
    '0d7:230 20d8-20da:1 20db-20dc:230 20e1:230 20e5-20e6:1 20e7:230 20e8:220 20e9:230 20ea-20eb:1 20ec-2'
    '0ef:220 20f0:230 2cef-2cf1:230 2d7f:9 2de0-2dff:230 302a:218 302b:228 302c:232 302d:222 302e-302f:22'
    '4 3099-309a:8 a66f:230 a674-a67d:230 a69e-a69f:230 a6f0-a6f1:230 a806:9 a82c:9 a8c4:9 a8e0-a8f1:230 '
    'a92b-a92d:220 a953:9 a9b3:7 a9c0:9 aab0:230 aab2-aab3:230 aab4:220 aab7-aab8:230 aabe-aabf:230 aac1:'
    '230 aaf6:9 abed:9 fb1e:26 fe20-fe26:230 fe27-fe2d:220 fe2e-fe2f:230 101fd:220 102e0:220 10376-1037a:'
    '230 10a0d:220 10a0f:230 10a38:230 10a39:1 10a3a:220 10a3f:9 10ae5:230 10ae6:220 10d24-10d27:230 10d6'
    '9-10d6d:230 10eab-10eac:230 10efd-10eff:220 10f46-10f47:220 10f48-10f4a:230 10f4b:220 10f4c:230 10f4'
    'd-10f50:220 10f82:230 10f83:220 10f84:230 10f85:220 11046:9 11070:9 1107f:9 110b9:9 110ba:7 11100-11'
    '102:230 11133-11134:9 11173:7 111c0:9 111ca:7 11235:9 11236:7 112e9:7 112ea:9 1133b-1133c:7 1134d:9 '
    '11366-1136c:230 11370-11374:230 113ce-113d0:9 11442:9 11446:7 1145e:230 114c2:9 114c3:7 115bf:9 115c'
    '0:7 1163f:9 116b6:9 116b7:7 1172b:9 11839:9 1183a:7 1193d-1193e:9 11943:7 119e0:9 11a34:9 11a47:9 11'
    'a99:9 11c3f:9 11d42:7 11d44-11d45:9 11d97:9 11f41-11f42:9 1612f:9 16af0-16af4:1 16b30-16b36:230 16ff'
    '0-16ff1:6 1bc9e:1 1d165-1d166:216 1d167-1d169:1 1d16d:226 1d16e-1d172:216 1d17b-1d182:220 1d185-1d18'
    '9:230 1d18a-1d18b:220 1d1aa-1d1ad:230 1d242-1d244:230 1e000-1e006:230 1e008-1e018:230 1e01b-1e021:23'
    '0 1e023-1e024:230 1e026-1e02a:230 1e08f:230 1e130-1e136:230 1e2ae:230 1e2ec-1e2ef:230 1e4ec-1e4ed:23'
    '2 1e4ee:220 1e4ef:230 1e5ee:230 1e5ef:220 1e8d0-1e8d6:220 1e944-1e949:230 1e94a:7 '
)
# END TEXT TABLES


# ------------------------------------------------------------------------------------------------ text

# The names that the option encodings takes (rules 13), and the parts of ISO 8859 that \PA\ to \PI\ select (2.8).
ENCODING_NAMES = TEXT_CANDIDATES + ('iso-8859-1', 'iso-8859-4', 'iso-8859-9', 'utf-8')
_PARTS = {'A': 'iso-8859-1', 'B': 'iso-8859-2', 'C': 'iso-8859-3', 'D': 'iso-8859-4', 'E': 'iso-8859-5',
          'F': 'iso-8859-6', 'G': 'iso-8859-7', 'H': 'iso-8859-8', 'I': 'iso-8859-9'}
_text_data = None


def _texts():
    """The byte tables, the classes of their characters, the alphabets and the NFC data, read once."""
    global _text_data
    if _text_data is not None:
        return _text_data
    pages = {name: tuple(-1 if h == '-' else int(h, 16) for h in s.split()) for name, s in TEXT_CODEPAGES.items()}
    chars = {}
    for e in ''.join(TEXT_CHARS).split():
        k = e.index('=')
        v = e[k + 1:]
        chars[int(e[:k], 16)] = ((v, 0, 0) if len(v) == 1 else
                                 (v[0], {'L': 1, 'C': 2, 'G': 4}.get(v[1], 8), int(v[2:], 16)))
    alphabets = {name: tuple(frozenset(map(ord, s)) for s in groups) for name, groups in TEXT_ALPHABETS.items()}
    decomp, compose, ccc = {}, {}, {}
    for e in ''.join(NFC_DECOMPOSITIONS).split():
        k = e.index(':')
        plus = e.endswith('+')
        parts = tuple(int(h, 16) for h in e[k + 1:len(e) - plus].split(','))
        cp = int(e[:k], 16)
        decomp[cp] = parts
        if plus:
            compose[(parts[0], parts[1])] = cp
    for e in ''.join(NFC_CLASSES).split():
        k = e.index(':')
        r = e[:k].split('-')
        a = int(r[0], 16)
        for cp in range(a, (int(r[1], 16) if len(r) > 1 else a) + 1):
            ccc[cp] = int(e[k + 1:])
    _text_data = (pages, chars, alphabets, decomp, compose, ccc)
    return _text_data


# ---------------------------------------------------------------- encodings of the input (rules 2.6, 2.7)

def _utf8_length(b: bytes, i: int, e: int) -> int:
    """The length of the well-formed UTF-8 sequence at b[i], or 0 when there is none (Unicode table 3-7)."""
    c = b[i]
    lo, hi = 0x80, 0xbf
    if 0xc2 <= c <= 0xdf:
        n = 2
    elif 0xe0 <= c <= 0xef:
        n = 3
        if c == 0xe0:
            lo = 0xa0
        elif c == 0xed:
            hi = 0x9f
    elif 0xf0 <= c <= 0xf4:
        n = 4
        if c == 0xf0:
            lo = 0x90
        elif c == 0xf4:
            hi = 0x8f
    else:
        return 0
    if i + n > e or not lo <= b[i + 1] <= hi:
        return 0
    for k in range(2, n):
        if b[i + k] & 0xc0 != 0x80:
            return 0
    return n


def _utf8_valid(b: bytes) -> bool:
    try:
        b.decode('utf-8')
        return True
    except UnicodeDecodeError:
        return False


def _decode_utf8(b: bytes, info: dict) -> str:
    """b in UTF-8; a byte that is no part of a well-formed sequence gives U+FFFD and counts (rules 2.6)."""
    try:
        return b.decode('utf-8')
    except UnicodeDecodeError:
        pass
    out, i, e = [], 0, len(b)
    while i < e:
        c = b[i]
        if c < 0x80:
            j = i
            while j < e and b[j] < 0x80:
                j += 1
            out.append(b[i:j].decode('ascii'))
            i = j
            continue
        n = _utf8_length(b, i, e)
        if n == 0:
            out.append('�')
            info['replaced'] += 1
            i += 1
        else:
            out.append(b[i:i + n].decode('utf-8'))
            i += n
    return ''.join(out)


def _decode_page(b: bytes, page, info: dict) -> str:
    """b by a byte table; a byte the table does not define gives U+FFFD and counts (rules 2.6)."""
    table = {0x80 + k: ('�' if cp < 0 else chr(cp)) for k, cp in enumerate(page)}
    info['replaced'] += sum(b.count(bytes([0x80 + k])) for k, cp in enumerate(page) if cp < 0)
    return b.decode('latin-1').translate(table)


_BYTE_STRINGS = re.compile(rb"'((?:[^']|'')*)'|/\*.*?\*/", re.S)


def _score_string(b: bytes, page, alphabets, chars) -> int:
    """The score of a single-byte encoding for the bytes of one string (rules 2.7)."""
    score = n = scripts = flips = 0
    lowers = []
    prev_lower = False

    def flush():
        nonlocal score, n, scripts, lowers, prev_lower, flips
        if n > 0:
            if scripts & (scripts - 1):
                score -= 10 * n
            else:
                score += 10 * n if any(all(c in a for c in lowers) for a in alphabets) else n
        score -= 5 * flips
        n = scripts = flips = 0
        lowers = []
        prev_lower = False

    for c in b:
        if c < 0x80:
            if 65 <= c <= 90:
                kind = 'u'
            elif 97 <= c <= 122:
                kind = 'l'
            else:
                flush()
                continue
            scripts |= 1
        else:
            cp = page[c - 0x80]
            ch = None if cp < 0 else chars[cp]
            if ch is None or ch[0] == 'x':
                score -= 100
                flush()
                continue
            if ch[0] == 'c':
                flush()
                continue
            if ch[0] == 's':
                score -= 2
                flush()
                continue
            kind = ch[0]
            scripts |= ch[1]
            n += 1
            lowers.append(ch[2])
        if kind == 'u' and prev_lower:
            flips += 1
        prev_lower = kind == 'l'
    flush()
    return score


def read_bytes(b: bytes, given=None):
    """Reads a file given as bytes: its text in UTF-8, by the encoding given or decided per file (rules 2.6), and
    the report {'encoding', 'certain', 'mixed', 'replaced'}."""
    info = {'encoding': 'ascii', 'certain': True, 'mixed': False, 'replaced': 0}
    if b[:2] in (b'\xff\xfe', b'\xfe\xff'):
        raise ParseError('UTF-16 is not supported', 1)
    if given is not None:
        if given not in ENCODING_NAMES:
            raise ValueError(f'Unknown encoding {given}')
        info['encoding'] = given
        text = _decode_utf8(b, info) if given == 'utf-8' else _decode_page(b, _texts()[0][given], info)
        return text.encode('utf-8'), info
    if b.isascii():
        return b, info
    if _utf8_valid(b):
        info['encoding'] = 'utf-8'
        return b, info
    # Scored: the strings with bytes from 0x80, each marked when it is well-formed UTF-8 (rules 2.6, step 4).
    pages, chars, alphabets = _texts()[:3]
    own = []
    for m in _BYTE_STRINGS.finditer(b):
        if m.group(1) is None:
            continue
        s = m.group(1)
        if not s.isascii():
            own.append((m.start(1), m.end(1), _utf8_valid(s)))
    best, best_score = None, 0
    for name in TEXT_CANDIDATES:
        page, alpha = pages[name], alphabets[name]
        score = sum(_score_string(b[s:e], page, alpha, chars) for s, e, utf8 in own if not utf8)
        if best is None or score > best_score:
            best, best_score = name, score
    info['encoding'] = best
    info['certain'] = False
    page = pages[best]
    parts, at = [], 0
    for s, e, utf8 in own:
        if not utf8:
            continue
        parts.append(_decode_page(b[at:s], page, info))
        parts.append(b[s:e].decode('utf-8'))
        at = e
        info['mixed'] = True
    parts.append(_decode_page(b[at:], page, info))
    return ''.join(parts).encode('utf-8'), info


def text_info(text: str) -> dict:
    """The report of rules 2.6 for an input given as text: ASCII or UTF-8, as its text would be in UTF-8."""
    return {'encoding': 'ascii' if text.isascii() else 'utf-8', 'certain': True, 'mixed': False, 'replaced': 0}


# ---------------------------------------------------------------- normalized form (rules 2.8)

_SBASE, _LBASE, _VBASE, _TBASE, _NCOUNT, _TCOUNT = 0xac00, 0x1100, 0x1161, 0x11a7, 588, 28


def nfc(s: str) -> str:
    """s in Unicode Normalization Form C, with the tables of Unicode 16.0."""
    decomp, compose, ccc = _texts()[3:]
    cps = []

    def decompose(cp):
        if _SBASE <= cp < _SBASE + 11172:
            k = cp - _SBASE
            cps.append(_LBASE + k // _NCOUNT)
            cps.append(_VBASE + (k % _NCOUNT) // _TCOUNT)
            if k % _TCOUNT:
                cps.append(_TBASE + k % _TCOUNT)
            return
        d = decomp.get(cp)
        if d is None:
            cps.append(cp)
            return
        for x in d:
            decompose(x)

    for ch in s:
        decompose(ord(ch))
    cls = lambda cp: ccc.get(cp, 0)
    # Canonical order: a stable sort of each run of characters with a combining class above zero.
    for i in range(1, len(cps)):
        c = cls(cps[i])
        if c == 0:
            continue
        j = i
        while j > 0 and cls(cps[j - 1]) > c:
            cps[j], cps[j - 1] = cps[j - 1], cps[j]
            j -= 1
    out = []
    starter, last = -1, 0
    for cp in cps:
        c = cls(cp)
        if starter >= 0 and not (len(out) - 1 > starter and last >= c):
            st = out[starter]
            comp = -1
            if _LBASE <= st < _LBASE + 19 and _VBASE <= cp < _VBASE + 21:
                comp = _SBASE + ((st - _LBASE) * 21 + (cp - _VBASE)) * _TCOUNT
            elif _SBASE <= st < _SBASE + 11172 and (st - _SBASE) % _TCOUNT == 0 and _TBASE < cp < _TBASE + _TCOUNT:
                comp = st + (cp - _TBASE)
            else:
                comp = compose.get((st, cp), -1)
            if comp >= 0:
                out[starter] = comp
                continue
        if c == 0:
            starter = len(out)
        out.append(cp)
        last = c
    return ''.join(map(chr, out))


_SEQ_S = re.compile(r'\\S\\([\x20-\x7e])')
_SEQ_P = re.compile(r'\\P([A-I])\\')
_SEQ_X = re.compile(r'\\X\\([0-9A-Fa-f]{2})')
_SEQ_X2 = re.compile(r'\\X2\\((?:[0-9A-Fa-f]{4})+)\\X0\\')
_SEQ_X4 = re.compile(r'\\X4\\((?:[0-9A-Fa-f]{8})+)\\X0\\')


def decode_string(s: str) -> str:
    """The characters a string's content stands for, decoded (rules 2.8), not yet normalized."""
    if '\\' not in s:
        return s.replace("''", "'")
    pages = _texts()[0]
    page = pages['iso-8859-1']
    out, i, n = [], 0, len(s)
    while i < n:
        c = s[i]
        if c == "'" and s[i + 1:i + 2] == "'":
            out.append("'")
            i += 2
            continue
        if c != '\\':
            out.append(c)
            i += 1
            continue
        if s[i + 1:i + 2] == '\\':
            out.append('\\')
            i += 2
            continue
        m = _SEQ_S.match(s, i)
        if m:
            cp = page[ord(m.group(1))]
            out.append('�' if cp < 0 else chr(cp))
            i = m.end()
            continue
        m = _SEQ_P.match(s, i)
        if m:
            page = pages[_PARTS[m.group(1)]]
            i = m.end()
            continue
        m = _SEQ_X.match(s, i)
        if m:
            out.append(chr(int(m.group(1), 16)))
            i = m.end()
            continue
        m = _SEQ_X2.match(s, i)
        if m:
            units = [int(m.group(1)[k:k + 4], 16) for k in range(0, len(m.group(1)), 4)]
            k = 0
            while k < len(units):
                u = units[k]
                if 0xd800 <= u <= 0xdbff and k + 1 < len(units) and 0xdc00 <= units[k + 1] <= 0xdfff:
                    out.append(chr(0x10000 + ((u - 0xd800) << 10) + (units[k + 1] - 0xdc00)))
                    k += 2
                    continue
                out.append('�' if 0xd800 <= u <= 0xdfff else chr(u))
                k += 1
            i = m.end()
            continue
        m = _SEQ_X4.match(s, i)
        if m:
            for k in range(0, len(m.group(1)), 8):
                cp = int(m.group(1)[k:k + 8], 16)
                out.append('�' if cp > 0x10ffff or 0xd800 <= cp <= 0xdfff else chr(cp))
            i = m.end()
            continue
        out.append('\\')
        i += 1
    return ''.join(out)


def string_value(content: str) -> str:
    """The characters a string's content stands for, in NFC (rules 2.8)."""
    s = decode_string(content)
    return s if s.isascii() else nfc(s)


def _shortest_digits(x: float):
    """The digits and the decimal exponent of a positive finite number, from its shortest text (rules 2.8)."""
    s = repr(x)
    k = s.find('e')
    mant, ex = (s, 0) if k < 0 else (s[:k], int(s[k + 1:]))
    p = mant.find('.')
    digits = mant if p < 0 else mant[:p] + mant[p + 1:]
    point = (len(mant) if p < 0 else p) + ex
    lead = 0
    while lead < len(digits) - 1 and digits[lead] == '0':
        lead += 1
    digits = digits[lead:].rstrip('0') or '0'
    return digits, point - lead - 1


def _real_text(digits: str, e10: int) -> str:
    """A real from its significant digits and the exponent of the first one, as 10.3 writes it."""
    if -5 <= e10 <= 14:
        if e10 < 0:
            return '0.' + '0' * (-e10 - 1) + digits
        return digits[:e10 + 1].ljust(e10 + 1, '0') + '.' + digits[e10 + 1:]
    return _e_text(digits, e10)


def _e_text(digits: str, e10: int) -> str:
    return digits[0] + '.' + digits[1:] + 'E' + ('-' if e10 < 0 else '') + str(abs(e10)).zfill(2)


_REAL = re.compile(r'([+-]?)([0-9]+)\.([0-9]*)(?:E([+-]?[0-9]+))?')
_INT = re.compile(r'([+-]?)0*([0-9]+)')


def _real_form(tok: str) -> str:
    """The normalized form of a real (rules 2.8): its shortest binary64 text, or its exact decimal."""
    m = _REAL.fullmatch(tok)
    if m is None or (m.group(4) is not None and len(m.group(4).lstrip('+-').lstrip('0')) > 9):
        return tok
    sign = '-' if m.group(1) == '-' else ''
    digits = (m.group(2) + m.group(3)).lstrip('0')
    exp = (0 if m.group(4) is None else int(m.group(4))) - len(m.group(3))
    if not digits:
        return '0.'
    t = digits.rstrip('0')
    exp += len(digits) - len(t)
    digits = t
    if len(digits) <= 20:
        x = float(digits + 'e' + str(exp))
        if x == 0:
            return '0.'
        if x != float('inf'):
            return sign + _real_text(*_shortest_digits(x))
    return sign + _e_text(digits, exp + len(digits) - 1)


def _int_form(tok: str) -> str:
    """The normalized form of an integer or of the digits of a reference (rules 2.8)."""
    m = _INT.fullmatch(tok)
    if m is None:
        return tok
    return '0' if m.group(2) == '0' else ('-' if m.group(1) == '-' else '') + m.group(2)


def _hex_run(run) -> str:
    """A run of characters from U+0080 as \\X2\\ or \\X4\\ (rules 10.3)."""
    cps = [ord(c) for c in run]
    if any(cp > 0xffff for cp in cps):
        return '\\X4\\' + ''.join('%08X' % cp for cp in cps) + '\\X0\\'
    return '\\X2\\' + ''.join('%04X' % cp for cp in cps) + '\\X0\\'


def _write_string(s: str, edition3: bool) -> str:
    """A decoded string written again: as the fixed form of 10.3, raw characters only in edition 3."""
    out, run = ["'"], []
    for ch in s:
        cp = ord(ch)
        if cp >= 0x80:
            if edition3:
                out.append(ch)
            else:
                run.append(ch)
            continue
        if run:
            out.append(_hex_run(run))
            run = []
        if cp < 32 or cp == 127:
            out.append('\\X\\%02X' % cp)
        elif ch == "'":
            out.append("''")
        elif ch == '\\':
            out.append('\\\\')
        else:
            out.append(ch)
    if run:
        out.append(_hex_run(run))
    out.append("'")
    return ''.join(out)


_VALUE_TOKENS = re.compile(r"""'(?:[^']|'')*'|"[^"]*"|#[0-9]+|[+-]?[0-9]+(?:\.[0-9]*(?:E[+-]?[0-9]+)?)?|[A-Za-z0-9_]+"""
                           r"""|\.[^.]*\.|.""", re.S)


def value_form(rec: bytes, fixed: bool = False, edition3: bool = False):
    """The normalized form of a record, attribute or header value (rules 2.8) as str, or with `fixed` its fixed form
    (10.3) as bytes, with raw characters in strings when `edition3`."""
    text = rec.decode('utf-8', 'surrogateescape')
    out = []
    for tok in _VALUE_TOKENS.findall(text):
        c = tok[0]
        if c == "'" and len(tok) > 1:
            s = string_value(tok[1:-1])
            out.append(_write_string(s, edition3) if fixed else "'" + s.replace("'", "''") + "'")
        elif c == '#' and len(tok) > 1:
            out.append('#' + _int_form(tok[1:]))
        elif c.isdigit() and c.isascii() or (c in '+-' and len(tok) > 1):
            out.append(_int_form(tok) if '.' not in tok else _real_form(tok))
        else:
            out.append(tok)
    s = ''.join(out)
    return s.encode('utf-8', 'surrogateescape') if fixed else s


def _common_prefix(a: bytes, b: bytes, n: int) -> int:
    lo, hi = 0, n
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if a[:mid] == b[:mid]:
            lo = mid
        else:
            hi = mid - 1
    return lo


def _common_suffix(a: bytes, b: bytes, n: int) -> int:
    lo, hi = 0, n
    na, nb = len(a), len(b)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if a[na - mid:] == b[nb - mid:]:
            lo = mid
        else:
            hi = mid - 1
    return lo


_DELIMITERS = re.compile(rb'[,()]')


def same_value(a, b) -> bool:
    """Whether two values are equal (rules 1, 2.8): their texts, or their normalized forms. Only the part where the
    texts differ is normalized, widened to the nearest `,`, `(` or `)` outside strings on each side, since no token
    spans those; where the part begins inside a string the whole texts are."""
    if a == b:
        return True
    if a is None or b is None:
        return False
    na, nb = len(a), len(b)
    n = min(na, nb)
    p = _common_prefix(a, b, n)
    s = _common_suffix(a, b, n - p)
    k = max(a.rfind(b',', 0, p), a.rfind(b'(', 0, p), a.rfind(b')', 0, p)) + 1
    m = _DELIMITERS.search(a, na - s)
    ja = na if m is None else m.start()
    jb = nb - (na - ja)

    def quotes(t, start, end):
        return t.count(b"'", start, end) + t.count(b'"', start, end)

    if quotes(a, 0, k) & 1 or quotes(a, k, ja) & 1 or quotes(b, k, jb) & 1:
        return value_form(a) == value_form(b)
    return value_form(a[k:ja]) == value_form(b[k:jb])


def escape_raw(rec: bytes, count: dict) -> bytes:
    """Rules 10.3 for editions 1 and 2: each run of raw characters in a string as \\X2\\ or \\X4\\."""
    if rec.isascii():
        return rec
    text = rec.decode('utf-8', 'surrogateescape')

    def one(m):
        s = m.group(0)
        if s.isascii():
            return s
        count['reencoded'] += 1
        return _NON_ASCII_RUN.sub(lambda r: _hex_run(r.group(0)), s)

    return _STRING_TOKEN.sub(one, text).encode('utf-8', 'surrogateescape')


_STRING_TOKEN = re.compile(r"'(?:[^']|'')*'", re.S)
_NON_ASCII_RUN = re.compile(r'[^\x00-\x7f]+')
_STRING_SPECIAL = re.compile(r'[\\\x00-\x1f\x7f-\U0010ffff]')
_STRING_SPECIAL_BYTES = re.compile(rb'[\\\x00-\x1f\x7f-\xff]')


def rewrite_strings(rec: bytes, raw: bool, count: dict) -> bytes:
    """Rules 10.3 for the option strings: each string that holds a backslash, a character below 32, 127 or from U+0080
    written again from its decoded value, with characters from U+0080 raw when `raw`, else as \\X2\\ or \\X4\\."""
    if not _STRING_SPECIAL_BYTES.search(rec):
        return rec
    text = rec.decode('utf-8', 'surrogateescape')

    def one(m):
        s = m.group(0)
        if not _STRING_SPECIAL.search(s):
            return s
        w = _write_string(string_value(s[1:-1]), raw)
        if w != s:
            count['reencoded'] += 1
        return w

    return _STRING_TOKEN.sub(one, text).encode('utf-8', 'surrogateescape')

_TABLES = {}
_NAME_TABLES = {}
_SCHEMA_ID = re.compile(rb"^[^(]*\(\('([^']*)'")
SCHEMA_BITS = {'IFC2X3': 1, 'IFC4': 2, 'IFC4X3': 4}


def schema_key(header):
    """The schema of the tables that a header's FILE_SCHEMA names: IFC2X3, IFC4, IFC4X3 or None (rules 5.4)."""
    rec = next((h for h in header if (type_of(h) or b'').upper() == b'FILE_SCHEMA'), None)
    m = None if rec is None else _SCHEMA_ID.match(rec)
    id_ = b'' if m is None else m.group(1).upper()
    return ('IFC2X3' if id_.startswith(b'IFC2X3') else 'IFC4X3' if id_.startswith(b'IFC4X3')
            else 'IFC4' if id_ == b'IFC4' else None)


def set_table(key):
    """The set table of a schema, as {type: set(index)}, or None without one (rules 5.4)."""
    if key is None:
        return None
    if key not in _TABLES:
        _TABLES[key] = {name.encode(): {int(i) for i in found.split(',')}
                        for name, found in (item.split(':') for item in SET_TABLES[key].split(';'))}
    return _TABLES[key]


# For other schemas, the rule written by hand (rules 5.4).
SET_ATTRIBUTES = {
    b'IFCPROPERTYSET': 4,
    b'IFCCOMPLEXPROPERTY': 3,
    b'IFCELEMENTQUANTITY': 5,
    b'IFCPRESENTATIONLAYERASSIGNMENT': 2,
    b'IFCPRESENTATIONLAYERWITHSTYLE': 2,
    b'IFCEXTERNALREFERENCERELATIONSHIP': 3,
}
TYPE_OBJECTS = {b'IFCTYPEOBJECT', b'IFCTYPEPRODUCT', b'IFCTYPEPROCESS', b'IFCTYPERESOURCE', b'IFCDOORSTYLE',
                b'IFCWINDOWSTYLE'}


def is_set_attribute(table, type_: bytes, i: int) -> bool:
    """Whether attribute i of type_ is a membership set: in the schema's table, or by the hand rule without one."""
    t = type_.upper()
    if table is not None:
        return i in table.get(t, ())
    if t.startswith(b'IFCREL'):
        return t != b'IFCRELNESTS' and t != b'IFCRELAXATION'
    if t in SET_ATTRIBUTES:
        return SET_ATTRIBUTES[t] == i
    return i == 5 and (t in TYPE_OBJECTS or t.endswith(b'TYPE'))


def names_of(key, type_: bytes):
    """The names of the explicit attributes of a type in a schema, inherited ones first, or None (rules 9.1)."""
    t = _NAME_TABLES.get(key)
    if t is None:
        own = {}
        for item in ATTRIBUTE_NAMES.split(';'):
            if int(item[0]) & SCHEMA_BITS[key]:
                name, parent, names = item[1:].split(':')
                own[name.encode()] = (parent.encode(), names.split(',') if names else [])
        t = _NAME_TABLES[key] = (own, {})
    own, all_ = t
    names = all_.get(type_)
    if names is None:
        # Only types of the schema are kept, so that a file full of unknown type names leaves nothing behind.
        e = own.get(type_)
        up = None if e is None else names_of(key, e[0]) if e[0] else []
        if up is None:
            return None
        names = all_[type_] = up + e[1]
    return names


# The attributes of the header records, as ISO 10303-21 names them.
HEADER_NAMES = {
    b'FILE_DESCRIPTION': ['description', 'implementation_level'],
    b'FILE_NAME': ['name', 'time_stamp', 'author', 'organization', 'preprocessor_version', 'originating_system',
                   'authorization'],
    b'FILE_SCHEMA': ['schema_identifiers'],
}


def attribute_name(key, section, type_, i):
    """The name of attribute i of a type: by ISO 10303-21 in the header, by the schema in the data, or None (rules 9.1)."""
    if type_ is None or i is None:
        return None
    t = type_.upper()
    names = HEADER_NAMES.get(t) if section == 'header' else None if key is None else names_of(key, t)
    return names[i] if names is not None and i < len(names) else None


def merge_set(b: bytes, o: bytes, t: bytes):
    """Merges three versions of a set of references, or returns None when one of them is not such a set (rules 5.4)."""
    bl, ol, tl = ref_list(b), ref_list(o), ref_list(t)
    if bl is None or ol is None or tl is None:
        return None
    bs, os_, ts = set(bl), set(ol), set(tl)
    seen, out = set(), []
    for x in bl:
        if x in os_ and x in ts and x not in seen:
            seen.add(x)
            out.append(x)
    for x in chain(ol, tl):
        if x not in bs and x not in seen:
            seen.add(x)
            out.append(x)
    out.sort()  # as text, byte by byte (rules 5.4)
    if not out:
        return b'$' if o == b'$' or t == b'$' else b'()'
    return b'(' + b','.join(out) + b')'


def attr_of(rec, attr):
    if rec is None:
        return None
    if attr is None:
        return rec
    s = split_record(rec)
    if s is None:
        return rec
    return s[1][attr] if attr < len(s[1]) else None


def keyed(records):
    keys, map_, seen = [], {}, {}
    for rec in records:
        name = type_of(rec) or rec
        k = seen.get(name, 0) + 1
        seen[name] = k
        key = name if k == 1 else name + b'#%d' % k
        keys.append(key)
        map_[key] = rec
    return keys, map_


def _str(v):
    """A report value: bytes as text, None as None."""
    return None if v is None else v.decode('utf-8', 'replace')


def _conflict(kind, section, id_, entity, attribute, ref, base, ours, theirs, deleted_by=None, name=None):
    if kind == 'delete-modify':  # the side that no longer has the record deleted it
        deleted_by = 'ours' if ours is None else 'theirs'
    return {'kind': kind, 'section': section, 'id': id_ if section == 'data' else _str(id_), 'entity': _str(entity),
            'attribute': attribute, 'attributeName': name, 'ref': ref, 'base': _str(base), 'ours': _str(ours), 'theirs': _str(theirs),
            'deletedBy': deleted_by, 'duplicateIfKept': None}


def _conflict_key(c):
    header = c['section'] == 'header'
    return (0 if header else 1, 0 if header else c['id'], c['id'] if header else '',
            -1 if c['attribute'] is None else c['attribute'], c['kind'], -1 if c['ref'] is None else c['ref'],
            c['ours'] is None)


def share_statements(S: Model, base: Model) -> Model:
    """Lets S use base's statement objects where S has the same statement under the same id, so that a side that
    changed little holds little of its own: on a large model this frees most of a side's memory. The model reads as
    before; merge() does this itself, and a caller that parses one side at a time can do it after each one."""
    if S is base or S.shared_with is base:
        return S
    own = S.stmts
    theirs = map(base.stmts.__getitem__, lookup(base, S.ids))
    S.stmts = [b if b == a else a for a, b in zip(own, theirs)]
    S.stmts.append(None)
    S.shared_with = base
    return S


def parse_input(x, name: str, encoding=None) -> Model:
    """The model of one of merge's inputs (STEP text or an already parsed model); a parse error names the input:
    `name` is 'base', 'ours' or 'theirs'."""
    if isinstance(x, (str, bytes, bytearray)):
        try:
            return parse(x, encoding)
        except ParseError as e:
            e.args = (f'{name}: {e.args[0]}',)
            e.input = name
            raise
    if isinstance(x, Model):
        return x
    if isinstance(x, Mapping) and 'entities' in x and 'header' in x:
        return from_map(x)
    raise TypeError(f'{name}: expected STEP text or a parsed model')


def level_of(header):
    """The implementation level of a header (rules 10.2) as (v, cc, raw), or None when it does not read."""
    fd = next((h for h in header if (type_of(h) or b'').upper() == b'FILE_DESCRIPTION'), None)
    parts = None if fd is None else split_record(fd)
    a = None if parts is None or len(parts[1]) < 2 else parts[1][1]
    if a is None or len(a) < 2 or a[:1] != b"'" or a[-1:] != b"'":
        return None
    m = re.fullmatch(r'\s*([0-9]+)\s*;\s*([0-9]+)\s*', string_value(a[1:-1].decode('utf-8', 'surrogateescape')))
    return None if m is None else (int(m.group(1)), int(m.group(2)), a)


def with_level(header, value: bytes):
    """The header with attribute 1 of its FILE_DESCRIPTION set to `value` (rules 8, 10.2)."""
    out = []
    for h in header:
        parts = split_record(h) if (type_of(h) or b'').upper() == b'FILE_DESCRIPTION' else None
        if parts is None or len(parts[1]) < 2:
            out.append(h)
            continue
        attrs = list(parts[1])
        attrs[1] = value
        out.append(parts[0] + b'(' + b','.join(attrs) + b')')
    return out


# ------------------------------------------------------------------------------------------------ output

def _write(header, data_params, eol, body) -> bytes:
    """The file: header, then the statements of body in order, then the trailer (rules 10)."""
    head = [b'ISO-10303-21;', b'HEADER;', *(h + b';' for h in header), b'ENDSEC;', b'DATA' + (data_params or b'') + b';']
    return eol.join(chain(head, body, (b'ENDSEC;', b'END-ISO-10303-21;', b'')))


def _in_id_order(S: Model):
    """Store indexes in ascending id order."""
    return range(S.count) if S.sorted else sorted(range(S.count), key=S.ids.__getitem__)


def serialize(model, eol=None):
    """Writes a model as STEP text in canonical form, entities in ascending id order (rules 10): bytes, or str when
    the model was parsed from str. `eol` overrides the line break."""
    m = model if isinstance(model, Model) else from_map(model)
    stmts = m.stmts
    body = stmts[:m.count] if m.sorted else map(stmts.__getitem__, _in_id_order(m))
    out = _write(m.header, m.data_params, eol or m.eol, body)
    return out.decode('utf-8', 'surrogateescape') if m.is_text else out


# ------------------------------------------------------------------------------------------------ merge

def merge(base, ours, theirs, *, renumber: str = 'ours', set_merge: bool = True, resolve_owner_history: bool = True,
          partial: bool = False, id_floor: int = 0, encodings=None, edition: str = 'lowest',
          strings: str = 'keep') -> dict:
    """Three-way merge of base, ours and theirs (rules 3-10); each is STEP text (bytes or str) or a parsed model.
    New ids are given out above id_floor (rules 4.2); edition and strings: rules 10.2 and 10.3.

    Returns {'ok', 'text', 'conflicts', 'resolved', 'renumbered', 'stats'} like src/ifc3way.js; text is bytes, or str
    when base was given as str, and None when the merge fails (unless partial); renumbered is the list of pairs
    [old id, new id], in ascending order.
    """
    if id_floor > MAX_ID:
        raise IdRangeError(f'id_floor must be at most {MAX_ID}')
    if edition not in ('lowest', 'latest'):
        raise ValueError(f'Unknown edition {edition}')
    if strings not in ('keep', 'escapedutf8', 'rawutf8'):
        raise ValueError(f'Unknown strings {strings}')
    form = strings
    t0 = time.perf_counter()
    enc = encodings or {}
    B, O, T = (parse_input(base, 'base', enc.get('base')), parse_input(ours, 'ours', enc.get('ours')),
               parse_input(theirs, 'theirs', enc.get('theirs')))
    share_statements(O, B)
    share_statements(T, B)
    t1 = time.perf_counter()
    top_in = max(B.max_id, O.max_id, T.max_id)

    same = same_value

    # The output's edition (rules 10.2): the lowest among the inputs, or edition 3 for `latest` and raw strings;
    # raw characters only in edition 3 (10.3).
    level = high = None
    for m in (B, O, T):
        lv = level_of(m.header) or (2, 1, None)
        if level is None or lv[:2] < level[:2]:
            level = lv
        if high is None or lv[:2] > high[:2]:
            high = lv
    if edition == 'latest' or form == 'rawutf8':
        level = high if high[0] >= 4 else (4, 1, b"'4;1'")
    edition3 = level[0] >= 4

    def fixed(s):
        return value_form(s, True, edition3)

    encodings_out = {name: m.encoding or text_info('') for name, m in (('base', B), ('ours', O), ('theirs', T))}

    def counted(S):
        return {'entities': S.count, 'added': 0, 'changed': 0, 'deleted': 0}

    def file_result(found, sides):
        # A merge that stops at whole-file conflicts (rules 9.5): no text, and nothing renumbered or merged.
        found.sort(key=_conflict_key)
        return {'ok': False, 'text': None, 'conflicts': found, 'resolved': [], 'renumbered': [],
                'stats': {'base': {'entities': B.count}, 'ours': sides['ours'], 'theirs': sides['theirs'],
                          'renumbered': 0, 'renumberedSide': None, 'merged': {'entities': 0}, 'maxId': top_in,
                          'attributeMerges': 0, 'setMerges': 0, 'conflicts': len(found), 'resolved': 0,
                          'encodings': encodings_out, 'edition': None, 'reencoded': 0,
                          'ms': {'parse': round((t1 - t0) * 1000),
                                 'merge': round((time.perf_counter() - t1) * 1000), 'serialize': 0}}}

    def file_conflict(section, why, on_ours):
        return _conflict('file', section, None, None, None, None, None, why if on_ours else None,
                         None if on_ours else why)

    # A side whose FILE_SCHEMA differs from base's holds data of another schema (rules 8, 9.5).
    def schema_of(m):
        return next((h for h in m.header if (type_of(h) or b'').upper() == b'FILE_SCHEMA'), None)

    schemas = []
    if schema_of(O) != schema_of(B):
        schemas.append(file_conflict('header', b'schema', True))
    if schema_of(T) != schema_of(B):
        schemas.append(file_conflict('header', b'schema', False))
    if schemas:
        return file_result(schemas, {'ours': counted(O), 'theirs': counted(T)})

    # Guards for STEP ids are taken out of the merge; the highest one is written back where it is needed (rules 4.4).
    g_b, g_o, g_t = guards_of(B), guards_of(O), guards_of(T)
    B0, O0, T0 = B, O, T
    B, O, T = _hide_guards(B, g_b), _hide_guards(O, g_o), _hide_guards(T, g_t)
    guard_floor = max([max(g[1], g[2]) for g in g_b + g_o + g_t], default=0)
    renumber_ours = renumber != 'theirs'
    schema = schema_key(B.header)
    table = set_table(schema)
    SR, SK = (O, T) if renumber_ours else (T, O)
    conflicts, conflict_ids, resolved, conflict_records = [], set(), [], []
    counts = {'attributeMerges': 0, 'setMerges': 0, 'reencoded': 0}
    side = {'ours': {'entities': O.count, 'added': 0, 'changed': 0, 'deleted': 0},
            'theirs': {'entities': T.count, 'added': 0, 'changed': 0, 'deleted': 0}}

    def o_rec(id_):
        j = index_of(O, id_)
        return None if j < 0 else rec_at(O, j)

    def t_rec(id_):
        j = index_of(T, id_)
        return None if j < 0 else rec_at(T, j)

    def owner_ref(S, v):
        # Whether v is $ or a reference to an IFCOWNERHISTORY in store S (rules 5.5).
        if v == b'$':
            return True
        if not is_ref(v):
            return False
        j = index_of(S, int(v[1:]))
        return j >= 0 and (type_of(rec_at(S, j)) or b'').upper() == b'IFCOWNERHISTORY'

    def add_conflict(c):
        conflicts.append(c)
        if c['section'] == 'data':
            conflict_ids.add(c['id'])

    def merge_attributes(section, id_, b, o, t, o_raw, t_raw):
        bs, os_, ts = split_record(b), split_record(o), split_record(t)

        def other_gid():
            # Both sides changed the record, and one of them alone gave it another GlobalId: another instance (5.2).
            return (section == 'data' and len(bs[1]) > 0 and _GLOBAL_ID.fullmatch(bs[1][0]) is not None
                    and (not same(os_[1][0], bs[1][0])) != (not same(ts[1][0], bs[1][0])))

        if (bs is None or os_ is None or ts is None or bs[0] != os_[0] or bs[0] != ts[0]
                or len(bs[1]) != len(os_[1]) or len(bs[1]) != len(ts[1]) or other_gid()):
            add_conflict(_conflict('entity', section, id_, type_of(b), None, None, b, o_raw, t_raw))
            return b if partial else None
        type_, battrs = bs
        attrs = [None] * len(battrs)
        conflict = False
        o_attrs = t_attrs = None
        for i, (bi, oi, ti) in enumerate(zip(battrs, os_[1], ts[1])):
            ob, tb = same(oi, bi), same(ti, bi)
            if ob and tb:
                attrs[i] = bi
                continue
            if ob:
                attrs[i] = ti
                continue
            if tb:
                attrs[i] = oi
                continue
            if same(oi, ti):
                attrs[i] = oi if oi == ti else fixed(oi)
                continue
            if section == 'data' and set_merge and is_set_attribute(table, type_, i):
                v = merge_set(bi, oi, ti)
                if v is not None:
                    attrs[i] = v
                    counts['setMerges'] += 1
                    continue
            if section == 'header' and type_ == b'FILE_NAME' and i == 1:
                fo, ft = value_form(oi), value_form(ti)
                attrs[i] = oi if (fo, oi) > (ft, ti) else ti
                continue
            if o_attrs is None:
                o_attrs = os_[1] if o_raw == o else split_record(o_raw)[1]
                t_attrs = ts[1] if t_raw == t else split_record(t_raw)[1]
            if section == 'data' and resolve_owner_history and (type_.upper() == b'IFCOWNERHISTORY' or (
                    owner_ref(B, bi) and owner_ref(O, o_attrs[i]) and owner_ref(T, t_attrs[i]))):
                # Owner history: the side that keeps its ids wins (rules 5.5).
                attrs[i] = ti if renumber_ours else oi
                c = _conflict('owner-history', section, id_, type_, i, None, bi, o_attrs[i], t_attrs[i],
                              name=attribute_name(schema, section, type_, i))
                c['chosen'] = 'theirs' if renumber_ours else 'ours'
                resolved.append(c)
                continue
            add_conflict(_conflict('attribute', section, id_, type_, i, None, bi, o_attrs[i], t_attrs[i],
                                   name=attribute_name(schema, section, type_, i)))
            conflict = True
            attrs[i] = bi
        if conflict and not partial:
            return None
        if not conflict:
            counts['attributeMerges'] += 1
        return type_ + b'(' + b','.join(attrs) + b')'

    # 1. Additions, collisions and renumbering (rules 4).
    added_o = list(compress(range(O.count), map(lt, lookup(B, O.ids), repeat(0))))
    added_t = list(compress(range(T.count), map(lt, lookup(B, T.ids), repeat(0))))
    if O.skip:
        added_o = [j for j in added_o if j not in O.skip]
    if T.skip:
        added_t = [j for j in added_t if j not in T.skip]
    side['ours']['added'] = len(added_o)
    side['theirs']['added'] = len(added_t)
    # An id both sides added with the same record is one shared addition; a collision is an id both added differently.
    added_r, added_k = (added_o, added_t) if renumber_ours else (added_t, added_o)
    collision = False
    own_r = own_k = 0
    for j in added_r:
        k = index_of(SK, SR.ids[j])
        if k < 0:
            own_r += 1
        elif SK.stmts[k] != SR.stmts[j] and not same(rec_at(SK, k), rec_at(SR, j)):
            collision = True
    for j in added_k:
        if index_of(SR, SK.ids[j]) < 0:
            own_k += 1
    map_ = None
    top_id = max(B.max_id, O.max_id, T.max_id)
    if collision or (own_r > 0 and own_k > 0):
        # With a collision every addition of the renumbered side moves; otherwise all but the shared ones (rules 4.2).
        map_ = {}
        moving = sorted(SR.ids[j] for j in added_r if collision or index_of(SK, SR.ids[j]) < 0)
        nxt = max(B.max_id, SK.max_id, int(id_floor), guard_floor) + 1
        if nxt - 1 + len(moving) > MAX_ID:
            raise IdRangeError('New ids would have more than 15 digits')
        for id_ in moving:
            map_[id_] = nxt
            nxt += 1
        top_id = max(top_id, nxt - 1)

    def moved(id_):
        return map_ is not None and id_ in map_

    # 2. Records present in base (rules 5 and 6). The base entities that neither side touched keep decision BASE;
    #    they are found in bulk, and the rest go through the same steps as in src/ifc3way.js.
    n_b = B.count
    b_stmts = B.stmts
    o_al = list(map(O.stmts.__getitem__, lookup(O, B.ids)))
    t_al = list(map(T.stmts.__getitem__, lookup(T, B.ids)))
    candidates = sorted(set(compress(range(n_b), map(ne, b_stmts, o_al)))
                        | set(compress(range(n_b), map(ne, b_stmts, t_al))))
    decision, strings, touched = {}, {}, []
    if B.skip:
        candidates = [i for i in candidates if i not in B.skip]
        for i in B.skip:
            decision[i] = EXCLUDED
    # Which side alone an output record comes from (1 ours, 2 theirs), for duplicated GlobalIds (rules 9.6).
    origin = {}
    # GlobalIds that a side no longer has where base has them, and has where base has none or another (rules 9.5).
    lost, got = ({}, {}), ({}, {})

    def track(n, id_, b, r):
        gb, gr = gid_of(b), None if r is None else gid_of(r)
        if gb == gr:
            return
        if gb is not None:
            lost[n][gb] = id_
        if gr is not None:
            got[n][gr] = id_

    deletions = 0
    kept = n_b - len(B.skip or ())
    for i in candidates:
        id_ = B.ids[i]
        b = rec_at(B, i)
        o_raw = None if o_al[i] is None else stmt_record(o_al[i])
        t_raw = None if t_al[i] is None else stmt_record(t_al[i])
        oc = o_raw is not None and o_al[i] != b_stmts[i] and not same(o_raw, b)
        tc = t_raw is not None and t_al[i] != b_stmts[i] and not same(t_raw, b)
        if o_raw is None:
            side['ours']['deleted'] += 1
        elif oc:
            side['ours']['changed'] += 1
        if t_raw is None:
            side['theirs']['deleted'] += 1
        elif tc:
            side['theirs']['changed'] += 1
        if o_raw is None or oc:
            track(0, id_, b, o_raw)
        if t_raw is None or tc:
            track(1, id_, b, t_raw)
        o, t, o_new, t_new = o_raw, t_raw, False, False
        if map_ is not None:
            if renumber_ours:
                if oc:
                    o, o_new = rewrite_refs(o, map_)
            elif tc:
                t, t_new = rewrite_refs(t, map_)
        if o is None or t is None:
            kept -= 1
            if o is None and t is None or not (tc if o is None else oc):
                decision[i] = DELETED
                deletions += 1
                continue
            add_conflict(_conflict('delete-modify', 'data', id_, type_of(b), None, None, b, o_raw, t_raw))
            conflict_records.append((id_, b, o_raw, t_raw))
            decision[i] = BASE if partial else EXCLUDED
            if partial:
                kept += 1
                touched.append(i)
            continue
        if not oc and not tc:  # written in other forms only: base stays (rules 5.2)
            continue
        touched.append(i)
        # A change made on one side only that gives the record another GlobalId, or another class without a
        # GlobalId, reads as another instance on the same id, given after a deletion: a conflict (rules 5.1).
        one = t_raw if not oc else o_raw if not tc else None
        if one is not None and reborn(b, one):
            add_conflict(_conflict('entity', 'data', id_, type_of(b), None, None, b, o_raw, t_raw))
            conflict_records.append((id_, b, o_raw, t_raw))
            if partial:
                decision[i] = BASE
            else:
                decision[i] = EXCLUDED
                kept -= 1
                touched.pop()
            continue
        if not oc:
            if t_new:
                strings[i] = t
                decision[i] = STRING
            else:
                decision[i] = THEIRS
            origin[i] = 2
            continue
        if not tc or same(o, t):
            if tc and o != t:
                strings[i] = fixed(o)
                decision[i] = STRING
            elif o_new:
                strings[i] = o
                decision[i] = STRING
            else:
                decision[i] = OURS
            if not tc:
                origin[i] = 1
            continue
        before = len(conflicts)
        m = merge_attributes('data', id_, b, o, t, o_raw, t_raw)
        if len(conflicts) > before:
            conflict_records.append((id_, b, o_raw, t_raw))
        if m is None:
            decision[i] = EXCLUDED
            kept -= 1
            touched.pop()
        else:
            strings[i] = m
            decision[i] = STRING

    # A side on which most GlobalIds that it shares with base sit at other ids is no edit in place of base: one
    # conflict on the whole file, and nothing else is merged (rules 9.5).
    rooted = -1
    rewritten = []
    for n, S, added in ((0, O, added_o), (1, T, added_t)):
        for j in added:
            g = gid_of(rec_at(S, j))
            if g is not None:
                got[n][g] = S.ids[j]
        away = sum(1 for g in got[n] if g in lost[n])
        if not away:
            continue
        if rooted < 0:
            rooted = sum(1 for i in range(n_b) if (not B.skip or i not in B.skip) and gid_of(rec_at(B, i)) is not None)
        if away * 2 > rooted - len(lost[n]) + away:
            rewritten.append(file_conflict('data', b'rewritten', n == 0))
    if rewritten:
        return file_result(rewritten, side)

    def base_record(i, d):
        if d == STRING:
            return strings[i]
        if d == OURS:
            return stmt_record(o_al[i])
        if d == THEIRS:
            return stmt_record(t_al[i])
        return rec_at(B, i)

    # 3. Added records (rules 4), sorted by their output id.
    adds = []  # (output id, store, index, rewrite, fixed form)
    for j in added_r:
        id_ = SR.ids[j]
        k = -1 if moved(id_) else index_of(SK, id_)
        adds.append((map_[id_] if moved(id_) else id_, SR, j, map_ is not None,
                     k >= 0 and SK.stmts[k] != SR.stmts[j]))
    for j in added_k:
        id_ = SK.ids[j]
        if moved(id_) or index_of(SR, id_) < 0:
            adds.append((id_, SK, j, False, False))
        # otherwise a shared addition, written once from the renumbered side's copy
    adds.sort(key=itemgetter(0))

    def add_record(x):
        rec = rec_at(x[1], x[2])
        rec = rewrite_refs(rec, map_)[0] if x[3] else rec
        return fixed(rec) if x[4] else rec

    def shared(id_):
        return not moved(id_) and index_of(O, id_) >= 0 and index_of(T, id_) >= 0

    # 4. References to deleted entities, in records that a side added or changed (rules 7).
    if deletions > 0:
        seen = set()

        def check(id_, rec, report):
            def visit(ref, attr):
                j = index_of(B, ref)
                if j < 0 or decision.get(j) != DELETED or ref in conflict_ids:
                    return
                key = (id_, attr, ref)
                if key in seen:
                    return
                seen.add(key)
                rid, vb, vo, vt = report()
                by_ours, by_theirs = index_of(O, ref) < 0, index_of(T, ref) < 0
                conflicts.append(_conflict('reference-to-deleted', 'data', rid, type_of(rec), attr, ref,
                                           attr_of(vb, attr), attr_of(vo, attr), attr_of(vt, attr),
                                           'both' if by_ours and by_theirs else 'ours' if by_ours else 'theirs',
                                           attribute_name(schema, 'data', type_of(rec), attr)))
            for_each_ref(rec, visit)

        for i in touched:
            id_ = B.ids[i]
            if id_ in conflict_ids:
                continue
            check(id_, base_record(i, decision[i]), lambda id_=id_, i=i: (id_, rec_at(B, i), o_rec(id_), t_rec(id_)))
        # Records in conflict: each side's own version (rules 7).
        for id_, b, o_raw, t_raw in conflict_records:
            for rec in (o_raw, t_raw):
                if rec is not None:
                    check(id_, rec, lambda id_=id_, b=b, o_raw=o_raw, t_raw=t_raw: (id_, b, o_raw, t_raw))
        for x in adds:
            def report(x=x):
                orig = x[1].ids[x[2]]
                rec = rec_at(x[1], x[2])
                both = shared(orig)
                if x[1] is O:
                    return orig, None, rec, t_rec(orig) if both else None
                return orig, None, o_rec(orig) if both else None, rec
            check(x[0], add_record(x), report)

    # A GlobalId that a record from one side and a record from the other side both have in the result (rules 9.6).
    # Records that both files have, or that a side's file already held twice, are left alone: they were not made by
    # the merge. So is a changed record that had the GlobalId in base: the other side kept it, so that side's file
    # held both records.
    by_side = ({}, {})
    for i, n in origin.items():
        id_ = B.ids[i]
        rec = o_rec(id_) if n == 1 else t_rec(id_)
        g = gid_of(rec)
        if g is not None and g != gid_of(rec_at(B, i)):
            by_side[n - 1].setdefault(g, []).append((id_, rec))
    for x in adds:
        orig = x[1].ids[x[2]]
        if x[1] is SR and not moved(orig) and index_of(SK, orig) >= 0:
            continue  # shared: in both files
        rec = rec_at(x[1], x[2])
        g = gid_of(rec)
        if g is not None:
            by_side[0 if x[1] is O else 1].setdefault(g, []).append((orig, rec))
    twins = []
    for g, os_list in by_side[0].items():
        for oid, orec in os_list:
            for tid, trec in by_side[1].get(g, ()):
                twins.append((max(oid, tid), min(oid, tid), oid, orec, trec))
    twins.sort(key=itemgetter(0, 1, 2))
    for hi, lo, _, orec, trec in twins:
        conflicts.append(_conflict('duplicate-globalid', 'data', hi, None, 0, lo, None, orec, trec))
    # A changed record in a delete-modify conflict is not in the result. The records of the deleting side that would
    # share its GlobalId if it were kept are named, as 9.6 would count them (rules 9.1).
    kept_raw = {id_: t_raw if o_raw is None else o_raw for id_, _, o_raw, t_raw in conflict_records}
    for c in conflicts:
        if c['kind'] != 'delete-modify' or c['section'] != 'data':
            continue
        g = gid_of(kept_raw[c['id']])
        found = None if g is None else by_side[0 if c['deletedBy'] == 'ours' else 1].get(g)
        if found:
            gid = g[1:-1].decode('ascii')
            c['duplicateIfKept'] = sorted(({'id': i, 'side': c['deletedBy'], 'globalId': gid} for i, _ in found),
                                          key=itemgetter('id'))

    # 5. Header (rules 8).
    held = level_of(B.header) or level_of(O.header) or level_of(T.header)
    neutral = None if held is None else held[2]
    hb_keys, hb = keyed(B.header if neutral is None else with_level(B.header, neutral))
    ho_keys, ho = keyed(O.header if neutral is None else with_level(O.header, neutral))
    ht_keys, ht = keyed(T.header if neutral is None else with_level(T.header, neutral))
    header = []
    for key in hb_keys:
        b, o, t = hb[key], ho.get(key), ht.get(key)
        oc = o is not None and not same(o, b)
        tc = t is not None and not same(t, b)
        if o is None or t is None:
            if o is None and t is None or not (tc if o is None else oc):
                continue
            add_conflict(_conflict('delete-modify', 'header', key, type_of(b), None, None, b, o, t))
            if partial:
                header.append(b)
            continue
        r = (b if not oc and not tc else t if not oc else o if not tc else (o if o == t else fixed(o)) if same(o, t)
             else merge_attributes('header', key, b, o, t, o, t))
        if r is not None:
            header.append(r)
    added_keys = [k for k in ho_keys if k not in hb] + [k for k in ht_keys if k not in hb and k not in ho]
    for key in sorted(added_keys):
        o, t = ho.get(key), ht.get(key)
        if o is not None and t is not None and not same(o, t):
            add_conflict(_conflict('entity', 'header', key, type_of(o), None, None, None, o, t))
            continue
        header.append((fixed(o) if t is not None and o != t else o) if o is not None else t)
    # The edition's needs (rules 10.2): parameters of DATA and three header records of edition 2.
    needs = bool(B.data_params) or any((type_of(h) or b'').upper() in (b'FILE_POPULATION', b'SECTION_LANGUAGE',
                                                                         b'SECTION_CONTEXT') for h in header)
    if needs and level[:2] < (3, 1):
        level = (3, 1, b"'3;1'")
    level_text = b"'2;1'" if level[2] is None else level[2]
    has_level = any((type_of(h) or b'').upper() == b'FILE_DESCRIPTION' for h in header)
    out_header = with_level(header, level_text) if has_level else header

    # 6. Partial output: deleted entities that conflicts still refer to are restored from base (rules 9.3).
    if partial and conflicts:
        work = []

        def restore(ref, attr=None):
            nonlocal kept
            j = index_of(B, ref)
            if j >= 0 and decision.get(j) == DELETED:
                decision[j] = BASE
                kept += 1
                work.append(rec_at(B, j))

        for id_ in list(conflict_ids):
            i = index_of(B, id_)
            if i >= 0:
                for_each_ref(base_record(i, decision.get(i, BASE)), restore)
        for c in list(conflicts):
            if c['kind'] == 'reference-to-deleted':
                restore(c['ref'])
        while work:
            for_each_ref(work.pop(), restore)

    # 7. The highest guard is written, unchanged and at its id, when the result's other records stay below what it
    #    protects (rules 4.4).
    best = None  # (id, value, index, model)
    for found, S in ((g_b, B0), (g_o, O0), (g_t, T0)):
        for i, gid_, value in found:
            a = max(gid_, value)
            z = -1 if best is None else max(best[0], best[1])
            if best is None or a > z or (a == z and (gid_ > best[0] or (gid_ == best[0] and (
                    value > best[1] or (value == best[1] and rec_at(S, i) > rec_at(best[3], best[2])))))):
                best = (gid_, value, i, S)
    if best is not None:
        def kept_at(i):
            return i >= 0 and decision.get(i, BASE) not in (DELETED, EXCLUDED)

        top = adds[-1][0] if adds else 0
        order = range(n_b - 1, -1, -1) if B.sorted else sorted(range(n_b), key=B.ids.__getitem__, reverse=True)
        for i in order:
            if B.ids[i] <= top:
                break
            if (not B.skip or i not in B.skip) and kept_at(i):
                top = B.ids[i]
                break
        taken = kept_at(index_of(B, best[0])) or any(x[0] == best[0] for x in adds)
        if top < max(best[1], best[0]) and not taken:
            adds.append((best[0], best[3], best[2], False, False))
            adds.sort(key=itemgetter(0))

    conflicts.sort(key=_conflict_key)
    resolved.sort(key=_conflict_key)
    t2 = time.perf_counter()
    ok = not conflicts
    text = None
    if ok or partial:
        body = list(b_stmts[:n_b]) if B.sorted else [b_stmts[i] for i in _in_id_order(B)]
        if decision:
            pos = range(n_b) if B.sorted else {i: p for p, i in enumerate(_in_id_order(B))}
            for i, d in decision.items():
                p = pos[i]
                if d == DELETED or d == EXCLUDED:
                    body[p] = None
                elif d == STRING:
                    body[p] = b'#%d=%s;' % (B.ids[i], strings[i])
                elif d == OURS:
                    body[p] = o_al[i]
                elif d == THEIRS:
                    body[p] = t_al[i]
            body = list(filter(None, body))
        if adds:
            new = [b'#%d=%s;' % (x[0], add_record(x)) if x[3] or x[4] or x[0] != x[1].ids[x[2]] else x[1].stmts[x[2]]
                   for x in adds]
            if adds[0][0] > B.max_id:
                body.extend(new)
            else:  # additions among base's ids: merge the two sorted sequences by id
                ids = map(lambda s: int(s[1:s.index(b'=')]), body)
                pairs = sorted(chain(zip(ids, body), zip(map(itemgetter(0), adds), new)), key=itemgetter(0))
                body = list(map(itemgetter(1), pairs))
        if form != 'keep':  # every string written again (rules 10.3)
            raw = form == 'rawutf8'
            out_header = [rewrite_strings(h, raw, counts) for h in out_header]
            body = [rewrite_strings(s, raw, counts) for s in body]
        text = _write(out_header, B.data_params, B.eol, body)
        if form == 'keep' and not edition3 and not text.isascii():  # raw characters below edition 3 (rules 10.3)
            out_header = [escape_raw(h, counts) for h in out_header]
            body = [s if s.isascii() else escape_raw(s, counts) for s in body]
            text = _write(out_header, B.data_params, B.eol, body)
        if B.is_text:
            text = text.decode('utf-8', 'surrogateescape')
    t3 = time.perf_counter()
    return {
        'ok': ok, 'text': text, 'conflicts': conflicts, 'resolved': resolved,
        'renumbered': [] if map_ is None else [[a, b] for a, b in map_.items()],
        'stats': {
            'base': {'entities': n_b}, 'ours': side['ours'], 'theirs': side['theirs'],
            'renumbered': 0 if map_ is None else len(map_),
            'renumberedSide': None if map_ is None else ('ours' if renumber_ours else 'theirs'),
            'merged': {'entities': kept + len(adds)}, 'maxId': top_id,
            'attributeMerges': counts['attributeMerges'], 'setMerges': counts['setMerges'], 'conflicts': len(conflicts), 'resolved': len(resolved),
            'encodings': encodings_out,
            'edition': string_value(level_text[1:-1].decode('utf-8', 'surrogateescape')) if has_level else None,
            'reencoded': counts['reencoded'],
            'ms': {'parse': round((t1 - t0) * 1000), 'merge': round((t2 - t1) * 1000),
                   'serialize': round((t3 - t2) * 1000)},
        },
    }


# ------------------------------------------------------------------------------------------------ align

_MASK_TOKENS = re.compile(rb"'[^']*'|#([0-9]+)")


def _masked(rec: bytes):
    """A record's masked text (rules 14), with every reference outside strings written as `#`, and its references in
    order."""
    refs = []

    def repl(m):
        if m.group(1) is None:
            return m.group(0)
        refs.append(int(m.group(1)))
        return b'#\0'

    return _MASK_TOKENS.sub(repl, rec), refs


def _map_refs(rec: bytes, fn) -> bytes:
    """The record with every reference outside strings written as fn(id) (bytes); a reference stays where fn gives
    None."""
    if b'#' not in rec:
        return rec

    def repl(m):
        if m.group(1) is None:
            return m.group(0)
        to = fn(int(m.group(1)))
        return m.group(0) if to is None else b'#' + to

    return _MASK_TOKENS.sub(repl, rec)


def align(base, side, *, id_floor: int = 0, encodings=None, with_map: bool = False, as_model: bool = False,
          on_progress=None) -> dict:
    """Aligns a side that was written anew to base (rules 14): each side record that can be shown to be a base
    instance moves to that instance's id, every other one to a new id above all ids. Returns {'text', 'stats'}; text
    is bytes, or str when the side was given as str. with_map adds 'map', [side id, new id] for every side record in
    ascending side ids; as_model gives the aligned side as 'model' (for merge) and text None; on_progress is called
    with the share done, from 0 to 1."""
    if id_floor > MAX_ID:
        raise IdRangeError(f'id_floor must be at most {MAX_ID}')
    enc = encodings or {}
    progress = on_progress or (lambda share: None)
    B, Sd = parse_input(base, 'base', enc.get('base')), parse_input(side, 'side', enc.get('side'))
    progress(0.1)
    gB, gS = guards_of(B), guards_of(Sd)
    SB, SS = _hide_guards(B, gB), _hide_guards(Sd, gS)
    nB, nS = SB.count, SS.count
    skipB, skipS = SB.skip or (), SS.skip or ()
    recsB = [None if i in skipB else rec_at(SB, i) for i in range(nB)]
    recsS = [None if i in skipS else rec_at(SS, i) for i in range(nS)]

    def at(S, skip, id_):
        i = index_of(S, id_)
        return -1 if i < 0 or i in skip else i

    pairB, pairS = [-1] * nB, [-1] * nS
    blockedB, blockedS = bytearray(nB), bytearray(nS)
    stats = {'pairs': {'globalId': 0, 'references': 0, 'loose': 0}, 'unpaired': {'base': 0, 'side': 0},
             'blocked': {'base': 0, 'side': 0}, 'contradicted': 0, 'maxId': 0}

    def block(blocked, i, key):
        if not blocked[i]:
            blocked[i] = 1
            stats['blocked'][key] += 1

    # 14.1 Rooted pairs: a GlobalId that begins exactly one record in each file.
    def gids(recs):
        m = {}
        for i, rec in enumerate(recs):
            if rec is not None:
                g = gid_of(rec)
                if g is not None:
                    m[g] = -1 if g in m else i
        return m

    by_gid_s = gids(recsS)
    front = []
    for g, b in gids(recsB).items():
        s = by_gid_s.get(g)
        if b >= 0 and s is not None and s >= 0:
            pairB[b], pairS[s] = s, b
            front += (b, s)
            stats['pairs']['globalId'] += 1

    # 14.2 Pairs through references, in rounds; every proposal of a round is read before any is decided.
    def rounds(pairs):
        known = []  # the references of pairs found through references, kept from their test
        while pairs:
            propB, propS = {}, {}  # index -> partner, or -1 when named with two partners

            def propose_refs(ra, rb):
                for x_id, y_id in zip(ra, rb):
                    x, y = at(SB, skipB, x_id), at(SS, skipS, y_id)
                    if x < 0 or y < 0 or pairB[x] == y:
                        continue
                    px, py = propB.get(x), propS.get(y)
                    propB[x] = y if px is None or px == y else -1
                    propS[y] = x if py is None or py == x else -1

            for k in range(0, len(pairs), 2):
                if k // 2 < len(known):
                    propose_refs(*known[k // 2])
                    continue
                xb, ys = recsB[pairs[k]], recsS[pairs[k + 1]]
                mx, ra = _masked(xb)
                my, rb = _masked(ys)
                if mx == my:
                    propose_refs(ra, rb)
                    continue
                if xb[:1] == b'(' or ys[:1] == b'(':
                    continue
                px, py = split_record(xb), split_record(ys)
                if px is None or py is None or px[0].upper() != py[0].upper() or len(px[1]) != len(py[1]):
                    continue
                for ax, ay in zip(px[1], py[1]):
                    max_, rax = _masked(ax)
                    may, ray = _masked(ay)
                    if max_ == may and rax:
                        propose_refs(rax, ray)
            nxt, nxt_known = [], []
            for x, y in propB.items():
                if y < 0:
                    block(blockedB, x, 'base')
                    continue
                if propS[y] != x:
                    continue  # y is named with two partners: blocked below
                if pairB[x] >= 0 or pairS[y] >= 0:
                    stats['contradicted'] += 1
                    continue
                if blockedB[x] or blockedS[y]:
                    continue
                xb, ys = recsB[x], recsS[y]
                if gid_of(xb) is not None or gid_of(ys) is not None:
                    continue
                mx, ra = _masked(xb)
                my, rb = _masked(ys)
                if mx != my:  # equal masked texts have the same type names, and so the same class
                    continue
                pairB[x], pairS[y] = y, x
                stats['pairs']['references'] += 1
                nxt += (x, y)
                nxt_known.append((ra, rb))
            for y, x in propS.items():
                if x < 0:
                    block(blockedS, y, 'side')
            pairs, known = nxt, nxt_known

    rounds(front)
    progress(0.5)

    # 14.3 Loose records: nothing in their own file refers to them; paired by a key that is unique in both files.
    def referenced(S, skip, recs):
        r = bytearray(len(recs))
        for i, rec in enumerate(recs):
            if rec is not None and b'#' in rec:
                for m in _MASK_TOKENS.finditer(rec):
                    if m.group(1) is not None:
                        k = at(S, skip, int(m.group(1)))
                        if k >= 0 and k != i:
                            r[k] = 1
        return r

    refB, refS = referenced(SB, skipB, recsB), referenced(SS, skipS, recsS)
    while True:
        keysB, keysS = {}, {}
        for x, rec in enumerate(recsB):
            if rec is None or refB[x] or pairB[x] >= 0 or blockedB[x] or gid_of(rec) is not None:
                continue
            key = _map_refs(rec, lambda id_: b'%d' % id_ if (k := at(SB, skipB, id_)) >= 0 and pairB[k] >= 0 else b'?')
            keysB[key] = -1 if key in keysB else x
        for y, rec in enumerate(recsS):
            if rec is None or refS[y] or pairS[y] >= 0 or blockedS[y] or gid_of(rec) is not None:
                continue
            key = _map_refs(rec, lambda id_: b'%d' % SB.ids[pairS[k]] if (k := at(SS, skipS, id_)) >= 0 and pairS[k] >= 0
                            else b'?')
            keysS[key] = -1 if key in keysS else y
        found = []
        for key, y in keysS.items():
            x = keysB.get(key)
            if y >= 0 and x is not None and x >= 0:
                pairB[x], pairS[y] = y, x
                stats['pairs']['loose'] += 1
                found += (x, y)
        if not found:
            break
        rounds(found)

    progress(0.7)
    # 14.5 Ids: a paired side record takes its base id, the others new ids above M in ascending order of their ids.
    top = max(B.max_id, Sd.max_id, id_floor if id_floor > 0 else 0)
    for g in gB + gS:
        top = max(top, g[1], g[2])
    new_id = [0] * nS
    nxt_id = top
    for y in _in_id_order(SS):
        if y in skipS:
            continue
        if pairS[y] >= 0:
            new_id[y] = SB.ids[pairS[y]]
        else:
            nxt_id += 1
            new_id[y] = nxt_id
    if nxt_id > MAX_ID:
        raise IdRangeError('New ids would have more than 15 digits')
    stats['unpaired']['side'] = sum(1 for y in range(nS) if recsS[y] is not None and pairS[y] < 0)
    stats['unpaired']['base'] = sum(1 for x in range(nB) if recsB[x] is not None and pairB[x] < 0)
    stats['maxId'] = nxt_id

    def moved(id_):
        k = at(SS, skipS, id_)
        return None if k < 0 else b'%d' % new_id[k]

    body = [b'#%d=%s;' % (new_id[pairB[x]], _map_refs(recsS[pairB[x]], moved))
            for x in _in_id_order(SB) if x not in skipB and pairB[x] >= 0]
    body += [b'#%d=%s;' % (new_id[y], _map_refs(recsS[y], moved))
             for y in _in_id_order(SS) if y not in skipS and pairS[y] < 0]
    progress(0.95)
    text = _write(Sd.header, Sd.data_params, Sd.eol, body)
    del body
    out = {'text': None, 'stats': stats}
    if with_map:
        out['map'] = [[SS.ids[y], new_id[y]] for y in _in_id_order(SS) if y not in skipS]
    if as_model:
        out['model'] = parse(text)
        out['model'].encoding = Sd.encoding
    else:
        out['text'] = text.decode('utf-8', 'surrogateescape') if Sd.is_text else text
    progress(1)
    return out
