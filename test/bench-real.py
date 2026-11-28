# Timing and peak memory of python/ifcmerge_py on a real model: the Python counterpart of test/bench-real.js. The model
# is only read; ours and theirs are built from it in memory, with the same edits from the same seed as in the
# JavaScript script, and are never written to disk. For a model in UTF-8 the merged output is therefore byte for byte
# the one JavaScript writes, and the two scripts print the same sha256. Each run is a fresh process, so that its peak
# memory belongs to that run alone.
#
#   python -I test/bench-real.py <model.ifc> [--scenario conflicts|clean] [--runs 3] [--sequential]
#
# The edits and the scenarios are described at the top of test/bench-real.js.
import argparse
import hashlib
import json
import re
import subprocess
import sys
import time
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'python'))


# ---------------------------------------------------------------------------------------------------- edits

def prng(seed: int):
    """The generator of test/bench-real.js, in 32-bit arithmetic."""
    state = seed & 0xFFFFFFFF

    def rnd() -> float:
        nonlocal state
        state = (state + 0x6D2B79F5) & 0xFFFFFFFF
        t = ((state ^ (state >> 15)) * (1 | state)) & 0xFFFFFFFF
        t = ((t + (((t ^ (t >> 7)) * (61 | t)) & 0xFFFFFFFF)) & 0xFFFFFFFF) ^ t
        return (t ^ (t >> 14)) / 4294967296

    return rnd


def shuffle(items: list, rnd) -> list:
    for i in range(len(items) - 1, 0, -1):
        j = int(rnd() * (i + 1))
        items[i], items[j] = items[j], items[i]
    return items


def js_number(x: float) -> str:
    """The number as JavaScript's String(x) writes it."""
    if x == 0:
        return '0'
    sign, digits, exp = Decimal(repr(x)).as_tuple()
    d = ''.join(map(str, digits)).rstrip('0') or '0'
    exp += len(digits) - len(d)
    k, n = len(d), len(d) + exp
    if k <= n <= 21:
        s = d + '0' * (n - k)
    elif 0 < n <= 21:
        s = d[:n] + '.' + d[n:]
    elif -6 < n <= 0:
        s = '0.' + '0' * -n + d
    else:
        s = d[0] + ('.' + d[1:] if k > 1 else '') + 'e' + ('+' if n > 0 else '-') + str(abs(n - 1))
    return ('-' if sign else '') + s


_TOKEN = re.compile(r"'(?:[^']|'')*'|[(),]|[^'(),]+")


def attrs(rec: str):
    """The type name and the top-level attributes of a record TYPE(...)."""
    p = rec.index('(')
    out, cur, depth = [], [], 0
    for tok in _TOKEN.findall(rec[p + 1:-1]):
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


def join(a) -> str:
    return a[0] + '(' + ','.join(a[1]) + ')'


WANT = (b'IFCFLOWSEGMENT', b'IFCFLOWFITTING', b'IFCCARTESIANPOINT', b'IFCSTYLEDITEM',
        b'IFCRELCONTAINEDINSPATIALSTRUCTURE', b'IFCPROPERTYSET')
B64 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$'


def guid(rnd) -> str:
    return B64[int(rnd() * 4)] + ''.join(B64[int(rnd() * 64)] for _ in range(21))


