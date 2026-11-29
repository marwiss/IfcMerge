# Cross-check of the two implementations: the same merges run with src/ifc3way.js (through test/cross.js, in Node)
# and with python/ifc3way, and must give the same bytes, the same conflicts, the same resolved conflicts, the same
# statistics and, for input that does not read, the same error.
#
#   python -I test/cross.py [--seed 1] [--count 400] [--keep]
#
# The merges are every corpus case under several options and with the sides swapped, and `count` random cases made
# here with a seeded generator: a corpus file as base, edited on each side (changed attributes, deletions, additions
# with colliding ids, members added to and removed from lists of references, new owner histories, type changes, header
# changes with characters on both sides of U+FFFF, guards for STEP ids, copies of objects with their GlobalId, objects
# deleted and written anew with it, some
# edits made on both sides, a side written anew with other ids or with its ids permuted, all, some or two records of
# one class without a GlobalId, records deleted on both sides and referred to on one, references past the largest id,
# header records in lower case), and written with different line breaks, order, whitespace, comments and DATA
# parameters.
# Some cases have sparse ids, and some are damaged so that they do not read. --keep leaves the files for inspection.
# Then both command lines, python -m ifc3way and node bin/ifc3way.js, run on every corpus case and on wrong input and
# usage, and must give the same exit code, file and report.
import argparse
import json
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CORPUS = ROOT / 'corpus'
sys.path.insert(0, str(ROOT / 'python'))

import ifc3way as M  # noqa: E402

OPTIONS = {'renumber': 'renumber', 'setMerge': 'set_merge', 'resolveOwnerHistory': 'resolve_owner_history',
           'partial': 'partial', 'idFloor': 'id_floor', 'encodings': 'encodings', 'edition': 'edition',
           'strings': 'strings'}

# ---------------------------------------------------------------------------------------------------- records

_TOKEN = re.compile(r"'(?:[^']|'')*'|[(),]|[^'(),]+")
_STMT_TOKEN = re.compile(r"'(?:[^']|'')*'|[(),=;]|[^'(),=;]+")
_REF_LIST = re.compile(r'\((#\d+(,#\d+)*)?\)')
_REF = re.compile(r'#(\d+)')
_WITH_GID = re.compile(r"^[A-Za-z0-9_]+\('[0-9A-Za-z_$]{22}'[,)]")


def split_attrs(rec: str):
    """The type name and the top-level attributes of a simple record, or None for a complex one."""
    p = rec.find('(')
    if p <= 0:
        return None
    inner = rec[p + 1:-1]
    if inner == '':
        return rec[:p], []
    out, cur, depth = [], [], 0
    for tok in _TOKEN.findall(inner):
        if tok == '(':
            depth += 1
        elif tok == ')':
            depth -= 1
        if tok == ',' and depth == 0:
            out.append(''.join(cur))
            cur = []
        else:
            cur.append(tok)
    out.append(''.join(cur))
    return rec[:p], out


def join_attrs(type_: str, attrs) -> str:
    return type_ + '(' + ','.join(attrs) + ')'


def map_refs(rec: str, f) -> str:
    """The record with every reference outside strings passed through f."""
    return ''.join(tok if tok.startswith("'") else _REF.sub(lambda m: '#%d' % f(int(m.group(1))), tok)
                   for tok in _TOKEN.findall(rec))


# ---------------------------------------------------------------------------------------------------- generator

STRINGS = ["'Wall'", "''", "'a''b'", "'x;y'", "'#12 is no reference'", "'/* no comment */'", "'tab\there'",
           "'åäö €'", "'\\X2\\00E4\\X0\\'", "'emoji \U0001F600'", "'a,b(c)d'", "'two  spaces'", "'it''s'",
           "'Förråd väg'", "'Příčka stěny'", "'Ściana żółta'", "'Стена дома'", "'Τοίχος'", "'a\\\\b C:\\temp'",
           "'\\S\\d \\PB\\\\S\\9'", "'\\X\\C5ngstr\\X\\F6m'", "'\\X4\\0001F600\\X0\\'", "'e\u0301t\u00e9'"]
VALUES = ['$', '*', '.T.', '.NOTDEFINED.', '0.', '12.5', '-3.E-2', '42', "IFCLABEL('x')", 'IFCBOOLEAN(.F.)',
          '(1.,2.,3.)', '((0.,0.),(1.,1.))', '()', '"0A1"', '#123456789012345678901']  # last: names no instance
