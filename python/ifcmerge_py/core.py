"""
IfcMerge for Python: a simple three-way merge of IFC STEP data (ISO 10303-21), entity instance by entity instance.

The rules it implements are written down in docs/rules.md; section numbers in the comments refer to that file. The
structure follows src/ifcmerge.js function by function, under the same names in snake_case, so that a reviewer can
read the two side by side. Where the Python differs, it is to let the C parts of the standard library (bytes methods,
re, array, map) do the work per entity:

- a model keeps one bytes object per entity, its canonical statement b'#id=RECORD;', in file order, with the ids in an
  array and a dense id table (or a dict when ids are sparse); a file laid out one statement per line, as writers do, is
  read with one regular expression, other files statement by statement as in the JavaScript;
- the merge finds the base entities that a side changed or deleted in bulk, and applies the per-record rules of
  src/ifcmerge.js only to those;
- the output is joined from the statements in one step.

The method follows the ifcmerge whitepaper (see README.md); no code was taken from ifcmerge.
"""
from __future__ import annotations

import copy
import re
import time
from array import array
from collections import deque
from collections.abc import Mapping
from itertools import chain, compress, islice, repeat
from operator import itemgetter, lt, ne

VERSION = '0.2.0'

# Byte values.
HASH, QUOTE, OPEN, CLOSE, STAR, COMMA, SLASH, SEMI, EQUALS = b"#'()*,/;="

# Merge decisions per base entity.
BASE, OURS, THEIRS, STRING, DELETED, EXCLUDED = range(6)

# Whitespace is every byte with code 32 or lower (rules 2.2).
WHITESPACE = bytes(range(33))


class ParseError(ValueError):
    """A file that breaks rules 2; `line` tells where, and `input` which of base, ours and theirs (in merge)."""

    def __init__(self, message: str, line: int):
        super().__init__(f'{message} (line {line})')
        self.code = 'IFCMERGE_PARSE'
        self.line = line
        self.input = None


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
                 'may_guard', 'guards', 'skip', 'shared_with')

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
    ids = array('q', m['entities'].keys())
    stmts = [b'#%d=%s;' % (i, enc(r)) for i, r in m['entities'].items()]
    model = Model([enc(h) for h in m['header']], enc(m.get('data_params', b'')), enc(m.get('eol', b'\n')), stmts, ids, True)
    return finish_store(model, lambda i: 0)


# ------------------------------------------------------------------------------------------------ parser

_REC = rb"[A-Za-z0-9_]*\([^;'/\x00-\x20]*(?:'[^']*'[^;'/\x00-\x20]*)*\)"
_STMT = re.compile(rb"[\x00-\x20]*(#([1-9][0-9]*|0)=" + _REC + rb";)")


_FAST_PIECE = 32 << 20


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
    def __init__(self):
        self._chunks = []

    def push(self, chunk):
        """Adds a piece of the file (bytes or str; all pieces of the same kind)."""
        self._chunks.append(chunk)

    def end(self) -> Model:
        """Reads the collected pieces and returns the model."""
        if not self._chunks:
            return _parse(b'', False)
        if isinstance(self._chunks[0], str):
            return _parse(''.join(self._chunks).encode('utf-8', 'surrogateescape'), True)
        return _parse(b''.join(self._chunks), False)


def create_parser() -> _Parser:
    """A parser fed with push(chunk) and finished with end(). Unlike src/ifcmerge.js it collects the pieces and reads
    them at end(), because Python reads a whole file in one call and the fast path needs the text in one piece."""
    return _Parser()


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


def parse(text) -> Model:
    """Parses a STEP file, given as bytes or str, into a model (rules 2)."""
    if isinstance(text, str):
        return _parse(text.encode('utf-8', 'surrogateescape'), True)
    return _parse(bytes(text), False)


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
    upper case, written b'(A,B)' (rules 5.1). Only ASCII letters change case, as in src/ifcmerge.js."""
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


# Membership sets of IFC2X3, IFC4 and IFC4X3, as the schemas declare them (rules 5.4).
# BEGIN SET ATTRIBUTES
# Generated by tools/set_attributes.py from buildingSMART's EXPRESS schemas; do not edit by hand. Each
# table lists, per entity, the indexes of its membership sets (docs/rules.md 5.4). Sources, (c) buildingSMART
# International Limited, used in software development with attribution: IFC2X3 and IFC4 from
# reference_schemas/ in github.com/buildingSMART/IFC4.3.x-development, IFC4X3 from annex A of the IFC 4.3
# documentation.
#   IFC2X3: schema IFC2X3, file IFC2X3_TC1.exp
#   IFC4: schema IFC4, file IFC4_ADD2_TC1.exp
#   IFC4X3: schema IFC4X3_ADD2_DEV_20260526, file IFC4X3_ADD2_DEV_20260526.exp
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
# END SET ATTRIBUTES

_TABLES = {}
_SCHEMA_ID = re.compile(rb"^[^(]*\(\('([^']*)'")


def set_table(header):
    """The set table of the schema that a header's FILE_SCHEMA names, as {type: set(index)}, or None (rules 5.4)."""
    rec = next((h for h in header if (type_of(h) or b'').upper() == b'FILE_SCHEMA'), None)
    m = None if rec is None else _SCHEMA_ID.match(rec)
    id_ = b'' if m is None else m.group(1).upper()
    key = ('IFC2X3' if id_.startswith(b'IFC2X3') else 'IFC4X3' if id_.startswith(b'IFC4X3')
           else 'IFC4' if id_ == b'IFC4' else None)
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


