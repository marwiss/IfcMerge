# Runs every corpus case against python/ifc3way, with the checks of test/run.js in the same order, so that the two
# runners can be read side by side. The files are read as bytes, the form a server has them in.
# Run with: python -I test/run.py
#
# One check of test/run.js has no counterpart: the output as chunks, an option the Python version does not have. Three
# checks are added at the end of each case: bytes in give bytes out, text in gives the same file as text, and the
# command line gives the same result as the library.
import hashlib
import io
import json
import os
import re
import sys
import tempfile
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CORPUS = ROOT / 'corpus'
sys.path.insert(0, str(ROOT / 'python'))

import ifc3way as M  # noqa: E402
from ifc3way.__main__ import main as cli  # noqa: E402

failures = 0
checks = 0
OPTIONS = {'renumber': 'renumber', 'setMerge': 'set_merge', 'resolveOwnerHistory': 'resolve_owner_history',
           'partial': 'partial', 'idFloor': 'id_floor', 'edition': 'edition', 'strings': 'strings'}


def cli_options(options) -> list:
    """The options of case.json as arguments of the command line."""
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
        elif k in ('setMerge', 'resolveOwnerHistory') and not v:
            out.append('--no-set-merge' if k == 'setMerge' else '--no-resolve-owner-history')
    return out


def dumps(x) -> str:
    return json.dumps(x, ensure_ascii=False, separators=(',', ':'))


def check(name, cond, detail=None) -> bool:
    global failures, checks
    checks += 1
    if cond:
        return True
    failures += 1
    print('  FAIL ' + name + (': ' + str(detail) if detail else ''))
    return False


def conflict_set(conflicts, swap):
    """The conflicts with ours and theirs exchanged, as a sorted list of JSON strings (a set)."""
    out = []
    for c in conflicts:
        x = dict(c)
        if swap:
            x['ours'], x['theirs'] = c['theirs'], c['ours']
            x['deletedBy'] = {'ours': 'theirs', 'theirs': 'ours'}.get(c['deletedBy'], c['deletedBy'])
            if c['duplicateIfKept']:
                x['duplicateIfKept'] = [dict(d, side='theirs' if d['side'] == 'ours' else 'ours')
                                        for d in c['duplicateIfKept']]
        out.append(dumps(x))
    return sorted(out)


def first_diff(a, b) -> str:
    """First line where two texts differ, for the report."""
    x, y = (a or b'').split(b'\n'), (b or b'').split(b'\n')
    for i in range(max(len(x), len(y))):
        p, q = (x[i] if i < len(x) else None), (y[i] if i < len(y) else None)
        if p != q:
            return f'line {i + 1}: got {p!r}, expected {q!r}'
    return 'texts are equal'


_STRING = re.compile(r"'(?:[^']|'')*'")
_REF = re.compile(r'#(\d+)')


def missing_base_refs(text, base):
    """Every reference in the text whose target is in base must be in the text too."""
    m, missing = M.parse(text), []
    for rec in m.entities.values():
        for tok in _REF.findall(_STRING.sub("''", rec)):
            if int(tok) not in m.entities and int(tok) in base.entities:
                missing.append(int(tok))
    return missing


_PART = re.compile(r'(?:^\(|\))([A-Za-z0-9_]+)\(')
_GID = re.compile(r"^[A-Za-z0-9_]+\(('[0-9A-Za-z_$]{22}')[,)]")
_LOWER = re.compile(r'[a-z]+')


_STR = re.compile(r"'(?:[^']|'')*'")
_GUARD = re.compile(r"^IFCDOCUMENTREFERENCE\([^,']*,' *([0-9]{1,15}) *','StepIdGuard'[,)]")


def alone(base, x):
    """What merging x against base with base or x on the other side must give, worked out here apart from the
    library, as in test/run.js (rules 4.4, 5.1, 9.5)."""
    def cls(r):
        name = ''.join(m.group(0) for m in _PART.finditer(r)) if r.startswith('(') else r[:r.index('(')]
        return _LOWER.sub(lambda m: m.group(0).upper(), name)

    def gid(r):
        m = _GID.match(r)
        return m.group(1) if m else None

    def schema(m):
        return next((h for h in m.header if h[:12].upper() == b'FILE_SCHEMA('), None)

    if schema(base) != schema(x):
        return {'file': 'schema', 'section': 'header'}

    def at(m):
        return {g: id_ for id_, r in m.entities.items() if (g := gid(r)) is not None}

    gb, gx = at(base), at(x)
    shared = sum(1 for g in gb if g in gx)
    away = sum(1 for g, id_ in gb.items() if g in gx and gx[g] != id_)
    if away > 0 and away * 2 > shared:
        return {'file': 'rewritten', 'section': 'data'}
    reborn = []
    for id_, b in base.entities.items():
        r = x.entities.get(id_)
        if r is None or r == b:
            continue
        if (gid(r) != gid(b)) if gid(b) is not None else (cls(r) != cls(b)):
            reborn.append(id_)

    def guards(m):
        out = []
        for id_, r in m.entities.items():
            g = _GUARD.match(_LOWER.sub(lambda q: q.group(0).upper(), r[:r.find('(')]) + r[r.find('('):])
            if g is None:
                continue
            mark = re.compile('#%d(?![0-9])' % id_)
            if not any(k != id_ and mark.search(_STR.sub("''", q)) for k, q in m.entities.items()):
                out.append((id_, int(g.group(1)), r))
        return out

    own = {g[0] for g in guards(x)}
    kept = {id_: r for id_, r in x.entities.items() if id_ not in own}
    best = None
    for gid_, value, rec in guards(base) + guards(x):
        key = (max(gid_, value), gid_, value)
        if best is None or key > best[0]:
            best = (key, gid_, rec)
    if best is not None and max(kept, default=0) < best[0][0] and best[1] not in kept:
        kept[best[1]] = best[2]
    return {'reborn': reborn, 'entities': kept}