TYPES = ['IFCWALL', 'IFCPROPERTYSINGLEVALUE', 'IFCPROPERTYSET', 'IFCRELDEFINESBYPROPERTIES', 'IFCRELAGGREGATES',
         'IFCRELNESTS', 'IFCCARTESIANPOINT', 'IFCWALLTYPE', 'IfcMixedCase', 'IFCELEMENTQUANTITY',
         'IFCPRESENTATIONLAYERASSIGNMENT']
GAPS = [' ', '  ', '\t', '/* c */', ' /* a ; b */ ', "/* it's */", None]  # None: a line break and two spaces
# Complex records whose classes are the same, differ in letter case only, or differ (rules 5.1).
COMPLEX = ['(IFCA(1.)IFCB($))', '(ifca(1.)IfcB($))', '(IFCA(2.)IFCB(#1))', '(IFCA(1.)IFCC($))', "(IFCA('x(y)')IFCB())"]
B64 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$'
# Type names that upper-case differently outside ASCII: only ASCII letters change case (rules 5.4).
ODD_CASE = [str.lower, str.title, lambda s: 'ı' + s[1:].lower(), lambda s: s[:-1] + 'ß']


def random_value(rng, ids) -> str:
    k = rng.random()
    if k < 0.2:
        return rng.choice(STRINGS)
    if k < 0.45:
        return rng.choice(VALUES)
    if k < 0.65 and ids:
        return '#%d' % rng.choice(ids)
    if k < 0.85 and ids:
        return '(' + ','.join('#%d' % rng.choice(ids) for _ in range(rng.randint(0, 4))) + ')'
    return "'%s %d'" % (rng.choice(['Name', 'Note', 'Text']), rng.randint(0, 5))


def make_edits(rng, model, hot, count, next_id, tag):
    """A list of edits for one side, as data, so that an edit can be applied to both sides."""
    ents = model['entities']
    ids = list(ents)
    rels = [i for i in ids if ents[i].upper().startswith(('IFCREL', 'IFCPROPERTYSET'))] or ids
    rooted = [i for i in ids if (split_attrs(ents[i]) or ('', []))[1][1:2] and _REF.fullmatch(split_attrs(ents[i])[1][1])]
    owners = [i for i in ids if ents[i].upper().startswith('IFCOWNERHISTORY(')]
    with_gid = [i for i in ids if _WITH_GID.match(ents[i])]
    pick = lambda pool: rng.choice(hot) if hot and rng.random() < 0.5 else rng.choice(pool)
    edits, added = [], []
    for _ in range(count):
        k = rng.random()
        if k < 0.34 and ids:
            edits.append(('set', pick(ids), rng.randrange(12), random_value(rng, ids + added)))
        elif k < 0.48 and ids:
            edits.append(('delete', pick(ids)))
        elif k < 0.72:
            id_ = next_id
            next_id += rng.choice([1, 1, 1, 2, 10])
            attrs = [random_value(rng, ids + added) for _ in range(rng.randint(0, 6))]
            rec = join_attrs(rng.choice(TYPES), attrs)
            r = rng.random()
            if r < 0.08:
                rec = '(IFCA(1.)IFCB(%s))' % random_value(rng, ids + added)
            elif r < 0.16:  # a guard for STEP ids, also one with spaces or leading zeros, or above its own id
                value = rng.choice([str(id_ - 1), ' %d ' % (id_ - 1), '%04d' % (id_ - 1), str(id_ + 50)])
                rec = "IFCDOCUMENTREFERENCE($,'%s','StepIdGuard',$,$)" % value
            elif r < 0.24 and with_gid:  # a copy of an object with its GlobalId, which both sides may make
                rec = ents[rng.choice(with_gid[:3])]
            elif r < 0.30 and with_gid:  # an object deleted and written anew with its GlobalId (rules 9.1, 9.6)
                old = rng.choice(with_gid[:3])
                edits.append(('delete', old))
                rec = ents[old].replace(',', ",'Anew',", 1) if rng.random() < 0.5 else ents[old]
            edits.append(('add', id_, rec))
            added.append(id_)
        elif k < 0.82 and ids:
            edits.append(('member', pick(rels), rng.choice(ids + added), rng.random() < 0.35))
        elif k < 0.88 and rooted and owners:
            id_ = next_id
            next_id += 1
            edits.append(('add', id_, map_refs(ents[rng.choice(owners)], lambda r: r)[:-1] + ",'%s')" % tag))
            edits.append(('set', pick(rooted), 1, '#%d' % id_))
            added.append(id_)
        elif k < 0.93 and ids:
            r = rng.random()
            edits.append(('type', pick(ids), rng.choice(TYPES)) if r < 0.4
                         else ('arity', pick(ids), rng.random() < 0.5) if r < 0.75
                         else ('whole', pick(ids), rng.choice(COMPLEX)) if r < 0.9
                         else ('set', pick(ids), 0, "'%s'" % ''.join(rng.choice(B64) for _ in range(22))))
        else:
            edits.append(('header', rng.randrange(5), rng.randrange(8),
                          rng.choice(["'2026-11-%02dT10:00:00'" % rng.randint(1, 28), "'x'", "('a','b')", '$',
                                      "'2026-11-05T10:00:00 ～'", "'2026-11-05T10:00:00 \U0001F550'"])))
    return edits


