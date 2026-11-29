"""
The command line of IFC Three-Way Merge for Python:

    python -m ifc3way [options] base.ifc ours.ifc theirs.ifc merged.ifc

Exit code 0: merged, and merged.ifc is written. Exit code 1: conflicts; merged.ifc is left alone (with --partial it is
written with every conflict resolved to base). Exit code 2: an input does not read, or the command is used wrongly.
The report goes to standard output, or to the file given with --report, as JSON:

    {"ok": true|false, "conflicts": [...], "resolved": [...], "renumbered": [[old, new], ...], "stats": {...},
     "version": "..."}
    {"ok": false, "error": {"code": "...", "input": "base"|"ours"|"theirs"|null, "line": n|null, "message": "..."}}

The arguments have the order of a git merge driver (%O %A %B, with the result written over %A when merged.ifc names the
same file as ours.ifc): every input is read before anything is written, and the file is replaced in one step.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import stat
import sys
import tempfile

from .core import ENCODING_NAMES, MAX_ID, VERSION, IdRangeError, ParseError, align, merge, parse_input, share_statements

EXIT_MERGED, EXIT_CONFLICTS, EXIT_ERROR = 0, 1, 2


def _arguments(argv):
    p = argparse.ArgumentParser(prog='python -m ifc3way', description='Three-way merge of IFC STEP files.',
                                epilog='Exit code 0: merged; 1: conflicts; 2: invalid input or usage.')
    p.add_argument('base', help='the common ancestor')
    p.add_argument('ours', help='one descendant; its added entities get new ids when both sides added entities')
    p.add_argument('theirs', help='the other descendant; it keeps its ids')
    p.add_argument('merged', help='the file to write; it may be the same file as ours')
    p.add_argument('--renumber', choices=('ours', 'theirs'), default='ours',
                   help='the side whose added entities get new ids (default: ours)')
    p.add_argument('--no-set-merge', action='store_true', help='treat sets of references as plain values')
    p.add_argument('--no-resolve-owner-history', action='store_true',
                   help='report differing owner histories as conflicts instead of resolving them')
    p.add_argument('--id-floor', type=int, default=0, metavar='N',
                   help='give out new ids above N, the largest id that an earlier version of the file has had')
    p.add_argument('--encoding', action='append', default=[], metavar='INPUT=NAME',
                   help='the encoding of base, ours or theirs, for example ours=windows-1250 (rules 2.6); once per input')
    p.add_argument('--edition', choices=('lowest', 'latest'), default='lowest',
                   help='the edition of ISO 10303-21 of the output: the lowest among the inputs, or the latest, '
                        'edition 3 (default: lowest)')
    p.add_argument('--strings', choices=('keep', 'escapedutf8', 'rawutf8'), default='keep',
                   help='keep strings as they stand, or write all of them again, with characters from U+0080 as '
                        'escapes or raw in UTF-8 (which gives edition 3) (default: keep)')
    p.add_argument('--align', choices=('ours', 'theirs'),
                   help='align that side to base before the merge, for a side that was exported anew with other ids '
                        '(rules 14)')
    p.add_argument('--align-map', metavar='FILE',
                   help='with --align, write the ids of the aligned side as JSON pairs [side id, new id] to FILE')
    p.add_argument('--partial', action='store_true',
                   help='write the merged file also when there are conflicts, each resolved to base (exit code 1)')
    p.add_argument('--report', metavar='FILE', help='write the JSON report to FILE instead of standard output')
    p.add_argument('--version', action='version', version=VERSION)
    args = p.parse_args(argv)
    if args.align_map and not args.align:
        p.error('--align-map needs --align')
    if args.id_floor > MAX_ID:
        p.error(f'--id-floor must be at most {MAX_ID}')
    args.encodings = {}
    for item in args.encoding:
        key, _, name = item.partition('=')
        if key not in ('base', 'ours', 'theirs') or name not in ENCODING_NAMES:
            p.error(f'--encoding takes base, ours or theirs = one of {", ".join(ENCODING_NAMES)}')
        args.encodings[key] = name
    return args


def _is_device(path: str) -> bool:
    """Whether a path names a device, such as nul on Windows or /dev/null, which is written directly."""
    if os.name == 'nt':
        return re.fullmatch(r'(?i)nul|con|prn|aux|com[0-9]|lpt[0-9]', os.path.basename(path).split('.')[0]) is not None
    try:
        mode = os.stat(path).st_mode
    except OSError:
        return False
    return not stat.S_ISREG(mode) and not stat.S_ISDIR(mode)


def _write_atomically(path: str, data: bytes) -> None:
    """Writes the file beside its target and moves it into place, so that a reader never sees half a file."""
    if _is_device(path):
        with open(path, 'wb') as f:
            f.write(data)
        return
    folder = os.path.dirname(os.path.abspath(path))
    fd, tmp = tempfile.mkstemp(prefix='.ifc3way-', suffix='.tmp', dir=folder)
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(data)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _emit(report: dict, target) -> None:
    text = json.dumps(report, ensure_ascii=True, indent=2) + '\n'
    if target:
        _write_atomically(target, text.encode('ascii'))
    else:
        sys.stdout.write(text)


def _fail(args, code: str, message: str, input_=None, line=None) -> int:
    print(f'ifc3way: {message}', file=sys.stderr)
    try:
        _emit({'ok': False, 'error': {'code': code, 'input': input_, 'line': line, 'message': message}}, args.report)
    except OSError as e:
        print(f'ifc3way: cannot write the report: {e}', file=sys.stderr)
    return EXIT_ERROR


def main(argv=None) -> int:
    args = _arguments(argv)
    models = []
    for name in ('base', 'ours', 'theirs'):
        try:
            with open(getattr(args, name), 'rb') as f:
                text = f.read()
        except OSError as e:
            return _fail(args, 'IFC3WAY_IO', f'{name}: cannot read {getattr(args, name)}: {e.strerror or e}', name)
        try:
            model = parse_input(text, name, args.encodings.get(name))  # each text is let go once it is read
            models.append(share_statements(model, models[0]) if models else model)
        except ParseError as e:
            return _fail(args, e.code, str(e), e.input, e.line)
        del text
    aligned = None
    try:
        if args.align:  # the side written anew, moved to base's ids (rules 14)
            k = 1 if args.align == 'ours' else 2
            a = align(models[0], models[k], id_floor=args.id_floor, with_map=bool(args.align_map), as_model=True)
            models[k], aligned = share_statements(a['model'], models[0]), {'side': args.align, **a['stats']}
            if args.align_map:
                try:
                    _write_atomically(args.align_map, (json.dumps(a['map'], separators=(',', ':')) + '\n').encode('ascii'))
                except OSError as e:
                    return _fail(args, 'IFC3WAY_IO', f'cannot write {e.filename or args.align_map}: {e.strerror or e}')
            del a
        r = merge(*models, renumber=args.renumber, set_merge=not args.no_set_merge,
                  resolve_owner_history=not args.no_resolve_owner_history, partial=args.partial,
                  id_floor=args.id_floor, edition=args.edition, strings=args.strings)
    except IdRangeError as e:  # new ids beyond the largest id (rules 4.2)
        return _fail(args, e.code, str(e))
    del models
    try:
        if r['text'] is not None:
            _write_atomically(args.merged, r['text'])
        report = {'ok': r['ok'], 'conflicts': r['conflicts'], 'resolved': r['resolved'], 'renumbered': r['renumbered'],
                  'stats': r['stats'], 'version': VERSION}
        if aligned is not None:
            report['align'] = aligned
        _emit(report, args.report)
    except OSError as e:
        return _fail(args, 'IFC3WAY_IO', f'cannot write {e.filename or args.merged}: {e.strerror or e}')
    return EXIT_MERGED if r['ok'] else EXIT_CONFLICTS


if __name__ == '__main__':
    sys.exit(main())
