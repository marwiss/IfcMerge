# Timing and memory of align (rules 14) in Python, on a model and a side that test/bench-align.js wrote with --side
# (the model written anew with permuted ids). Aligned and merged with base, the side gives base again.
#
#   python -I -X utf8 test/bench-align.py <model.ifc> <side.ifc>
import hashlib
import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'python'))

import ifc3way as M  # noqa: E402


def main() -> int:
    if len(sys.argv) != 3:
        print('usage: python -I -X utf8 test/bench-align.py <model.ifc> <side.ifc>')
        return 2
    base, side = Path(sys.argv[1]).read_bytes(), Path(sys.argv[2]).read_bytes()
    t0 = time.perf_counter()
    a = M.align(base, side)
    t1 = time.perf_counter()
    m = M.merge(base, a['text'], base, partial=True)
    t2 = time.perf_counter()
    print(json.dumps({'stats': a['stats'], 'alignMs': round((t1 - t0) * 1000), 'mergeMs': round((t2 - t1) * 1000),
                      'merge': {'ok': m['ok'], 'conflicts': len(m['conflicts'])},
                      'sameAsBase': m['text'] == M.serialize(M.parse(base)),
                      'aligned': hashlib.sha256(a['text']).hexdigest()[:16]}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