def _conflict(kind, section, id_, entity, attribute, ref, base, ours, theirs, deleted_by=None):
    if kind == 'delete-modify':  # the side that no longer has the record deleted it
        deleted_by = 'ours' if ours is None else 'theirs'
    return {'kind': kind, 'section': section, 'id': id_ if section == 'data' else _str(id_), 'entity': _str(entity),
            'attribute': attribute, 'ref': ref, 'base': _str(base), 'ours': _str(ours), 'theirs': _str(theirs),
            'deletedBy': deleted_by}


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


def parse_input(x, name: str) -> Model:
    """The model of one of merge's inputs (STEP text or an already parsed model); a parse error names the input:
    `name` is 'base', 'ours' or 'theirs'."""
    if isinstance(x, (str, bytes, bytearray)):
        try:
            return parse(x)
        except ParseError as e:
            e.args = (f'{name}: {e.args[0]}',)
            e.input = name
            raise
    if isinstance(x, Model):
        return x
    if isinstance(x, Mapping) and 'entities' in x and 'header' in x:
        return from_map(x)
    raise TypeError(f'{name}: expected STEP text or a parsed model')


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
          partial: bool = False, id_floor: int = 0) -> dict:
    """Three-way merge of base, ours and theirs (rules 3-10); each is STEP text (bytes or str) or a parsed model.
    New ids are given out above id_floor (rules 4.2).

    Returns {'ok', 'text', 'conflicts', 'resolved', 'renumbered', 'stats'} like src/ifcmerge.js; text is bytes, or str
    when base was given as str, and None when the merge fails (unless partial); renumbered is the list of pairs
    [old id, new id], in ascending order.
    """
    t0 = time.perf_counter()
    B, O, T = parse_input(base, 'base'), parse_input(ours, 'ours'), parse_input(theirs, 'theirs')
    share_statements(O, B)
    share_statements(T, B)
    t1 = time.perf_counter()
    top_in = max(B.max_id, O.max_id, T.max_id)

    def counted(S):
        return {'entities': S.count, 'added': 0, 'changed': 0, 'deleted': 0}

    def file_result(found, sides):
        # A merge that stops at whole-file conflicts (rules 9.5): no text, and nothing renumbered or merged.
        found.sort(key=_conflict_key)
        return {'ok': False, 'text': None, 'conflicts': found, 'resolved': [], 'renumbered': [],
                'stats': {'base': {'entities': B.count}, 'ours': sides['ours'], 'theirs': sides['theirs'],
                          'renumbered': 0, 'renumberedSide': None, 'merged': {'entities': 0}, 'maxId': top_in,
                          'attributeMerges': 0, 'setMerges': 0, 'conflicts': len(found), 'resolved': 0,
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
    table = set_table(B.header)
    SR, SK = (O, T) if renumber_ours else (T, O)
    conflicts, conflict_ids, resolved, conflict_records = [], set(), [], []
    counts = {'attributeMerges': 0, 'setMerges': 0}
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
                    and (os_[1][0] != bs[1][0]) != (ts[1][0] != bs[1][0]))

        if (bs is None or os_ is None or ts is None or bs[0] != os_[0] or bs[0] != ts[0]
                or len(bs[1]) != len(os_[1]) or len(bs[1]) != len(ts[1]) or other_gid()):
            add_conflict(_conflict('entity', section, id_, type_of(b), None, None, b, o_raw, t_raw))
            return b if partial else None
        type_, battrs = bs
        attrs = [None] * len(battrs)
        conflict = False
        o_attrs = t_attrs = None
        for i, (bi, oi, ti) in enumerate(zip(battrs, os_[1], ts[1])):
            if oi == bi or oi == ti:
                attrs[i] = ti
                continue
            if ti == bi:
                attrs[i] = oi
                continue
            if section == 'data' and set_merge and is_set_attribute(table, type_, i):
                v = merge_set(bi, oi, ti)
                if v is not None:
                    attrs[i] = v
                    counts['setMerges'] += 1
                    continue
            if section == 'header' and type_ == b'FILE_NAME' and i == 1:
                attrs[i] = oi if oi > ti else ti
                continue
            if o_attrs is None:
                o_attrs = os_[1] if o_raw == o else split_record(o_raw)[1]
                t_attrs = ts[1] if t_raw == t else split_record(t_raw)[1]
            if section == 'data' and resolve_owner_history and (type_.upper() == b'IFCOWNERHISTORY' or (
                    owner_ref(B, bi) and owner_ref(O, o_attrs[i]) and owner_ref(T, t_attrs[i]))):
                # Owner history: the side that keeps its ids wins (rules 5.5).
                attrs[i] = ti if renumber_ours else oi
                c = _conflict('owner-history', section, id_, type_, i, None, bi, o_attrs[i], t_attrs[i])
                c['chosen'] = 'theirs' if renumber_ours else 'ours'
                resolved.append(c)
                continue
            add_conflict(_conflict('attribute', section, id_, type_, i, None, bi, o_attrs[i], t_attrs[i]))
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
        elif SK.stmts[k] != SR.stmts[j]:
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
        for id_ in moving:
            map_[id_] = nxt
            nxt += 1
        top_id = max(top_id, nxt - 1)

    def moved(id_):
        return map_ is not None and id_ in map_

    # 2. Records present in base (rules 5 and 6). The base entities that neither side touched keep decision BASE;
    #    they are found in bulk, and the rest go through the same steps as in src/ifcmerge.js.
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
        oc = o_raw is not None and o_al[i] != b_stmts[i]
        tc = t_raw is not None and t_al[i] != b_stmts[i]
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
        if not tc or o == t:
            if o_new:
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
    adds = []  # (output id, store, index, rewrite)
    for j in added_r:
        id_ = SR.ids[j]
        adds.append((map_[id_] if moved(id_) else id_, SR, j, map_ is not None))
    for j in added_k:
        id_ = SK.ids[j]
        if moved(id_) or index_of(SR, id_) < 0:
            adds.append((id_, SK, j, False))
        # otherwise a shared addition, written once from the renumbered side's copy
    adds.sort(key=itemgetter(0))

    def add_record(x):
        rec = rec_at(x[1], x[2])
        return rewrite_refs(rec, map_)[0] if x[3] else rec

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
                                           'both' if by_ours and by_theirs else 'ours' if by_ours else 'theirs'))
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
    # the merge.
    by_side = ({}, {})

    def note(n, id_, rec):
        g = gid_of(rec)
        if g is not None:
            by_side[n].setdefault(g, []).append((id_, rec))

    for i, n in origin.items():
        id_ = B.ids[i]
        note(n - 1, id_, o_rec(id_) if n == 1 else t_rec(id_))
    for x in adds:
        orig = x[1].ids[x[2]]
        if x[1] is SR and not moved(orig) and index_of(SK, orig) >= 0:
            continue  # shared: in both files
        note(0 if x[1] is O else 1, orig, rec_at(x[1], x[2]))
    twins = []
    for g, os_list in by_side[0].items():
        for oid, orec in os_list:
            for tid, trec in by_side[1].get(g, ()):
                twins.append((max(oid, tid), min(oid, tid), oid, orec, trec))
    twins.sort(key=itemgetter(0, 1, 2))
    for hi, lo, _, orec, trec in twins:
        conflicts.append(_conflict('duplicate-globalid', 'data', hi, None, 0, lo, None, orec, trec))

    # 5. Header (rules 8).
    hb_keys, hb = keyed(B.header)
    ho_keys, ho = keyed(O.header)
    ht_keys, ht = keyed(T.header)
    header = []
    for key in hb_keys:
        b, o, t = hb[key], ho.get(key), ht.get(key)
        oc = o is not None and o != b
        tc = t is not None and t != b
        if o is None or t is None:
            if o is None and t is None or not (tc if o is None else oc):
                continue
            add_conflict(_conflict('delete-modify', 'header', key, type_of(b), None, None, b, o, t))
            if partial:
                header.append(b)
            continue
        r = t if not oc else o if not tc or o == t else merge_attributes('header', key, b, o, t, o, t)
        if r is not None:
            header.append(r)
    added_keys = [k for k in ho_keys if k not in hb] + [k for k in ht_keys if k not in hb and k not in ho]
    for key in sorted(added_keys):
        o, t = ho.get(key), ht.get(key)
        if o is not None and t is not None and o != t:
            add_conflict(_conflict('entity', 'header', key, type_of(o), None, None, None, o, t))
            continue
        header.append(o if o is not None else t)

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
            adds.append((best[0], best[3], best[2], False))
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
            new = [b'#%d=%s;' % (x[0], add_record(x)) if x[3] or x[0] != x[1].ids[x[2]] else x[1].stmts[x[2]]
                   for x in adds]
            if adds[0][0] > B.max_id:
                body.extend(new)
            else:  # additions among base's ids: merge the two sorted sequences by id
                ids = map(lambda s: int(s[1:s.index(b'=')]), body)
                pairs = sorted(chain(zip(ids, body), zip(map(itemgetter(0), adds), new)), key=itemgetter(0))
                body = list(map(itemgetter(1), pairs))
        text = _write(header, B.data_params, B.eol, body)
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
            'ms': {'parse': round((t1 - t0) * 1000), 'merge': round((t2 - t1) * 1000),
                   'serialize': round((t3 - t2) * 1000)},
        },
    }