def chunked_model(x, size):
    p = M.create_parser()
    for i in range(0, len(x), size):
        p.push(x[i:i + size])
    return p.end()


def escape_raw(text: bytes) -> bytes:
    """Rules 10.3 for a file of edition 1 or 2, as all corpus files are: each run of raw characters in a string
    escaped."""
    def run(m):
        cps = [ord(c) for c in m.group(0)]
        if any(c > 0xffff for c in cps):
            return '\\X4\\' + ''.join('%08X' % c for c in cps) + '\\X0\\'
        return '\\X2\\' + ''.join('%04X' % c for c in cps) + '\\X0\\'
    s = text.decode('utf-8')
    return re.sub(r"'(?:[^']|'')*'", lambda m: re.sub(r'[^\x00-\x7f]+', run, m.group(0)), s).encode('utf-8')


def run_case(folder: Path):
    read = lambda f: (folder / f).read_bytes()
    info = json.loads(read('case.json'))
    base, ours, theirs = read('base.ifc'), read('ours.ifc'), read('theirs.ifc')
    opts = {OPTIONS[k]: v for k, v in (info.get('options') or {}).items()}
    before = failures
    print(info['name'])
    # A side written anew is aligned to base first (rules 14); the aligned text is then that side.
    if info.get('align'):
        a = M.align(base, ours if info['align'] == 'ours' else theirs)
        check('align: stats as in case.json', dumps(a['stats']) == dumps(info['alignStats']), dumps(a['stats']))
        check('align: deterministic', M.align(base, ours if info['align'] == 'ours' else theirs)['text'] == a['text'])
        shares = []
        b = M.align(base, ours if info['align'] == 'ours' else theirs, with_map=True, as_model=True,
                    on_progress=shares.append)
        side_ids = sorted(M.parse(ours if info['align'] == 'ours' else theirs).entities.keys())
        aligned_ids = set(M.parse(a['text']).entities.keys())
        check('align: map of every side record in ascending side ids', [p[0] for p in b['map']] == side_ids
              and all(n in aligned_ids for _, n in b['map']), dumps(b['map'])[:200])
        check('align: as_model gives the aligned text as a model', b['text'] is None and M.serialize(b['model']) == a['text'])
        check('align: progress rises to 1', len(shares) > 1 and shares == sorted(shares) and shares[-1] == 1, dumps(shares))
        if info['align'] == 'ours':
            ours = a['text']
        else:
            theirs = a['text']
        in_place = M.merge(base, a['text'], base)
        check('align: the aligned side is an edit in place (no conflict on the file)',
              not any(c['kind'] == 'file' for c in in_place['conflicts']), dumps(in_place['conflicts']))
    r = M.merge(base, ours, theirs, **opts)

    if info['expected'] == 'merged':
        expected = read('expected.ifc')
        check('merges', r['ok'] and not r['conflicts'], dumps(r['conflicts']))
        check('equals expected.ifc', r['text'] == expected, first_diff(r['text'], expected))
        check('expected.ifc is canonical', M.serialize(M.parse(expected)) == expected)
    else:
        check('fails', not r['ok'] and r['text'] is None)
        check('conflicts as in case.json', dumps(r['conflicts']) == dumps(info['conflicts']), dumps(r['conflicts']))
        p = M.merge(base, ours, theirs, **{**opts, 'partial': True})
        check('partial: same conflicts', dumps(p['conflicts']) == dumps(r['conflicts']))
        whole = any(k['kind'] == 'file' for k in r['conflicts'])
        check('partial: no text for a conflict on the file' if whole else 'partial: text written',
              p['text'] is None if whole else isinstance(p['text'], bytes))
        if isinstance(p['text'], bytes):
            missing = missing_base_refs(p['text'], M.parse(base))
            check('partial: no reference to a deleted entity', not missing, missing)
        stated = read('partial.ifc') if (folder / 'partial.ifc').exists() else None
        if whole:
            check('no partial.ifc for a conflict on the file', stated is None)
        else:
            check('partial: equals partial.ifc', stated is not None and p['text'] == stated,
                  'partial.ifc missing' if stated is None else first_diff(p['text'], stated))

    check('resolved as in case.json', dumps(r['resolved']) == dumps(info.get('resolved', [])), dumps(r['resolved']))
    # The inputs' encodings, the output's edition and the strings written again (rules 2.6, 10.2, 10.3).
    if info.get('stats'):
        got = {'encodings': {k: r['stats']['encodings'][k]['encoding'] for k in ('base', 'ours', 'theirs')},
               'edition': r['stats']['edition'], 'reencoded': r['stats']['reencoded']}
        check('stats as in case.json', dumps(got) == dumps(info['stats']), dumps(got))

    # The renumbering and its side, and the largest id: of the three files and of the new ids.
    check('renumbered as in case.json', dumps(r['renumbered']) == dumps(info['renumbered']), dumps(r['renumbered']))
    side = None if not info['renumbered'] else 'theirs' if (info.get('options') or {}).get('renumber') == 'theirs' else 'ours'
    check('stats.renumberedSide', r['stats']['renumberedSide'] == side, r['stats']['renumberedSide'])
    top = max([M.parse(x).max_id for x in (base, ours, theirs)] + [p[1] for p in r['renumbered']])
    check('stats.maxId', r['stats']['maxId'] == top and r['stats']['renumbered'] == len(r['renumbered']),
          r['stats']['maxId'])

    # Determinism.
    again = M.merge(base, ours, theirs, **opts)
    check('deterministic', again['text'] == r['text'] and dumps(again['conflicts']) == dumps(r['conflicts']))

    # Properties: merge(base, x, base) = x, merge(base, base, x) = x, merge(base, x, x) = x (canonical, base's line
    # breaks), except where alone() says otherwise.
    eol = M.parse(base).eol
    kinds = lambda r: [f"{k['kind']} {k['section']} #{k['id']} {k['ours']} {k['theirs']}" for k in r['conflicts']]
    for name, x in () if info.get('forms') else (('ours', ours), ('theirs', theirs)):
        want = alone(M.parse(base), M.parse(x))
        a, b, c = M.merge(base, x, base), M.merge(base, base, x), M.merge(base, x, x)
        if 'file' in want:
            f = lambda o, t: [f"file {want['section']} #None {o} {t}"]
            check(f'merge(base, {name}, base): one conflict on the file',
                  not a['ok'] and a['text'] is None and kinds(a) == f(want['file'], None), kinds(a))
            check(f'merge(base, base, {name}): one conflict on the file',
                  not b['ok'] and b['text'] is None and kinds(b) == f(None, want['file']), kinds(b))
            both = f(want['file'], None) + f(None, want['file'])
            check(f'merge(base, {name}, {name}): a conflict on the file for each side', not c['ok'] and kinds(c) == both,
                  kinds(c))
            continue
        model = M.parse(x)
        # The output's edition is the lower of the two (rules 10.2), and below edition 3 raw characters are escaped.
        def lv(m):
            f = next((h for h in m.header if h.upper().startswith(b'FILE_DESCRIPTION(')), None)
            k = None if f is None else re.search(rb"'(\d+);(\d+)'\)$", f)
            return (int(k.group(1)), int(k.group(2)), k.group(0)[:-1]) if k else (2, 1, None)
        lb, lx = lv(M.parse(base)), lv(model)
        low = lx if lx[:2] <= lb[:2] else lb
        header = [re.sub(rb"'[^']*'\)$", low[2] + b')', h) if h.upper().startswith(b'FILE_DESCRIPTION(') and low[2]
                  else h for h in model.header]
        canon = M.serialize({'header': header, 'entities': want['entities'], 'data_params': M.parse(base).data_params,
                             'eol': eol})
        canon = canon.encode('utf-8') if isinstance(canon, str) else canon
        canon = canon if low[0] >= 4 else escape_raw(canon)
        if not want['reborn']:
            check(f'merge(base, {name}, base) = {name}', a['ok'] and a['text'] == canon, first_diff(a['text'], canon))
            check(f'merge(base, base, {name}) = {name}', b['ok'] and b['text'] == canon, first_diff(b['text'], canon))
        else:
            ids = lambda r: [f"{k['kind']} #{k['id']}" for k in r['conflicts']]
            reborn = [f'entity #{i}' for i in want['reborn']]
            check(f'merge(base, {name}, base): another instance on the same id is a conflict',
                  not a['ok'] and ids(a) == reborn, ids(a))
            check(f'merge(base, base, {name}): another instance on the same id is a conflict',
                  not b['ok'] and ids(b) == reborn, ids(b))
        check(f'merge(base, {name}, {name}) = {name}', c['ok'] and c['text'] == canon, first_diff(c['text'], canon))

    # Swapping ours and theirs gives the same set of conflicts; with renumber swapped too, the same text.
    s = M.merge(base, theirs, ours, **opts)
    check('swapped: same conflicts', conflict_set(s['conflicts'], True) == conflict_set(r['conflicts'], False),
          dumps(s['conflicts']))
    flipped = 'ours' if opts.get('renumber') == 'theirs' else 'theirs'
    s2 = M.merge(base, theirs, ours, **{**opts, 'renumber': flipped})
    check(f'swapped with renumber "{flipped}": same text', s2['text'] == r['text'], first_diff(s2['text'], r['text']))

    # Reading in chunks gives the same model as reading at once.
    for size in (1, 13, 4096):
        check(f'chunked parse ({size})', M.serialize(chunked_model(ours, size)) == M.serialize(M.parse(ours)))

    # The DATA section read in small pieces (as a large file is, in pieces of 32 MB) gives the same model.
    whole, piece = M.serialize(M.parse(ours)), M.core._FAST_PIECE
    for size in (64, 257, 4096):
        M.core._FAST_PIECE = size
        try:
            check(f'data section in pieces ({size})', M.serialize(M.parse(ours)) == whole)
        finally:
            M.core._FAST_PIECE = piece

    # Models read in chunks merge like texts.
    cm = M.merge(chunked_model(base, 13), chunked_model(ours, 13), chunked_model(theirs, 13), **opts)
    check('merge of chunk-read models', cm['text'] == r['text'] and dumps(cm['conflicts']) == dumps(r['conflicts']),
          first_diff(cm['text'], r['text']))

    # Resolved owner history turns into the same attribute conflicts with resolve_owner_history=False.
    if r['resolved']:
        off = M.merge(base, ours, theirs, **{**opts, 'resolve_owner_history': False})
        keys = lambda cs: [(c['id'], c['attribute'], c['base'], c['ours'], c['theirs']) for c in cs]
        check('resolve_owner_history=False gives conflicts', not off['ok'] and keys(off['conflicts']) == keys(r['resolved']),
              dumps(off['conflicts']))

    compare_with_ifcmerge(folder, info, r, eol)

    # Bytes in give bytes out; text in gives the same file as text.
    def utf8(b):
        try:
            b.decode('utf-8')
            return True
        except UnicodeDecodeError:
            return False
    if not (utf8(base) and utf8(ours) and utf8(theirs)):  # the text of a file in another encoding is not its bytes
        base, ours, theirs = (x.decode('utf-8', 'replace').encode('utf-8') for x in (base, ours, theirs))
    as_text = M.merge(base.decode('utf-8'), ours.decode('utf-8'), theirs.decode('utf-8'), **{**opts, 'partial': True})
    as_bytes = M.merge(base, ours, theirs, **{**opts, 'partial': True})
    same_text = (as_text['text'] is None if as_bytes['text'] is None
                 else isinstance(as_text['text'], str) and as_text['text'].encode('utf-8') == as_bytes['text'])
    check('text in gives the same file as text', same_text and dumps(as_text['conflicts']) == dumps(r['conflicts']))

    # The command line: exit code 0 or 1, the merged file written only when the merge succeeds, the report as JSON.
    with tempfile.TemporaryDirectory() as tmp:
        out, report = Path(tmp) / 'merged.ifc', Path(tmp) / 'report.json'
        args = [str(folder / 'base.ifc'), str(folder / 'ours.ifc'), str(folder / 'theirs.ifc'), str(out),
                '--report', str(report)] + cli_options(info.get('options') or {})
        if info.get('align'):
            args += ['--align', info['align']]
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            code = cli(args)
        rep = json.loads(report.read_text('utf-8')) if report.exists() else {}
        check('command line: exit code and file', code == (0 if r['ok'] else 1) and out.exists() == r['ok']
              and (not r['ok'] or out.read_bytes() == r['text']), f'exit {code}')
        check('command line: report', rep.get('ok') == r['ok'] and dumps(rep.get('conflicts')) == dumps(r['conflicts'])
              and dumps(rep.get('resolved')) == dumps(r['resolved'])
              and dumps(rep.get('renumbered')) == dumps(r['renumbered']), dumps(rep)[:300])
        # With --partial, a case that fails on conflicts not on the file writes its partial output.
        if not r['ok']:
            with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                code = cli(args + ['--partial'])
            want = (folder / 'partial.ifc').read_bytes() if (folder / 'partial.ifc').exists() else None
            check('command line: --partial', code == 1 and (out.read_bytes() == want if want is not None
                                                            else not out.exists()), f'exit {code}')
    print('  ok' if failures == before else '  FAILED')