def variants(text: bytes, conflicts: bool):
    """Builds ours and theirs from the base text; returns their texts and the number of deliberate conflicts.

    An entity line is known by the offset where it starts, which orders the lines as the file does.
    """
    eol = b'\r\n' if b'\r\n' in text else b'\n'
    data = text.index(b'\nDATA;') + 1
    end = text.rindex(b'\nENDSEC;') + 1
    first = text.index(b'\n', data) + 1
    max_id = max(map(int, re.compile(rb'^#(\d+)=', re.M).findall(text, first, end)))
    by_type = {w: [] for w in WANT}
    ids = {}
    for m in re.compile(rb'^#(\d+)=(' + b'|'.join(WANT) + rb')\(', re.M).finditer(text, first, end):
        by_type[m.group(2)].append(m.start())
        ids[m.start()] = int(m.group(1))

    def stop(k: int) -> int:
        nl = text.index(b'\n', k)
        return nl - 1 if text[nl - 1] == 13 else nl

    def rec(k: int) -> str:
        return text[text.index(b'=', k) + 1:stop(k) - 1].decode('utf-8', 'surrogateescape')

    rnd = prng(20261128)
    pick = lambda w: shuffle(list(by_type[w]), rnd)
    elements = pick(b'IFCFLOWSEGMENT') + pick(b'IFCFLOWFITTING')
    points = pick(b'IFCCARTESIANPOINT')
    styled = pick(b'IFCSTYLEDITEM')
    psets = by_type[b'IFCPROPERTYSET']
    # The longest containment relationship, counted in UTF-16 units as JavaScript counts; the first one when equal.
    width = lambda k: len(text[k:stop(k)].decode('utf-8', 'surrogateescape').encode('utf-16-le', 'surrogatepass')) // 2
    contain = max(by_type[b'IFCRELCONTAINEDINSPATIALSTRUCTURE'], key=width)
    sides = [{'name': 'O', 'edits': {}, 'added': []}, {'name': 'T', 'edits': {}, 'added': []}]
    renamed, deleted = [[], []], [[], []]

    for n, s in enumerate(sides):
        # 600 to rename, 2 to copy and 124 to give a property set: 726 elements a side.
        els = elements[n * 750:n * 750 + 750]
        if len(els) < 726:
            raise SystemExit('the model has too few flow segments and fittings for these edits')
        for i in range(600):
            a = attrs(rec(els[i]))
            a[1][2] = f"'Renamed {s['name']} {i}'"
            s['edits'][els[i]] = join(a)
            renamed[n].append(els[i])
        for k in points[n * 400:n * 400 + 400]:
            a = attrs(rec(k))
            xyz = a[1][0][1:-1].split(',')
            xyz[0] = js_number(float(xyz[0]) + 0.5)
            a[1][0] = '(' + ','.join(xyz) + ')'
            s['edits'][k] = join(a)
        for k in styled[n * 200:n * 200 + 200]:
            s['edits'][k] = None
            deleted[n].append(k)
        nxt = max_id + 1

        def add(r: str, s=s) -> int:
            nonlocal nxt
            id_ = nxt
            nxt += 1
            s['added'].append(f'#{id_}={r};')
            return id_

        # Two new flow segments, copies of existing ones with a new GlobalId, added to the largest containment.
        segs = []
        for i in range(2):
            a = attrs(rec(els[600 + i]))
            a[1][0] = f"'{guid(rnd)}'"
            a[1][2] = f"'New segment {s['name']} {i}'"
            segs.append(add(join(a)))
        c = attrs(rec(contain))
        c[1][4] = c[1][4][:-1] + ''.join(f',#{id_}' for id_ in segs) + ')'
        s['edits'][contain] = join(c)
        # 124 property sets for existing elements.
        for i in range(124):
            p1 = add("IFCPROPERTYSINGLEVALUE('Checked',$,IFCBOOLEAN(.T.),$)")
            p2 = add(f"IFCPROPERTYSINGLEVALUE('Note',$,IFCLABEL('Side {s['name']} {i}'),$)")
            ps = add(f"IFCPROPERTYSET('{guid(rnd)}',#2,'Pset_Review',$,(#{p1},#{p2}))")
            target = ids[deleted[0][1]] if conflicts and n == 1 and i == 0 else ids[els[602 + i]]
            add(f"IFCRELDEFINESBYPROPERTIES('{guid(rnd)}',#2,$,$,(#{target}),#{ps})")
        # Two properties added to the same existing property set on both sides.
        q = [add(f"IFCPROPERTYSINGLEVALUE('Extra {s['name']} 1',$,IFCLABEL('x'),$)"),
             add(f"IFCPROPERTYSINGLEVALUE('Extra {s['name']} 2',$,IFCLABEL('y'),$)")]
        pa = attrs(rec(psets[0]))
        pa[1][4] = pa[1][4][:-1] + ''.join(f',#{id_}' for id_ in q) + ')'
        s['edits'][psets[0]] = join(pa)

    expected = 0
    if conflicts:
        t = sides[1]
        for i in range(3):
            a = attrs(rec(renamed[0][i]))
            a[1][2] = f"'Conflict T {i}'"
            t['edits'][renamed[0][i]] = join(a)
        a = attrs(rec(deleted[0][0]))
        a[1][2] = "'Changed by T'"
        t['edits'][deleted[0][0]] = join(a)
        expected = 5

    def build(s) -> bytes:
        parts, at = [], 0
        for k in sorted(s['edits']):
            r = s['edits'][k]
            parts.append(text[at:k])
            if r is None:
                at = text.index(b'\n', k) + 1
            else:
                parts.append(f'#{ids[k]}={r};'.encode('utf-8', 'surrogateescape'))
                at = stop(k)
        added = '\n'.join(s['added']).encode('utf-8', 'surrogateescape').replace(b'\n', eol) + eol
        parts += [text[at:end], added, text[end:]]
        return b''.join(parts)

    return build(sides[0]), build(sides[1]), expected


# ---------------------------------------------------------------------------------------------------- runs

