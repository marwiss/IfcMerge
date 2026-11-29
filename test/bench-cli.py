"""
Times three-way merge tools as programs on the folders that test/bench-inputs.js writes: wall time and peak memory of
each run, its exit code and the SHA-256 of what it wrote. Standard library only; Linux, macOS and Windows.

    python -I test/bench-cli.py DIR [--rounds 3] [--json results.json] NAME=COMMAND [NAME=COMMAND ...]

COMMAND is split like a POSIX shell line, and {base}, {ours}, {theirs} and {out} are replaced by the paths in each case
folder, for example

    js='node test/merge-files.js {base} {ours} {theirs} {out}'
    py='python -I -m ifcmerge_py {base} {ours} {theirs} {out}'

Every round runs every case once with every tool; the order of the tools turns by one each round, so that a slow
neighbour on the machine does not always fall on the same tool. Standard output and standard error are discarded; the
last lines of standard error are shown for an exit code above 1. The table gives the median and the range of the
rounds, and each tool's median time relative to the fastest tool on that case.
"""
from __future__ import annotations

import hashlib
import json
import os
import shlex
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def peak_of(proc: subprocess.Popen) -> tuple[int, float]:
    """Waits for the process; returns its exit code and peak memory in MB."""
    if os.name == 'nt':
        import ctypes
        from ctypes import wintypes

        class Counters(ctypes.Structure):
            _fields_ = [('cb', wintypes.DWORD), ('PageFaultCount', wintypes.DWORD),
                        ('PeakWorkingSetSize', ctypes.c_size_t), ('WorkingSetSize', ctypes.c_size_t),
                        ('QuotaPeakPagedPoolUsage', ctypes.c_size_t), ('QuotaPagedPoolUsage', ctypes.c_size_t),
                        ('QuotaPeakNonPagedPoolUsage', ctypes.c_size_t), ('QuotaNonPagedPoolUsage', ctypes.c_size_t),
                        ('PagefileUsage', ctypes.c_size_t), ('PeakPagefileUsage', ctypes.c_size_t)]
        code = proc.wait()
        c = Counters()
        c.cb = ctypes.sizeof(c)
        ok = ctypes.windll.psapi.GetProcessMemoryInfo(wintypes.HANDLE(int(proc._handle)), ctypes.byref(c), c.cb)
        return code, (c.PeakWorkingSetSize / 1048576 if ok else float('nan'))
    _, status, usage = os.wait4(proc.pid, 0)
    proc.returncode = os.waitstatus_to_exitcode(status)
    scale = 1 if sys.platform == 'darwin' else 1024  # ru_maxrss is in bytes on macOS, in KiB elsewhere
    return proc.returncode, usage.ru_maxrss * scale / 1048576


def run(command: list[str], err_path: Path) -> tuple[int, float, float]:
    with open(err_path, 'wb') as err:
        t0 = time.perf_counter()
        proc = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=err)
        code, peak = peak_of(proc)
        return code, time.perf_counter() - t0, peak


def digest(path: Path) -> str | None:
    if not path.exists():
        return None
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for block in iter(lambda: f.read(1 << 20), b''):
            h.update(block)
    return h.hexdigest()[:16]


def main(argv: list[str]) -> int:
    args, tools, rounds, json_out = [], [], 3, None
    it = iter(argv)
    for a in it:
        if a == '--rounds':
            rounds = int(next(it))
        elif a == '--json':
            json_out = next(it)
        elif '=' in a and not a.startswith('-') and args:
            name, cmd = a.split('=', 1)
            tools.append((name, cmd))
        else:
            args.append(a)
    if len(args) != 1 or not tools:
        print(__doc__, file=sys.stderr)
        return 2
    root = Path(args[0])
    cases = sorted(d for d in root.iterdir() if (d / 'base.ifc').exists())
    if not cases:
        print(f'no case folders in {root}', file=sys.stderr)
        return 2

    runs = []
    with tempfile.TemporaryDirectory(prefix='bench-cli-') as tmp:
        out, err = Path(tmp) / 'merged.ifc', Path(tmp) / 'stderr.txt'
        for r in range(rounds):
            order = tools[r % len(tools):] + tools[:r % len(tools)]
            for case in cases:
                for name, cmd in order:
                    paths = {'base': case / 'base.ifc', 'ours': case / 'ours.ifc', 'theirs': case / 'theirs.ifc',
                             'out': out}
                    command = [part.format(**{k: str(v) for k, v in paths.items()}) for part in shlex.split(cmd)]
                    if out.exists():
                        out.unlink()
                    code, seconds, peak = run(command, err)
                    if code > 1:
                        tail = err.read_text('utf-8', 'replace').strip().splitlines()[-3:]
                        print(f'{case.name} {name}: exit {code}: ' + ' | '.join(tail), file=sys.stderr)
                    runs.append({'round': r + 1, 'case': case.name, 'tool': name, 'exit': code,
                                 'seconds': round(seconds, 3), 'peakMb': round(peak, 1), 'sha256': digest(out)})
                    print(f'round {r + 1} {case.name:<16} {name:<10} exit {code}  {seconds:8.2f} s  {peak:8.1f} MB',
                          flush=True)

    print()
    print(f"{'case':<16} {'tool':<10} {'exit':>4} {'seconds':>9} {'range':>15} {'x fastest':>9} {'peak MB':>8}  output")
    for case in cases:
        rows = []
        for name, _ in tools:
            mine = [x for x in runs if x['case'] == case.name and x['tool'] == name]
            secs = [x['seconds'] for x in mine]
            rows.append((name, sorted({x['exit'] for x in mine}), statistics.median(secs), min(secs), max(secs),
                         statistics.median(x['peakMb'] for x in mine), sorted({x['sha256'] or '-' for x in mine})))
        fastest = min(row[2] for row in rows)
        for name, exits, med, lo, hi, peak, shas in rows:
            print(f"{case.name:<16} {name:<10} {','.join(map(str, exits)):>4} {med:9.2f} {lo:7.2f}-{hi:<7.2f} "
                  f"{med / fastest:9.2f} {peak:8.1f}  {','.join(shas)}")
    if json_out:
        Path(json_out).write_text(json.dumps({'tools': dict(tools), 'rounds': rounds, 'runs': runs}, indent=1) + '\n',
                                  'utf-8')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