# ---------------------------------------------------------------------------------------------------- ifcmerge

tally = {'agrees': [], 'differs': [], 'none': []}


def unique_sorted(keys):
    return sorted(set(keys))


def ours_keys(conflicts):
    """Our conflicts as comparable keys (ifcmerge's attribute index counts from 1, ours from 0)."""
    return unique_sorted(
        f"deleted #{c['ref']}" if c['kind'] == 'reference-to-deleted'
        else f"attribute #{c['id']} {c['attribute']}" if c['kind'] == 'attribute' else f"{c['kind']} #{c['id']}"
        for c in conflicts)


def ifcmerge_keys(report):
    kind = {'attribute_conflict': 'attribute', 'entity_deleted_and_modified': 'delete-modify', 'class_changed': 'entity',
            'required_entity_deleted': 'deleted'}
    return unique_sorted(
        f"attribute #{c['entity_id']} {c['attribute_index'] - 1}" if c['type'] == 'attribute_conflict'
        else f"{kind.get(c['type'], c['type'])} #{c['entity_id']}" for c in report['conflicts'])


def compare_with_ifcmerge(folder: Path, info, r, eol):
    """Compares our result with ifcmerge's reference result, when there is one: the same merged file (after reading
    both in canonical form), or a failure on the same conflicts. case.json says whether the case agrees or differs on
    purpose."""
    ref_ifc, ref_txt = folder / 'reference.ifc', folder / 'reference.txt'
    declared = info.get('ifcmerge') or {'agrees': None}
    agrees, detail = None, ''
    if ref_ifc.exists():
        raw = ref_ifc.read_bytes()
        canon = None
        try:
            canon = M.serialize(M.parse(raw), eol)
        except M.ParseError as e:
            detail = f'reference.ifc does not read: {e}'
        if canon is not None:
            agrees = r['ok'] and canon == r['text']
            if agrees:
                detail = 'same file, byte for byte' if raw == r['text'] else 'same file after canonical reading'
            elif r['ok']:
                detail = 'different file, ' + first_diff(canon, r['text']).replace(': got ', ': ifcmerge ').replace(
                    ', expected ', ', we ')
            else:
                detail = 'ifcmerge merges, we fail'
        else:
            agrees = False
    elif ref_txt.exists():
        txt = ref_txt.read_text('utf-8')
        at = txt.find('{')
        theirs_keys = ifcmerge_keys(json.loads(txt[at:])) if at >= 0 else []
        if r['ok']:
            agrees, detail = False, 'ifcmerge fails (' + ', '.join(theirs_keys) + '), we merge'
        else:
            our_keys = ours_keys(r['conflicts'])
            agrees = our_keys == theirs_keys
            detail = ('both fail on ' + ', '.join(our_keys) if agrees
                      else 'both fail, ifcmerge on ' + ', '.join(theirs_keys) + '; we on ' + ', '.join(our_keys))
    if agrees is None:
        tally['none'].append(info['name'])
        print('  ifcmerge: no reference result' + (f" ({declared['reason']})" if declared.get('reason') else ''))
        return
    tally['agrees' if agrees else 'differs'].append(info['name'])
    if agrees:
        print(f'  ifcmerge: agrees ({detail})')
    else:
        print('  ifcmerge: differs' + (' on purpose' if declared.get('agrees') is False else '') + f' ({detail})'
              + ('\n    reason: ' + declared['reason'] if declared.get('reason') else ''))
    check('ifcmerge ' + ('agrees' if declared.get('agrees') else 'differs') + ' as case.json says',
          declared.get('agrees') == agrees)