def apply_edit(model, e) -> None:
    ents, kind = model['entities'], e[0]
    if kind == 'add':
        ents[e[1]] = e[2]
        return
    if kind == 'header':
        header = model['header']
        if e[1] == 4:  # a new header record, also in lower case, which is another name (rules 8)
            header.append("%s(%s)" % ('custom_record' if e[2] < 2 else 'CUSTOM_RECORD', e[3]))
        elif e[1] == 3 and len(header) > 3:
            header.pop()
        else:
            s = split_attrs(header[e[1] % len(header)])
            if s and s[1]:
                s[1][e[2] % len(s[1])] = e[3]
                header[e[1] % len(header)] = join_attrs(*s)
        return
    rec = ents.get(e[1])
    if rec is None:
        return
    if kind == 'delete':
        del ents[e[1]]
        return
    if kind == 'whole':
        ents[e[1]] = e[2]
        return
    s = split_attrs(rec)
    if s is None:
        return
    type_, attrs = s
    if kind == 'set':
        if attrs:
            attrs[e[2] % len(attrs)] = e[3]
    elif kind == 'member':
        lists = [i for i, a in enumerate(attrs) if _REF_LIST.fullmatch(a)]
        if not lists:
            return
        i = lists[-1]
        members = [m for m in attrs[i][1:-1].split(',') if m]
        if e[3] and members:
            members.pop(e[2] % len(members))
        else:
            members.append('#%d' % e[2])
        attrs[i] = '(' + ','.join(members) + ')'
    elif kind == 'type':
        type_ = e[2]
    elif kind == 'arity':
        if e[2] and attrs:
            attrs.pop()
        else:
            attrs.append('$')
    ents[e[1]] = join_attrs(type_, attrs)


_RAW_STRING = re.compile(r"'(?:[^'\\]|'')*'")
_REAL_TOKEN = re.compile(r"(?<![A-Za-z0-9_.#'])([+-]?)([0-9]+)\.([0-9]*)(E[+-]?[0-9]+)?(?![0-9A-Za-z_.])")
_INT_TOKEN = re.compile(r"(?<=[(,])([0-9]+)(?=[,)])")


def other_string(s: str, rng) -> str:
    """A string without backslash sequences, written with some of its characters in another form (rules 2.8)."""
    out = []
    body = s[1:-1]
    if rng.random() < 0.3:
        body = unicodedata.normalize('NFD', body)
    for ch in body:
        cp = ord(ch)
        k = rng.random()
        if cp < 0x80 or k < 0.3:
            out.append(ch)
        elif k < 0.55 and cp <= 0xffff:
            out.append('\\X2\\%04X\\X0\\' % cp)
        elif k < 0.7 and cp > 0xffff:
            out.append('\\X4\\%08X\\X0\\' % cp)
        elif k < 0.85 and cp <= 0xff:
            out.append('\\X\\%02X' % cp)
        elif 0xa0 <= cp <= 0xfe:
            out.append('\\S\\' + chr(cp - 128))
        else:
            out.append(ch)
    return "'" + ''.join(out) + "'"


def other_real(m, rng) -> str:
    """A real written in another form with the same value: 1. as 1.0, 1.E0, 01. or 0.1E1."""
    sign, whole, frac, exp = m.groups()
    k = rng.random()
    if k < 0.3:
        return f'{sign}{whole}.{frac}0{exp or ""}'
    if k < 0.55 and not exp:
        return f'{sign}{whole}.{frac}E0'
    if k < 0.75:
        return f'{sign}0{whole}.{frac}{exp or ""}'
    e = int(exp[1:]) if exp else 0
    return f'{sign}0.{whole}{frac}E{e + len(whole)}'


def reform(rec: str, rng) -> str:
    """The record with some strings, reals, integers and references written in other forms with the same values."""
    parts = []
    last = 0
    for m in _RAW_STRING.finditer(rec):
        parts.append(('x', rec[last:m.start()]))
        parts.append(('s', m.group(0)))
        last = m.end()
    parts.append(('x', rec[last:]))
    out = []
    for kind, text in parts:
        if kind == 's':
            out.append(other_string(text, rng) if rng.random() < 0.5 else text)
            continue
        text = _REAL_TOKEN.sub(lambda m: other_real(m, rng) if rng.random() < 0.4 else m.group(0), text)
        text = _INT_TOKEN.sub(lambda m: '0' + m.group(1) if rng.random() < 0.2 else m.group(1), text)
        text = re.sub(r'#([0-9]+)', lambda m: '#00' + m.group(1) if rng.random() < 0.1 else m.group(0), text)
        out.append(text)
    return ''.join(out)


