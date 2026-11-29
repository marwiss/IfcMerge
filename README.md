# IfcMerge

Git-like simple three-way merge of IFC STEP data.

Two descendants of an IFC file (ours and theirs) are merged against their common ancestor (base), entity instance by
entity instance (`#id=IFCTYPE(...);`): instances are matched by id, changes to different attributes of one instance
merge, additions on both sides are renumbered apart, members added to the same relationship merge as a set, and
everything else that both sides changed differently is reported as a structured conflict.

The three files must come from applications that edit IFC in place: they keep the id of every instance they read and
never give a new instance the id of a deleted one. A file that was exported anew has new ids throughout and cannot be
merged this way. Where an application swaps the ids of records without a GlobalId, or gives a deleted id to a new
record of the same class, the merge reads that as an edit and cannot tell (`docs/rules.md` 3).

**Status: trial.** This repository tests whether the method works as our own, small, dependency-free code. There are
two versions with the same behaviour, JavaScript for the browser and Python for a server, written from the same rules
and checked against the same corpus and against each other. The corpus has been run through ifcmerge as a black box:
of the 42 cases it has been run on, 25 agree with it and 17 differ on purpose, each with its reason.

## Contents

| path | what |
| --- | --- |
| `docs/rules.md` | the merge rules, complete enough to implement from; section 12 has the decisions taken from ifcmerge's reference results, section 13 the interfaces |
| `src/ifcmerge.js` | the JavaScript version: a classic script (no modules, no DOM) for browsers, Web Workers and Node's `vm`; one global `IfcMerge` with `parse`, `createParser`, `merge` and `serialize` |
| `python/` | the Python version: the package `ifcmerge_py` (Python 3.10 or later, standard library only) with `parse`, `create_parser`, `merge` and `serialize`, and a command line |
| `corpus/` | 44 cases with `base.ifc`, `ours.ifc`, `theirs.ifc`, `case.json`, the expected result (`expected.ifc`, or `partial.ifc` for the partial output of a case that fails) and ifcmerge's reference result; see `corpus/README.md` |
| `test/` | the test runners, the cross-check of the two versions, the corpus generator and the timing scripts |
| `CHANGELOG.md` | each release: whether `src/ifcmerge.js` changed since the previous tag, its SHA-256 and what changed for a caller |
| `LICENSE` | the GNU Affero General Public License v3.0; `python/LICENSE` is the same text for the package |
| `tools/schema_tables.py` | writes the tables of set attributes and attribute names into both versions from buildingSMART's EXPRESS schemas, which are not in this repository (`docs/rules.md` 5.4, 9.1) |

## JavaScript

```js
const r = IfcMerge.merge(baseText, oursText, theirsText, { renumber: 'ours' });
// r.ok, r.text (the merged file, or null on conflicts), r.conflicts, r.resolved, r.renumbered, r.stats
```

## Python

```python
import ifcmerge_py

r = ifcmerge_py.merge(base, ours, theirs, renumber='ours')  # bytes or str in, the same kind out
# r['ok'], r['text'] (the merged file, or None on conflicts), r['conflicts'], r['resolved'], r['renumbered'],
# r['stats']
```

```
python -m ifcmerge_py base.ifc ours.ifc theirs.ifc merged.ifc [--report report.json]
```

The command exits with 0 when the files merged, 1 on conflicts (the merged file is then not written, unless
`--partial` is given) and 2 when an input does not read. The report, the same object as above without the text, goes
to standard output or to the file of `--report`. The arguments have the order of a git merge driver, and
`merged.ifc` may be the same file as `ours.ifc`.

The package installs from a checkout with `pip install ./python`, or pinned to a release tag or a commit of the
repository:

```
pip install "git+https://github.com/marwiss/IfcMerge@v0.4.0#subdirectory=python"
```

## Tests

Node and Python (any current versions) are used as local checks; the JavaScript library needs neither.

```
node test/run.js            # every corpus case plus property checks, JavaScript
python -I test/run.py       # the same checks, Python, and the command line
python -I test/cross.py     # both versions on the corpus and on random cases: same bytes, conflicts and errors
node test/make-corpus.js    # rewrites corpus/ from the generator
node test/bench.js 50       # rough timing on a synthetic 50 MB model, generated in memory
node test/bench-real.js <model.ifc> [--scenario conflicts|clean] [--chunks]
python -I test/bench-real.py <model.ifc> [--scenario conflicts|clean]
                            # timing and peak memory on a real model, edited in memory (3 runs); the two print the
                            # same sha256 of the merged output
node test/bench-inputs.js --out DIR [--synthetic 2,6,12] [--model a.ifc ...]
                            # writes base, ours and theirs for synthetic and given models in three scenarios
python -I test/bench-cli.py DIR NAME='COMMAND {base} {ours} {theirs} {out}' ...
                            # times merge tools as programs on those folders: wall time, peak memory, exit code and
                            # output checksum, in turns; test/merge-files.js is a command line for the JavaScript
```

On a real model of 176 MB (IFC2X3, 3.6 million instances) with about a thousand changes, five hundred additions and
two hundred deletions on each side, the JavaScript version takes about 2 s and 1.1 GB, and the Python version about
12 s and 1.3 GB when it reads the files one at a time, as its command line does (1.9 GB with all three texts in
memory); the outputs are the same byte for byte.

## Clean room

The method follows the whitepaper of ifcmerge by Bruno Postle (github.com/brunopostle/ifcmerge, `docs/whitepaper.rst`)
and that project's README. Only those two documents were read. No code, tests or test files of ifcmerge were read or
taken. The rules are written in our own words, the code is our own, and the corpus is made for this repository.
ifcmerge itself is only run as a black box, in a separate project, to produce reference results for the corpus.

## Licence

IfcMerge is licensed under the GNU Affero General Public License v3.0 or later ([LICENSE](LICENSE)). The copyright
holder also lets [Dataspatium](https://github.com/marwiss/Dataspatium), the OpenCDE client that copies
`src/ifcmerge.js`, use that copy under Dataspatium's own licence. The IFC schemas that the tables in both versions are
generated from are buildingSMART's and are not part of this repository.