def parser_checks():
    print('parser')
    head = ("ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION((''),'2;1');\nFILE_NAME('','',(''),(''),'','','');\n"
            "FILE_SCHEMA(('IFC4'));\nENDSEC;\n")
    file = lambda data: head + 'DATA;\n' + data + '\nENDSEC;\nEND-ISO-10303-21;\n'

    def throws(name, text, pattern):
        msg = None
        try:
            M.parse(text)
        except M.ParseError as e:
            msg = str(e)
        check(name, msg is not None and re.search(pattern, msg) is not None, msg or 'no error')

    throws('duplicate id', file('#1=IFCA($);\n#1=IFCB($);'), r'Duplicate entity id #1')
    throws('unterminated string', file("#1=IFCA('abc);"), r'Unexpected end of input')
    throws('missing end', head + 'DATA;\n#1=IFCA($);\nENDSEC;\n', r'Missing END-ISO-10303-21')
    throws('second DATA section', head + 'DATA;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n', r'Only one DATA section')
    throws('bad record', file('#1=IFCA;'), r'Bad record for #1')
    m = M.parse(file("#1 = IFCA( 'a '' b;c /*x*/' , /* note */ (#2 ,\n #3) ) ;\n#2=IFCB(.T.,$,*);#3=(IFCC()IFCD(1.));"))
    check('canonical record', m.entities.get(1) == "IFCA('a '' b;c /*x*/',(#2,#3))", m.entities.get(1))
    check('two records on one line', m.entities.get(2) == 'IFCB(.T.,$,*)' and m.entities.get(3) == '(IFCC()IFCD(1.))')
    check('text after END is ignored', len(M.parse(file('#1=IFCA($);') + "trailing 'garbage").entities) == 1)
    check('byte order mark', len(M.parse('﻿' + file('#1=IFCA($);')).entities) == 1)
    crlf = M.parse(file('#1=IFCA($);').replace('\n', '\r\n'))
    check('line breaks of the input', crlf.eol == b'\r\n' and M.serialize(crlf).find('\r\n') > 0)

    # Sparse ids out of file order use the dict lookup instead of the dense table.
    sb = file('#9000000=IFCA(#3);\n#3=IFCB(1.);\n#5000000=IFCC($);')
    so = file('#9000000=IFCA(#3);\n#3=IFCB(2.);\n#5000000=IFCC($);\n#9000001=IFCD(#5000000);')
    st = file('#9000000=IFCA(#3);\n#3=IFCB(1.);\n#5000000=IFCC(.T.);\n#9000001=IFCE(#3);')
    sm = M.merge(sb, so, st)
    sx = file('#3=IFCB(2.);\n#5000000=IFCC(.T.);\n#9000000=IFCA(#3);\n#9000001=IFCE(#3);\n#9000002=IFCD(#5000000);')
    check('sparse ids: lookup', M.parse(sb).entities.get(5000000) == 'IFCC($)' and 4 not in M.parse(sb).entities)
    check('sparse ids: merge, sorted output and renumbering', sm['ok'] and sm['text'] == sx)
    throws('sparse ids: duplicate', file('#9000000=IFCA($);\n#3=IFCB($);\n#9000000=IFCC($);'),
           r'Duplicate entity id #9000000')

    # Ids have at most 15 digits, so that both versions hold them exactly (rules 2.5, 4.2).
    big = 999999999999999

    def raised(fn):
        try:
            fn()
        except Exception as e:  # noqa: BLE001 - the check looks at what was raised
            return e
        return None

    throws('id with 16 digits', file('#1000000000000000=IFCA($);'), r'Entity id has more than 15 digits')
    throws('id with 25 digits', file('#1234567890123456789012345=IFCA($);'), r'Entity id has more than 15 digits')
    check('id with 15 digits', M.parse(file(f'#{big}=IFCA($);')).entities.get(big) == 'IFCA($)')
    check('id with leading zeros past 15 digits',
          M.parse(file('#0000000000000000007=IFCA($);')).entities.get(7) == 'IFCA($)')
    lb, lo, lt = file('#1=IFCA($);'), file('#1=IFCA($);\n#2=IFCB($);'), file('#1=IFCA($);\n#2=IFCC($);')
    near = M.merge(lb, lo, lt, id_floor=big - 9)
    check('new ids up to 15 digits', near['ok'] and near['text'].find(f'#{big - 8}=IFCB($);') > 0, near['text'])
    over = raised(lambda: M.merge(lb, lo, lt, id_floor=big))
    check('new ids past 15 digits', isinstance(over, M.IdRangeError) and over.code == 'IFC3WAY_RANGE'
          and 'New ids would have more than 15 digits' in str(over), repr(over))
    floor = raised(lambda: M.merge(lb, lo, lt, id_floor=big + 1))
    check('id floor past 15 digits', isinstance(floor, M.IdRangeError)
          and 'id_floor must be at most 999999999999999' in str(floor), repr(floor))
    hand_big = raised(lambda: M.merge({'header': M.parse(lb).header, 'entities': {2 ** 70: 'IFCA()'}}, lb, lb))
    check('hand-built id past 15 digits', isinstance(hand_big, M.IdRangeError) and not isinstance(hand_big, M.ParseError),
          repr(hand_big))
    # A side with an id far above base's dense ids merges without a table that large (it ran out of memory in 0.6.0).
    far = raised(lambda: M.merge(lb, file('#1=IFCA($);\n#900000000000=IFCB($);'), lb))
    if far is None:
        far = M.merge(lb, file('#1=IFCA($);\n#900000000000=IFCB($);'), lb)
        check('an added id far above the others', far['ok'] and '#900000000000=IFCB($);' in far['text'], far['text'])
    else:
        check('an added id far above the others', False, repr(far))
    # Unknown values of the options edition and strings (rules 13).
    bad_edition = raised(lambda: M.merge(lb, lo, lt, edition='newest'))
    check('unknown edition', isinstance(bad_edition, ValueError) and not isinstance(bad_edition, M.IdRangeError) and 'Unknown edition newest' in str(bad_edition),
          repr(bad_edition))
    bad_strings = raised(lambda: M.merge(lb, lo, lt, strings='raw'))
    check('unknown strings', isinstance(bad_strings, ValueError) and not isinstance(bad_strings, M.IdRangeError) and 'Unknown strings raw' in str(bad_strings),
          repr(bad_strings))
    with tempfile.TemporaryDirectory() as tmp:
        names = []
        for name, text in (('base', lb), ('ours', lo), ('theirs', lt)):
            (Path(tmp) / f'{name}.ifc').write_text(text, 'utf-8')
            names.append(str(Path(tmp) / f'{name}.ifc'))
        out, report = Path(tmp) / 'merged.ifc', Path(tmp) / 'report.json'
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            try:
                code = cli(names + [str(out), '--id-floor', str(big + 1)])
            except SystemExit as e:
                code = e.code
        check('command line: id floor past 15 digits', code == 2, f'exit {code}')
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            code = cli(names + [str(out), '--id-floor', str(big), '--report', str(report)])
        rep = json.loads(report.read_text('utf-8')) if report.exists() else {}
        check('command line: new ids past 15 digits', code == 2 and not out.exists()
              and rep.get('error', {}).get('code') == 'IFC3WAY_RANGE', f'exit {code} {rep}')
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            try:
                code = cli(names + [str(out), '--encoding', 'ours=klingon'])
            except SystemExit as e:
                code = e.code
        check('command line: unknown encoding', code == 2, f'exit {code}')
        for flag, value in (('--edition', 'newest'), ('--strings', 'raw')):
            with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                try:
                    code = cli(names + [str(out), flag, value])
                except SystemExit as e:
                    code = e.code
            check(f'command line: unknown {flag[2:]}', code == 2 and not out.exists(), f'exit {code}')
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            code = cli(names + [str(out), '--encoding', 'theirs=windows-1250', '--report', str(report)])
        rep = json.loads(report.read_text('utf-8')) if report.exists() else {}
        check('command line: --encoding', code == 0 and rep['stats']['encodings']['theirs']['encoding'] == 'windows-1250'
              and rep['stats']['encodings']['theirs']['certain'], f'exit {code}')
        # A device such as nul or /dev/null is written directly, since nothing can be moved over it.
        out.unlink()
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            code = cli(names + [os.devnull, '--report', os.devnull])
        check('command line: merged file and report to a device', code == 0 and not out.exists(), f'exit {code}')

    # A hand-built model with a dict of records is accepted.
    hand = {'header': M.parse(sb).header, 'entities': {2: 'IFCB()', 1: 'IFCA(#2)'}, 'data_params': '', 'eol': '\n'}
    check('hand-built model', M.serialize(hand) == file('#1=IFCA(#2);\n#2=IFCB();')
          and M.merge(hand, hand, hand)['text'] == M.serialize(hand))

    # A parse error in merge names the input.
    named = None
    try:
        M.merge(sb, so, file('#1=IFCA;'))
    except M.ParseError as e:
        named = (e.input, e.line, str(e))
    check('parse error names the input', named is not None and named[0] == 'theirs' and named[2].startswith('theirs: '),
          named)
    print('  ok')