LEVELS = ["'2;1'", "'2;1'", "'3;1'", "'4;1'", "'4;2'", "'x'"]


def write_step(model, rng, style) -> str:
    """The model as STEP text in the given style: line break, order, and whitespace and comments in some statements."""
    eol = style['eol']

    def dress(stmt):
        if not style['dirty'] or rng.random() > 0.3:
            return stmt
        out = []
        for tok in _STMT_TOKEN.findall(stmt):
            if tok in '(),=;' and rng.random() < 0.4:
                gap = rng.choice(GAPS)
                out.append(eol + '  ' if gap is None else gap)
            out.append(tok)
        return ''.join(out)

    ids = list(model['entities'])
    if style['shuffle']:
        rng.shuffle(ids)
    parts = ['ISO-10303-21;' + eol, 'HEADER;' + eol]
    header = model['header']
    if style.get('level'):  # another implementation level (rules 10.2)
        header = [re.sub(r",'[^']*'\)$", ',' + style['level'] + ')', h) if h.upper().startswith('FILE_DESCRIPTION(') else h
                  for h in header]
    parts += [dress(h + ';') + eol for h in header]
    parts += ['ENDSEC;' + eol, style.get('data', 'DATA;') + eol]
    for id_ in ids:
        name = '#%04d' % id_ if style['zeros'] and rng.random() < 0.05 else '#%d' % id_
        rec = model['entities'][id_]
        if style.get('forms') and rng.random() < 0.3:
            rec = reform(rec, rng)
        parts.append(dress(name + '=' + rec + ';'))
        parts.append(' ' if style['dirty'] and rng.random() < 0.1 else eol)
    parts += [eol + 'ENDSEC;' + eol, 'END-ISO-10303-21;' + eol]
    return ''.join(parts)


def damage(text: str, rng, eol: str) -> str:
    """The text made unreadable in one of the ways that rules 2 name."""
    end = text.rfind('ENDSEC;')
    kind = rng.randrange(7)
    if kind == 0:
        first = text.find('#', text.find('DATA;'))
        return text[:end] + text[first:text.find(';', first) + 1] + eol + text[end:]
    if kind == 1:
        return text[:end] + "#99999001=IFCA('abc);" + eol + text[end:]
    if kind == 2:
        return text[:end] + '#99999001=IFCA;' + eol + text[end:]
    if kind == 3:
        return text[:text.rfind('END-ISO-10303-21;')]
    if kind == 4:
        return text[:end] + 'ENDSEC;' + eol + 'DATA;' + eol + text[end:]
    if kind == 5:
        return text[:end] + 'FOO;' + eol + text[end:]
    return text[:end] + '#' + str(10 ** rng.randrange(15, 30) + 1) + '=IFCA($);' + eol + text[end:]  # over 15 digits


