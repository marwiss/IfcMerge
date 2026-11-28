# IfcMerge

Git-like simple three-way merge of IFC STEP data.

Two descendants of an IFC file (ours and theirs) are merged against their common ancestor (base), entity instance by
entity instance (`#id=IFCTYPE(...);`): instances are matched by id, changes to different attributes of one instance
merge, additions on both sides are renumbered apart, members added to the same relationship merge as a set, and
everything else that both sides changed differently is reported as a structured conflict.

**Status: trial.** This repository tests whether the method works as our own, small, dependency-free code. The first
variant is JavaScript; after measurements on large models, the core may move to Rust with WebAssembly and Python
bindings, or get a separate Python version written from the same rules and corpus. The corpus has been run through
ifcmerge as a black box: 15 of the cases with a reference agree with it, and 5 differ on purpose, each with its reason.

## Contents

| path | what |
| --- | --- |
| `docs/rules.md` | the merge rules, complete enough to implement from; section 12 has the decisions taken from ifcmerge's reference results |
| `src/ifcmerge.js` | the implementation: a classic script (no modules, no DOM) for browsers, Web Workers and Node's `vm`; one global `IfcMerge` with `parse`, `createParser`, `merge` and `serialize` |
| `corpus/` | 21 cases with `base.ifc`, `ours.ifc`, `theirs.ifc`, `case.json`, `expected.ifc` and ifcmerge's reference result; see `corpus/README.md` |
| `test/` | the Node test runner, the corpus generator and a timing script |

```js
const r = IfcMerge.merge(baseText, oursText, theirsText, { renumber: 'ours' });
// r.ok, r.text (the merged file, or null on conflicts), r.conflicts, r.stats
```

## Tests

Node (any current version) is used only as a local check; the library does not need it.

```
node test/run.js            # every corpus case plus property checks
node test/make-corpus.js    # rewrites corpus/ from the generator
node test/bench.js 50       # rough timing on a synthetic 50 MB model, generated in memory
node test/bench-real.js <model.ifc> [--scenario conflicts|clean] [--chunks]
                            # timing and peak memory on a real model, edited in memory (3 runs)
```

## Clean room

The method follows the whitepaper of ifcmerge by Bruno Postle (github.com/brunopostle/ifcmerge, `docs/whitepaper.rst`)
and that project's README. Only those two documents were read. No code, tests or test files of ifcmerge were read or
taken. The rules are written in our own words, the code is our own, and the corpus is made for this repository.
ifcmerge itself is only run as a black box, in a separate project, to produce reference results for the corpus.

## Licence

Not decided yet. The licence will be chosen if the trial works; until then no licence is granted.