def name_checks():
    """Attribute names in conflicts (rules 9.1): by the schema that base names, in the header by ISO 10303-21."""
    print('attribute names')

    def file(schema, author, type_, name, last):
        return ("ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION((''),'2;1');\nFILE_NAME('','',('%s'),(''),'','','');\n"
                "FILE_SCHEMA(('%s'));\nENDSEC;\nDATA;\n#1=%s('0aBcDeFgHiJkLmNoPqRsTu',$,'%s',$,$,$,$,$,%s);\n"
                "ENDSEC;\nEND-ISO-10303-21;\n" % (author, schema, type_, name, last))

    # Both sides change the author, the wall's name (2) and its last attribute (8: PredefinedType from IFC4 on;
    # IfcWall has only eight attributes in IFC2X3).
    for schema, type_, want in [('IFC4', 'IFCWALL', ['Name', 'PredefinedType']),
                                ('IFC4X3_ADD2', 'IFCWALL', ['Name', 'PredefinedType']),
                                ('IFC2X3', 'IFCWALL', ['Name', None]), ('ifc4', 'IfcWall', ['Name', 'PredefinedType']),
                                ('IFC4X1', 'IFCWALL', [None, None]), ('IFC4', 'IFCNOSUCHTYPE', [None, None])]:
        r = M.merge(file(schema, '', type_, 'a', '.STANDARD.'), file(schema, 'x', type_, 'b', '.MOVABLE.'),
                    file(schema, 'y', type_, 'c', '.PARTITIONING.'))
        got = [c['attributeName'] for c in r['conflicts']]
        check(f'names in {schema} for {type_}', got == ['author'] + want, dumps(got))
    print('  ok')