def random_case(rng, bases):
    """One random case: (base, ours, theirs) as texts, and the options in the JavaScript spelling."""
    src = M.parse(rng.choice(bases))
    model = {'header': [h.decode('utf-8') for h in src.header], 'entities': dict(src.entities.items())}
    r = rng.random()
    if r < 0.12:  # sparse ids: the lookup by search instead of the dense table
        f = lambda i: i * 100003 + 7
        model['entities'] = {f(i): map_refs(r, f) for i, r in model['entities'].items()}
    elif r < 0.16:  # ids up to near the largest id of 15 digits (rules 2.5)
        step = (10 ** 15 - 10 ** 7) // (max(model['entities']) + 1)
        f = lambda i: i * step + 7
        model['entities'] = {f(i): map_refs(r, f) for i, r in model['entities'].items()}
    odd = None
    if rng.random() < 0.15:  # a relationship or property set in base with its type name in another letter case
        rels = [i for i, r in model['entities'].items() if r.startswith(('IFCREL', 'IFCPROPERTYSET'))]
        if rels:
            odd = rng.choice(rels)
            p = model['entities'][odd].index('(')
            model['entities'][odd] = rng.choice(ODD_CASE)(model['entities'][odd][:p]) + model['entities'][odd][p:]
    if rng.random() < 0.15:  # another schema in all three files: other tables, or none (rules 5.4, 9.1)
        at = next((i for i, h in enumerate(model['header']) if h.upper().startswith('FILE_SCHEMA(')), None)
        if at is not None:
            model['header'][at] = "FILE_SCHEMA(('%s'))" % rng.choice(['IFC2X3', 'IFC4X3_ADD2', 'IFC4X1', 'ifc4'])
    ids = list(model['entities'])
    hot = rng.sample(ids, min(len(ids), 8))
    top = max(ids) + 1
    if rng.random() < 0.15:  # base holds a guard for its highest id, as after deleting the instances above it
        model['entities'][top + 5] = "IFCDOCUMENTREFERENCE($,'%d','StepIdGuard',$,$)" % (top + 4)
        top += 6
    shared = make_edits(rng, model, hot, rng.randint(0, 4), top + 500, 'both')
    gone = None
    if rng.random() < 0.1:  # both sides delete a record, and one side adds a reference to it (deletedBy both)
        gone = rng.choice(ids)
        shared.append(('delete', gone))
    sides = []
    for n, tag in enumerate(('ours', 'theirs')):
        start = top if n == 0 or rng.random() < 0.7 else top + rng.choice([3, 100])
        own = make_edits(rng, model, hot, rng.choice([0, 1, 3, 6, 12]), start, tag)
        if odd is not None:  # both sides add a member to that record, so that its set attributes are merged
            own.append(('member', odd, rng.choice(ids), False))
        if gone is not None and n == 0:
            own.append(('set', rng.choice([i for i in ids if i != gone]), rng.randrange(12), '#%d' % gone))
        side = {'header': list(model['header']), 'entities': dict(model['entities'])}
        edits = own + shared
        rng.shuffle(edits)
        for e in edits:
            apply_edit(side, e)
        r = rng.random()
        if r < 0.04:  # the side written anew with other ids, as after an export
            shift = lambda i: i + 1000
            side['entities'] = {shift(i): map_refs(r, shift) for i, r in side['entities'].items()}
        elif r < 0.10:  # ids permuted: all of them, some of them, or two records of one class without a GlobalId
            ents = side['entities']
            pool = list(ents) if r < 0.06 else rng.sample(list(ents), max(2, len(ents) // 5)) if r < 0.08 else []
            if r >= 0.08:
                by_class = {}
                for i, rec in ents.items():
                    if not _WITH_GID.match(rec):
                        by_class.setdefault(rec[:rec.find('(')], []).append(i)
                pairs = [v for v in by_class.values() if len(v) >= 2]
                pool = rng.sample(rng.choice(pairs), 2) if pairs else []
            moved = rng.sample(pool, len(pool))
            to = dict(zip(pool, moved))
            f = lambda i: to.get(i, i)
            side['entities'] = {f(i): map_refs(rec, f) for i, rec in ents.items()}
        sides.append(side)
    style = lambda: {'eol': rng.choice(['\n', '\n', '\r\n']), 'dirty': rng.random() < 0.3, 'shuffle': rng.random() < 0.25,
                     'zeros': rng.random() < 0.15,
                     'data': rng.choice(['DATA;'] * 8 + ["DATA(('a'),('IFC4'));", "DATA (('b'), ('IFC4')) ;"]),
                     'forms': rng.random() < 0.3, 'level': rng.choice(LEVELS) if rng.random() < 0.15 else None}
    texts = [write_step(m, rng, style()) for m in (model, sides[0], sides[1])]
    # Some files in a single-byte encoding, where their text fits it (rules 2.6), and sometimes with it given.
    given = {}
    for i, key in enumerate(('base', 'ours', 'theirs')):
        k = rng.random()
        name = 'cp1252' if k < 0.1 else 'cp1250' if k < 0.14 else 'cp1251' if k < 0.17 else None
        if name is None:
            texts[i] = texts[i].encode('utf-8')
            continue
        try:
            texts[i] = texts[i].encode(name)
        except UnicodeEncodeError:
            texts[i] = texts[i].encode('utf-8')
            continue
        if rng.random() < 0.3:
            given[key] = {'cp1252': 'windows-1252', 'cp1250': 'windows-1250', 'cp1251': 'windows-1251'}[name]
    if rng.random() < 0.06:
        i = rng.randrange(3)
        texts[i] = damage(texts[i].decode('latin-1'), rng, '\n').encode('latin-1')
    options = {}
    if rng.random() < 0.3:
        options['renumber'] = 'theirs'
    if rng.random() < 0.4:
        options['partial'] = True
    if rng.random() < 0.15:
        options['setMerge'] = False
    if rng.random() < 0.15:
        options['resolveOwnerHistory'] = False
    if rng.random() < 0.2:
        options['idFloor'] = rng.choice([0, 1, top - 1, top + 2, top + 1000, 10 ** 12, 10 ** 15 - 10 ** 6])
    if given:
        options['encodings'] = given
    if rng.random() < 0.2:
        options['edition'] = rng.choice(['lowest', 'latest'])
    if rng.random() < 0.3:
        options['strings'] = rng.choice(['keep', 'escapedutf8', 'rawutf8'])
    return texts, options


# ---------------------------------------------------------------------------------------------------- the command lines

def cli_arguments(options) -> list:
    """The options of case.json as arguments of the command lines."""
    out = []
    for k, v in options.items():
        if k == 'renumber':
            out += ['--renumber', v]
        elif k == 'idFloor':
            out += ['--id-floor', str(v)]
        elif k in ('edition', 'strings'):
            out += ['--' + k, v]
        elif k == 'partial' and v:
            out.append('--partial')
        elif k == 'setMerge' and not v:
            out.append('--no-set-merge')
        elif k == 'resolveOwnerHistory' and not v:
            out.append('--no-resolve-owner-history')
        elif k == 'encodings':
            out += [a for key, name in v.items() for a in ('--encoding', f'{key}={name}')]
    return out


def run_python_cli(argv) -> int:
    from contextlib import redirect_stderr, redirect_stdout
    import io
    from ifc3way.__main__ import main as cli
    with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
        try:
            return cli(argv)
        except SystemExit as e:
            return e.code


def cli_outcome(code, out: Path, report: Path):
    """What a command line gave: the exit code, the bytes written and the report without its times."""
    rep = json.loads(report.read_text('utf-8')) if report.exists() else None
    if rep and 'stats' in rep:
        rep['stats'].pop('ms', None)
    return code, out.read_bytes() if out.exists() else None, rep


def cli_check(node: str, tmp: Path) -> int:
    """Both command lines on every corpus case with its options, with --partial, and on wrong input and usage: the
    same exit code, the same file and the same report (rules 13)."""
    jobs = []
    for d in sorted(x for x in CORPUS.iterdir() if (x / 'case.json').exists()):
        info = json.loads((d / 'case.json').read_text('utf-8'))
        files = [str(d / f'{k}.ifc') for k in ('base', 'ours', 'theirs')]
        options = cli_arguments(info.get('options') or {}) + (['--align', info['align']] if info.get('align') else [])
        jobs.append((d.name, files, options))
        if info.get('align'):
            jobs.append((d.name + ' --align-map', files, options + ['--align-map', '{map}']))
        if info['expected'] == 'conflict':
            jobs.append((d.name + ' --partial', files, options + ['--partial']))
    d = CORPUS / '03-different-attributes'
    files = [str(d / f'{k}.ifc') for k in ('base', 'ours', 'theirs')]
    damaged = tmp / 'damaged.ifc'
    damaged.write_bytes((d / 'ours.ifc').read_bytes().replace(b'#3=', b'#3', 1))
    jobs += [('missing theirs', files[:2] + [str(tmp / 'missing.ifc')], []),
             ('damaged ours', [files[0], str(damaged), files[2]], []),
             ('id floor at the limit', files, ['--id-floor', str(M.core.MAX_ID)]),
             ('id floor past the limit', files, ['--id-floor', str(M.core.MAX_ID + 1)]),
             ('unknown edition', files, ['--edition', 'newest']),
             ('unknown encoding', files, ['--encoding', 'ours=klingon']),
             ('too few arguments', files[:2], []),
             ('options after the files', files, ['--strings', 'rawutf8', '--edition=latest'])]
    failures = 0
    for n, (name, files, options) in enumerate(jobs):
        results = []
        for side in ('py', 'js'):
            out, report = tmp / f'cli{n}.{side}.ifc', tmp / f'cli{n}.{side}.json'
            amap = tmp / f'cli{n}.{side}.map.json'
            argv = files + ([str(out)] if len(files) == 3 else []) + ['--report', str(report)] + [str(amap) if o == '{map}' else o for o in options]
            if side == 'py':
                code = run_python_cli(argv)
            else:
                code = subprocess.run([node, str(ROOT / 'bin' / 'ifc3way.js')] + argv, capture_output=True).returncode
            results.append(cli_outcome(code, out, report) + (amap.read_bytes() if amap.exists() else None,))
        py, js = results
        if py != js:
            failures += 1
            if failures <= 10:
                which = ['exit code', 'file', 'report', 'map']
                print(f'FAIL command line {name}: differs in ' + ', '.join(w for w, a, b in zip(which, py, js) if a != b))
                if py[2] != js[2]:
                    print('  python:     ' + json.dumps(py[2])[:400])
                    print('  javascript: ' + json.dumps(js[2])[:400])
    # A device such as nul or /dev/null is written directly, and no file of that name is made (rules 13).
    d = CORPUS / '01-add-wall-each-side'
    files = [str(d / f'{k}.ifc') for k in ('base', 'ours', 'theirs')]
    code = subprocess.run([node, str(ROOT / 'bin' / 'ifc3way.js')] + files + [os.devnull, '--report', os.devnull],
                          capture_output=True, cwd=tmp).returncode
    if code != 0 or any(tmp.glob('nul*')):
        failures += 1
        print(f'FAIL command line to a device: exit {code}, files {[p.name for p in tmp.glob("nul*")]}')
    print(f'{len(jobs)} runs of both command lines: {failures} differences')
    return failures

# ---------------------------------------------------------------------------------------------------- the check

def python_result(job):
    read = lambda key: Path(job[key]).read_bytes()
    try:
        files = {'ours': read('ours'), 'theirs': read('theirs')}
        aligned = None
        if job.get('align'):  # that side aligned to base first (rules 14)
            a = M.align(read('base'), files[job['align']], id_floor=job['options'].get('idFloor', 0), with_map=True)
            files[job['align']], aligned = a['text'], {'map': json.dumps(a['map'], separators=(',', ':')), **a['stats']}
            job['aligned_text'] = a['text']
        r = M.merge(read('base'), files['ours'], files['theirs'], **{OPTIONS[k]: v for k, v in job['options'].items()})
    except M.ParseError as e:
        return {'error': {'code': e.code, 'message': str(e), 'line': e.line, 'input': e.input}}, None
    stats = dict(r['stats'])
    del stats['ms']
    out = {'ok': r['ok'], 'text': r['text'] is not None, 'conflicts': r['conflicts'], 'resolved': r['resolved'],
           'renumbered': r['renumbered'], 'stats': stats}
    if aligned is not None:
        out['align'] = aligned
    return out, r['text']


def main() -> int:
    ap = argparse.ArgumentParser(description='Cross-check of src/ifc3way.js and python/ifc3way.')
    ap.add_argument('--seed', type=int, default=1)
    ap.add_argument('--count', type=int, default=400, help='the number of random cases')
    ap.add_argument('--keep', action='store_true', help='keep the files of the run and say where they are')
    args = ap.parse_args()
    node = shutil.which('node')
    if node is None:
        print('node is not on the path')
        return 2
    tmp = Path(tempfile.mkdtemp(prefix='ifc3way-cross-'))
    try:
        jobs = []
        variants = [{}, {'partial': True}, {'renumber': 'theirs'}, {'setMerge': False}, {'resolveOwnerHistory': False},
                    {'idFloor': 1000}, {'edition': 'latest'}, {'strings': 'escapedutf8'}, {'strings': 'rawutf8'},
                    {'edition': 'latest', 'strings': 'escapedutf8'}]
        folders = sorted(d for d in CORPUS.iterdir() if (d / 'case.json').exists())
        for d in folders:
            paths = {k: str(d / (k + '.ifc')) for k in ('base', 'ours', 'theirs')}
            info = json.loads((d / 'case.json').read_text('utf-8'))
            for options in variants:
                jobs.append({'name': d.name + ' ' + json.dumps(options), **paths, 'options': options})
            for side in ('ours', 'theirs'):  # every corpus side aligned to base (rules 14), also one that needs nothing
                jobs.append({'name': f'{d.name} aligned {side}', **paths, 'options': {}, 'align': side})
            swapped = {'base': paths['base'], 'ours': paths['theirs'], 'theirs': paths['ours']}
            for options in ({}, {'renumber': 'theirs', 'partial': True}):
                jobs.append({'name': d.name + ' swapped ' + json.dumps(options), **swapped, 'options': options})
        corpus_jobs = len(jobs)
        bases = [(d / f).read_bytes() for d in folders for f in ('base.ifc', 'ours.ifc', 'theirs.ifc')]
        rng = random.Random(args.seed)
        for n in range(args.count):
            texts, options = random_case(rng, bases)
            paths = {}
            for key, text in zip(('base', 'ours', 'theirs'), texts):
                paths[key] = str(tmp / f'r{n}.{key}.ifc')
                Path(paths[key]).write_bytes(text)
            job = {'name': f'random {n} (seed {args.seed}) ' + json.dumps(options), **paths, 'options': options}
            if rng.random() < 0.3:
                job['align'] = rng.choice(['ours', 'theirs'])
            jobs.append(job)
        (tmp / 'jobs.json').write_text(json.dumps(jobs), 'utf-8')
        p = subprocess.run([node, str(ROOT / 'test' / 'cross.js'), str(tmp / 'jobs.json'), str(tmp)],
                           capture_output=True, text=True, encoding='utf-8')
        if p.returncode != 0:
            print('node test/cross.js failed:\n' + p.stderr)
            return 2
        js = json.loads((tmp / 'results.json').read_text('utf-8'))
        failures = named = kept = 0
        kinds, both, encodings, reencoded, edited, forms = {}, 0, {}, 0, 0, {}
        al = {'sides': 0, 'globalId': 0, 'references': 0, 'loose': 0, 'unpaired': 0, 'blocked': 0}
        seen = {'merged': 0, 'conflicts': 0, 'partial': 0, 'error': 0, 'renumbered': 0, 'resolved': 0, 'setMerges': 0}
        for i, job in enumerate(jobs):
            py, text = python_result(job)
            a = js[i]
            diff = [k for k in sorted(set(py) | set(a)) if py.get(k) != a.get(k)]
            if not diff and text is not None and (tmp / f'{i}.js.ifc').read_bytes() != text:
                diff = ['the bytes of the text']
            if not diff and 'aligned_text' in job and (tmp / f'{i}.js.aligned.ifc').read_bytes() != job['aligned_text']:
                diff = ['the bytes of the aligned side']
            if diff:
                failures += 1
                if failures <= 10:
                    print(f'FAIL {job["name"]}: differs in ' + ', '.join(diff))
                    for k in diff[:2]:
                        if k in py or k in a:
                            print('  python:     ' + json.dumps(py.get(k), ensure_ascii=False)[:600])
                            print('  javascript: ' + json.dumps(a.get(k), ensure_ascii=False)[:600])
                    (tmp / f'{i}.py.ifc').write_bytes(text or b'')
                continue
            if 'error' in py:
                seen['error'] += 1
                continue
            seen['merged' if py['ok'] else 'partial' if py['text'] else 'conflicts'] += 1
            for c in py['conflicts']:
                kinds[c['kind']] = kinds.get(c['kind'], 0) + 1
                named += c['attributeName'] is not None
                kept += c['duplicateIfKept'] is not None
                both += c['deletedBy'] == 'both'
            for k in ('renumbered', 'resolved', 'setMerges'):
                seen[k] += 1 if py['stats'][k] else 0
            for e in py['stats']['encodings'].values():
                key = e['encoding'] + ('' if e['certain'] else ' scored') + (' mixed' if e['mixed'] else '')
                encodings[key] = encodings.get(key, 0) + 1
            reencoded += 1 if py['stats']['reencoded'] else 0
            form = job['options'].get('strings', 'keep') + ' ' + job['options'].get('edition', 'lowest')
            forms[form] = forms.get(form, 0) + 1
            if 'align' in py:
                al['sides'] += 1
                for k in ('globalId', 'references', 'loose'):
                    al[k] += py['align']['pairs'][k]
                al['unpaired'] += py['align']['unpaired']['side']
                al['blocked'] += py['align']['blocked']['base'] + py['align']['blocked']['side']
            edited += 1 if py['stats']['edition'] not in (None, '2;1') else 0
        print(f'{len(jobs)} merges ({corpus_jobs} from the corpus, {args.count} random with seed {args.seed}): '
              f'{seen["merged"]} merged, {seen["conflicts"]} failed on conflicts, {seen["partial"]} partial, '
              f'{seen["error"]} did not read; {seen["renumbered"]} renumbered, {seen["setMerges"]} merged sets, '
              f'{seen["resolved"]} resolved owner histories')
        print('conflicts by kind: ' + ', '.join(f'{k} {n}' for k, n in sorted(kinds.items()))
              + f'; {named} with an attribute name, {kept} with duplicateIfKept, {both} deleted by both')
        print('inputs by encoding: ' + ', '.join(f'{k} {n}' for k, n in sorted(encodings.items()))
              + f'; {reencoded} merges with strings written again, {edited} of another edition than 2;1')
        print(f"aligned sides: {al['sides']}, pairs by GlobalId {al['globalId']}, through references {al['references']}, "
              f"loose {al['loose']}; {al['unpaired']} side records unpaired, {al['blocked']} blocked")
        print('merges by strings and edition: ' + ', '.join(f'{k} {n}' for k, n in sorted(forms.items())))
        print(f'{failures} differences between JavaScript and Python')
        failures += cli_check(node, tmp)
        if failures and not args.keep:
            print('run again with --keep to inspect the files')
        return 0 if failures == 0 else 1
    finally:
        if args.keep:
            print(f'files kept in {tmp}')
        else:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == '__main__':
    sys.exit(main())