def peak_bytes() -> int:
    """The largest resident size this process has had."""
    if sys.platform == 'win32':
        import ctypes
        from ctypes import wintypes

        class Counters(ctypes.Structure):
            _fields_ = [('cb', wintypes.DWORD), ('PageFaultCount', wintypes.DWORD),
                        ('PeakWorkingSetSize', ctypes.c_size_t), ('WorkingSetSize', ctypes.c_size_t),
                        ('QuotaPeakPagedPoolUsage', ctypes.c_size_t), ('QuotaPagedPoolUsage', ctypes.c_size_t),
                        ('QuotaPeakNonPagedPoolUsage', ctypes.c_size_t), ('QuotaNonPagedPoolUsage', ctypes.c_size_t),
                        ('PagefileUsage', ctypes.c_size_t), ('PeakPagefileUsage', ctypes.c_size_t)]

        kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        kernel32.K32GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(Counters), wintypes.DWORD]
        kernel32.K32GetProcessMemoryInfo.restype = wintypes.BOOL
        c = Counters()
        c.cb = ctypes.sizeof(Counters)
        if not kernel32.K32GetProcessMemoryInfo(kernel32.GetCurrentProcess(), ctypes.byref(c), c.cb):
            raise ctypes.WinError(ctypes.get_last_error())
        return c.PeakWorkingSetSize
    import resource
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return peak if sys.platform == 'darwin' else peak * 1024


def mb(b: int) -> int:
    return round(b / 1048576)


def child(model: str, scenario: str, sequential: bool) -> None:
    import ifcmerge_py as M
    base = Path(model).read_bytes()
    ours, theirs, expected = variants(base, scenario == 'conflicts')
    gen_peak = peak_bytes()
    t0 = time.perf_counter()
    if sequential:  # as the command line reads: one file at a time, each text let go once it is a model
        B = M.parse(base)
        del base
        O = M.share_statements(M.parse(ours), B)
        del ours
        T = M.share_statements(M.parse(theirs), B)
        del theirs
    else:
        B, O, T = M.parse(base), M.parse(ours), M.parse(theirs)
    t1 = time.perf_counter()
    r = M.merge(B, O, T, partial=scenario == 'conflicts')
    t2 = time.perf_counter()
    peak = peak_bytes()
    out = {
        'lib': 'ifcmerge_py', 'scenario': scenario, 'output': 'bytes', 'reading': 'sequential' if sequential else 'texts held', 'ok': r['ok'], 'conflicts': len(r['conflicts']),
        'expectedConflicts': expected, 'kinds': ','.join(sorted(c['kind'] for c in r['conflicts'])),
        'renumbered': r['stats']['renumbered'], 'setMerges': r['stats']['setMerges'],
        'parse': round((t1 - t0) * 1000), 'merge': r['stats']['ms']['merge'], 'write': r['stats']['ms']['serialize'],
        'total': round((t2 - t0) * 1000), 'peakMb': mb(peak), 'genPeakMb': mb(gen_peak),
        'outputMb': mb(len(r['text'])), 'sha256': hashlib.sha256(r['text']).hexdigest()[:16],
    }
    sys.stdout.write(json.dumps(out) + '\n')


def parent(args) -> int:
    results = []
    for i in range(args.runs):
        p = subprocess.run([sys.executable, '-I', '-X', 'utf8', __file__, args.model, '--scenario', args.scenario,
                            '--child'] + (['--sequential'] if args.sequential else []),
                           capture_output=True, text=True, encoding='utf-8')
        if p.returncode != 0:
            print(f'run {i + 1} failed: ' + ' | '.join(p.stderr.strip().splitlines()[-5:]))
            continue
        r = json.loads(p.stdout.strip().splitlines()[-1])
        results.append(r)
        print(json.dumps(r))
    if not results:
        return 1
    med = lambda k: sorted(r[k] for r in results)[len(results) // 2]
    rng = lambda k: f'{min(r[k] for r in results)}-{max(r[k] for r in results)}'
    print(f"median of {len(results)} (ifcmerge_py, {args.scenario}): parse {med('parse')} ms ({rng('parse')}), "
          f"merge {med('merge')} ms ({rng('merge')}), write {med('write')} ms ({rng('write')}), total {med('total')} ms "
          f"({rng('total')}), peak {med('peakMb')} MB ({rng('peakMb')}), generation peak {med('genPeakMb')} MB")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description='Timing and peak memory of ifcmerge_py on a real model.')
    ap.add_argument('model')
    ap.add_argument('--scenario', choices=('conflicts', 'clean'), default='conflicts')
    ap.add_argument('--runs', type=int, default=3)
    ap.add_argument('--sequential', action='store_true',
                    help='read the files one at a time and let each text go, as the command line does')
    ap.add_argument('--child', action='store_true', help=argparse.SUPPRESS)
    args = ap.parse_args()
    if not Path(args.model).is_file():
        ap.error('the model does not exist')
    if args.child:
        child(args.model, args.scenario, args.sequential)
        return 0
    return parent(args)


if __name__ == '__main__':
    sys.exit(main())