def package_checks():
    """The two versions carry the same version number, and the package's licence file is the repository's."""
    print('package')
    js = re.search(r"const VERSION = '([^']*)';", (ROOT / 'src' / 'ifc3way.js').read_text('utf-8'))
    check('same version in JavaScript and Python', js is not None and js.group(1) == M.__version__,
          js.group(1) if js else 'no VERSION in src/ifc3way.js')
    check('python/LICENSE is LICENSE', (ROOT / 'python' / 'LICENSE').read_bytes() == (ROOT / 'LICENSE').read_bytes())
    check('speedups/LICENSE is LICENSE', (ROOT / 'speedups' / 'LICENSE').read_bytes() == (ROOT / 'LICENSE').read_bytes())
    cargo = re.search(r'^version = "([^"]*)"', (ROOT / 'speedups' / 'Cargo.toml').read_text('utf-8'), re.M)
    check('the speedups carry the same version', cargo is not None and cargo.group(1) == M.__version__,
          cargo.group(1) if cargo else 'no version in speedups/Cargo.toml')
    # CHANGELOG.md: the version has a section, and "unchanged since X" holds the script's SHA-256 at X.
    log = (ROOT / 'CHANGELOG.md').read_text('utf-8')
    check('CHANGELOG.md has the version', f'\n## {M.__version__} (' in log, M.__version__)
    since = re.search(r'\n## Unreleased\n[\s\S]*?`src/ifc3way\.js`: unchanged since ([^.\s]+(?:\.[0-9]+)*)\.', log)
    if since:
        at = re.search(r'\n## ' + re.escape(since.group(1)) + r' \([^)]*\)\n[\s\S]*?SHA-256 `([0-9a-f]{64})`', log)
        sha = hashlib.sha256((ROOT / 'src' / 'ifc3way.js').read_bytes()).hexdigest()
        check('src/ifc3way.js unchanged as CHANGELOG.md says', at is not None and at.group(1) == sha,
              f'{since.group(1)}: {at.group(1) if at else "no SHA-256"} vs {sha}')
    print('  ok')


def same_value_checks():
    """The quick comparison of two values (only where they differ) against the whole normalized forms (rules 2.8), on
    the records of the corpus with values written in other forms and with real changes, also inside strings."""
    print('same value')
    import random
    rng = random.Random(7)
    forms = [(b"'", b"'"), (b'0.', b'0.0'), (b'0.', b'0.E0'), (b'#1', b'#01'), (b',3', b',03'), (b'1.', b'1.0E0'),
             (b'a', b'\\X\\61'), (b'e', b'\\X2\\0065\\X0\\'), (b"''", b"\\X2\\0027\\X0\\"), (b'(', b'('), (b',', b',')]
    records = []
    for d in sorted(CORPUS.iterdir()):
        if (d / 'base.ifc').exists():
            records += [r.encode('utf-8') for r in M.parse((d / 'base.ifc').read_bytes()).entities.values()][:40]
    wrong, tried, equal = [], 0, 0
    for rec in records:
        for _ in range(6):
            other = rec
            for _ in range(rng.randint(1, 3)):
                a, b = rng.choice(forms)
                if rng.random() < 0.3:
                    a, b = b, a
                k = other.find(a, rng.randrange(len(other)))
                if k < 0:
                    k = other.find(a)
                if k >= 0:
                    other = other[:k] + b + other[k + len(a):]
                if rng.random() < 0.25:  # a real change, sometimes inside a string
                    k = rng.randrange(len(other))
                    other = other[:k] + rng.choice([b'x', b'9', b"'", b',', b'.']) + other[k:]
            tried += 1
            want = M.core.value_form(rec) == M.core.value_form(other)
            equal += want and rec != other
            if M.core.same_value(rec, other) != want:
                wrong.append((rec, other))
    check(f'same_value as the whole normalized forms ({tried} pairs, {equal} equal in other texts)', not wrong, repr(wrong[:2]))
    print(f'  ok: {tried} pairs, {equal} equal in other texts')


def speedups_checks():
    """With the optional speedups in Rust installed, their reading of a DATA section gives what the Python fast path
    gives, on every corpus file and on many changed copies of them: the same statements and ids, or None for both."""
    C = M.core
    if not C.SPEEDUPS:
        print('speedups: not installed, Python only')
        return
    print('speedups')
    import random
    rng = random.Random(11)
    rust = C._data_statements

    def both(data):
        k = data.find(b'DATA;')
        if k < 0:
            return True
        i, eol = k + 5, (b'\r\n' if b'\r\n' in data[:200] else b'\n')
        C._data_statements = None
        try:
            want = C._fast_data(data, i, eol)
        finally:
            C._data_statements = rust
        got = C._fast_data(data, i, eol)
        if want is None or got is None:
            return want is None and got is None
        return want[0] == got[0] and list(want[1]) == list(got[1]) and want[2] == got[2]

    files = [p.read_bytes() for d in sorted(CORPUS.iterdir()) for p in sorted(d.glob('*.ifc'))]
    wrong = [n for n, data in enumerate(files) if not both(data)]
    pieces = [b' ', b'\n', b'/', b'/* c */', b"'", b"''", b';', b'(', b')', b'#', b'#0', b'#007=', b'=', b'\t', b'\x00',
              b'\xc3\xa4', b'A', b'0', b'$', b'.', b',', b'"']
    tried = 0
    for _ in range(4000):
        data = rng.choice(files)
        k = data.find(b'DATA;')
        if k < 0:
            continue
        for _ in range(rng.randint(1, 3)):
            at = rng.randrange(k + 5, len(data))
            data = data[:at] + rng.choice(pieces) + data[at + rng.choice((0, 0, 1)):]
        tried += 1
        if not both(data):
            wrong.append(data[k:k + 300])
    check(f'speedups read DATA as Python does ({len(files)} files, {tried} changed copies)', not wrong, repr(wrong[:2]))
    print('  ok')


def main() -> int:
    parser_checks()
    name_checks()
    speedups_checks()
    same_value_checks()
    package_checks()
    folders = sorted(d for d in CORPUS.iterdir() if (d / 'case.json').exists())
    for d in folders:
        run_case(d)
    print(f"\nifcmerge reference: {len(tally['agrees'])} agree, {len(tally['differs'])} differ on purpose ("
          + ', '.join(n[:2] for n in tally['differs']) + f"), {len(tally['none'])} without a reference ("
          + ', '.join(n[:2] for n in tally['none']) + ')')
    print(f'{len(folders)} cases, {checks} checks, {failures} failures')
    return 0 if failures == 0 else 1


if __name__ == '__main__':
    sys.exit(main())
