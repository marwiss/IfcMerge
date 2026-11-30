# IFC Three-Way Merge

Git-like simple three-way merge of IFC STEP data.

Two descendants of an IFC file (ours and theirs) are merged against their common ancestor (base), entity instance by
entity instance (`#id=IFCTYPE(...);`): instances are matched by id, changes to different attributes of one instance
merge, additions on both sides are renumbered apart, members added to the same relationship merge as a set, and
everything else that both sides changed differently is reported as a structured conflict.

The three files must come from applications that edit IFC in place: they keep the id of every instance they read and
never give a new instance the id of a deleted one. A file that was exported anew has new ids throughout and cannot be
merged this way as it is; it can first be aligned to base, which moves every record that can be shown to be a base
instance back to that instance's id (`docs/rules.md` 14). Where an application swaps the ids of records without a GlobalId, or gives a deleted id to a new
record of the same class, the merge reads that as an edit and cannot tell (`docs/rules.md` 3).

**Status: trial.** This repository tests whether the method works as our own, small, dependency-free code. There are
two versions with the same behaviour, JavaScript for the browser and Python for a server, written from the same rules
and checked against the same corpus and against each other. The corpus has been run through ifcmerge as a black box:
of the 50 cases it has been run on, 25 agree with it and 25 differ on purpose, each with its reason.

## How the merge works

[`docs/rules.md`](docs/rules.md) is the contract between the two versions and is complete enough to implement from. In
short:

- **Reading** (2): files are read as ISO 10303-21 says, statement by statement, so a record may span lines, and
  whitespace, comments and line breaks are no changes. The encoding of each file is decided from its bytes: ASCII,
  UTF-8, or for older exporters a single-byte encoding such as Windows-1252, -1250 or -1251, chosen by which letters
  its words then spell; a caller can name it instead. Ids have at most 15 digits, so that both versions hold them
  exactly. A file that does not read is an error with its line, never a conflict.
- **Values** (1, 2.8): two values are equal when they mean the same. Strings compare after their backslash sequences
  are decoded and in Unicode NFC, so `'V\X\E4gg'`, `'V\X2\00E4\X0\gg'` and a raw `'Vägg'` are one value; numbers
  compare by value (`1.`, `1.0` and `1.E0`), and references by id (`#7` and `#007`). A side that only wrote its values
  in another form changes nothing, and the output keeps each value as it stood.
- **Matching** (3): `#n` in base, ours and theirs is the same instance. Each side has it unchanged, changed, deleted or
  added.
- **Additions** (4): when both sides added instances, the additions of one side (ours by default) get new ids above
  every id in use, and references to them are rewritten. Identical additions on both sides are written once. An id
  floor from the caller keeps new ids above ids that earlier versions used, and guards for STEP ids, which some
  applications keep in the file, are honoured.
- **Changes** (5): a record changed on one side is taken. When both sides changed it, the attributes merge one by one,
  and two different changes to one attribute are a conflict. Attributes that the IFC schema declares as sets of
  members (of relationships, property and quantity sets, layer assignments and the property sets of types) merge as
  sets, with tables generated from buildingSMART's EXPRESS schemas for IFC2X3, IFC4 and IFC4X3. Owner history
  resolves to the side that keeps its ids. A record whose GlobalId changes on one side is a conflict, because it reads
  as another object on the same id.
- **Deletions** (6, 7): a record deleted on one side and changed on the other is a conflict, and so is a reference,
  changed or added on one side, to an instance the other side deleted.
- **Header** (8): header records merge attribute by attribute like instances. A different `FILE_SCHEMA` on a side is a
  conflict on the whole file.
- **Conflicts** (9): every conflict is reported in a fixed form, with the kind, the id, the class, the attribute index
  and its name from the schema, the three values and who deleted what. A side that was written anew with other ids, or
  in another schema, gives one conflict on the whole file instead of many. Two records with one GlobalId from
  different sides are a conflict, and a delete-modify conflict says which records would share the GlobalId if the
  changed record were kept. On request the output is written anyway, with every conflict resolved to base.
- **Aligning a side written anew** (14): records are paired with base by GlobalId, then through the references of
  paired records when all their other text is equal, then loose records by their text; a record named with two
  partners pairs with none, and a record whose own text changed stays unpaired, so that the merge reads it as deleted
  and added and a guess never becomes a silent merge. The result is an edit in place of base that merges as usual.
  Aligning an edit in place undoes ids swapped between records without a GlobalId and shows ids given out again, at
  the price that changed records without a GlobalId read as deleted and added.
- **Output** (10): canonical records, one per line, in ascending id order, with base's line breaks, in UTF-8. The
  output follows the lowest edition of ISO 10303-21 among the inputs, so that every program that reads them reads it;
  below edition 3, raw characters in strings are written as `\X2\…\X0\`. On request the output gets the latest
  edition, 3, and every string is written again, with characters from U+0080 as escapes or raw in UTF-8 (which gives
  edition 3). The result depends only on the inputs and
  the options, and swapping ours and theirs gives the same file.

## Compared with ifcmerge

The method comes from ifcmerge by Bruno Postle
([github.com/brunopostle/ifcmerge](https://github.com/brunopostle/ifcmerge)), as its README and whitepaper describe it:
instances are matched by id, compared attribute by attribute, the additions of one side are renumbered so that they do
not collide, and lists of relationship members can merge as sets. IFC Three-Way Merge is an independent implementation of that
method, written from those two documents alone. No code, tests or test files of ifcmerge were read or copied; the rules
are written in our own words, the code is our own, and the corpus is made for this repository.

What IFC Three-Way Merge adds to the method:

- **Two versions with one behaviour**: a dependency-free JavaScript library for browsers and Web Workers, and a Python
  package with a command line that works as a git merge driver. A cross-check runs both on the corpus and on random
  cases and requires the same bytes, conflicts and errors.
- **A written contract and a corpus**: the rules in `docs/rules.md` and 62 cases with expected results, most of them
  with ifcmerge's own result next to ours.
- **A conflict report for a program to show and resolve**: attribute names from the schema, who deleted what, the
  records a kept change would duplicate a GlobalId with, resolved conflicts listed apart, and an optional partial
  output with every conflict resolved to base.
- **Safeguards for files that are no edit in place**: one conflict for a side written anew or in another schema, and
  conflicts for GlobalIds that change or are duplicated; a side written anew can be aligned to base and merged then.
- **Ids**: an id floor from the caller, guards for STEP ids, identical additions written once, and a limit on ids.
- **Text and numbers by value**: encodings decided per file, strings compared decoded and in NFC, numbers and
  references by value, and output in the lowest edition of ISO 10303-21 among the inputs.

Where the two give different results, `docs/rules.md` section 12 lists each case and why ours differs. The most
important ones:

- records over several lines, and whitespace or comments, are read as ISO 10303-21 allows instead of as changes;
- header changes on one side are kept, and two different changes to one header attribute are a conflict;
- an addition made the same way on both sides is written once, not twice with the same GlobalId;
- references inside strings are data and are not rewritten when ids are renumbered;
- two different changes to a complex record are a conflict instead of a lost instance;
- a guard for STEP ids is never moved, and only the highest one is written;
- a side written anew, a schema change, a GlobalId changed on one side and two records with one GlobalId are
  conflicts;
- a class change that keeps the GlobalId is taken as the same object, and attributes that the schema declares as
  membership sets merge as sets.

Where it is sound, IFC Three-Way Merge follows ifcmerge's results: the renumbering, the order of merged sets, owner history
resolved to the side that keeps its ids, references to deleted instances, and the output form. Its reports number
attributes from 0 and show values as written in each file; the test runners map one report onto the other when they
compare.

## Contents

| path | what |
| --- | --- |
| `docs/rules.md` | the merge rules, complete enough to implement from; section 12 has the decisions taken from ifcmerge's reference results, section 13 the interfaces |
| `src/ifc3way.js` | the JavaScript version: a classic script (no modules, no DOM) for browsers, Web Workers and Node's `vm`; one global `Ifc3Way` with `parse`, `createParser`, `merge` and `serialize` |
| `speedups/` | optional speedups for the Python version in Rust: the reading of the DATA section, with the same result |
| `python/` | the Python version: the package `ifc3way` (Python 3.10 or later, standard library only) with `parse`, `create_parser`, `merge` and `serialize`, and a command line |
| `corpus/` | 62 cases with `base.ifc`, `ours.ifc`, `theirs.ifc`, `case.json`, the expected result (`expected.ifc`, or `partial.ifc` for the partial output of a case that fails) and ifcmerge's reference result; see `corpus/README.md` |
| `bin/ifc3way.js` | the command line for Node, which loads `src/ifc3way.js` |
| `test/` | the test runners, the cross-check of the two versions, the corpus generator and the timing scripts |
| `CHANGELOG.md` | each release: whether `src/ifc3way.js` changed since the previous tag, its SHA-256 and what changed for a caller |
| `LICENSE` | the GNU Affero General Public License v3.0; `python/LICENSE` is the same text for the package |
| `tools/schema_tables.py` | writes the tables of set attributes and attribute names into both versions from buildingSMART's EXPRESS schemas, which are not in this repository (`docs/rules.md` 5.4, 9.1) |

## JavaScript

```js
const r = Ifc3Way.merge(baseBytes, oursBytes, theirsBytes, { renumber: 'ours' });  // Uint8Array or string in
// options also: edition 'lowest' | 'latest', strings 'keep' | 'escapedutf8' | 'rawutf8'
// r.ok, r.text (the merged file, as base came in, or null on conflicts), r.conflicts, r.resolved, r.renumbered,
// r.stats (with the encoding each input was read with, the output's edition and the strings written again)
```

The same script has a command line for Node (18 or later), with the arguments, options, exit codes and report of the
Python command line below; it needs nothing but a checkout of the repository:

```
node bin/ifc3way.js base.ifc ours.ifc theirs.ifc merged.ifc [--report report.json] [--encoding ours=windows-1250]
                    [--edition lowest|latest] [--strings keep|escapedutf8|rawutf8]
```

## Python

```python
import ifc3way

r = ifc3way.merge(base, ours, theirs, renumber='ours')  # bytes or str in, the same kind out
# r['ok'], r['text'] (the merged file, or None on conflicts), r['conflicts'], r['resolved'], r['renumbered'],
# r['stats']
```

```
python -m ifc3way base.ifc ours.ifc theirs.ifc merged.ifc [--report report.json] [--encoding ours=windows-1250]
                  [--edition lowest|latest] [--strings keep|escapedutf8|rawutf8] [--align ours|theirs]
```

`--align ours` aligns ours to base before the merge, for a side that was exported anew (`r = ifc3way.align(base,
side)` in Python, `Ifc3Way.align(base, side)` in JavaScript, gives the aligned text and the counts of pairs). The
command exits with 0 when the files merged, 1 on conflicts (the merged file is then not written, unless
`--partial` is given) and 2 when an input does not read. The report, the same object as above without the text, goes
to standard output or to the file of `--report`. The arguments have the order of a git merge driver, and
`merged.ifc` may be the same file as `ours.ifc`.

The package installs from a checkout with `pip install ./python`, or pinned to a release tag or a commit of the
repository:

```
pip install "git+https://github.com/marwiss/ifc-three-way-merge@v0.8.1#subdirectory=python"
```

The package is pure Python and needs nothing else, also in Pyodide. Optional speedups in Rust read large files about
three times as fast (a 176 MB model merges in 7 to 9 s instead of 16 to 19 s); `ifc3way` uses them when the same
version is installed and gives the same results without them. Wheels for Linux, Windows and macOS are attached to each
release from 0.8.0 (`pip install ifc_three_way_merge_speedups-<version>-...whl`), or build them with `pip install
./speedups` (needs Rust; the toolchain is pinned in `speedups/rust-toolchain.toml`). The release lists the wheels'
SHA-256 sums in `SHA256SUMS-speedups.txt`. The environment variable `IFC3WAY_PURE` turns them off; on input they do
not read as canonical statements, Python reads it as before.

## Using IFC Three-Way Merge with git

Git's own line merge cannot merge IFC files, so either command line can stand in for it, in either of two ways.
Both were tried with git 2.55 on Windows and gave the same file. The examples use Python; for Node, put
`node /path/to/ifc-three-way-merge/bin/ifc3way.js` where they say `python -m ifc3way`.

**As a merge driver**, which runs by itself in `git merge` for every IFC file. In the repository's `.gitattributes`:

```
*.ifc merge=ifc3way -text
```

and in its configuration (git writes the result over `%A`, ours):

```
git config merge.ifc3way.name "IFC three-way merge"
git config merge.ifc3way.driver "python -m ifc3way %O %A %B %A"
```

On conflicts the command exits with 1, git reports a conflict in the file and leaves ours in it, and the report (on
standard output, or with `--report FILE` in a file) lists every conflict.

**As a merge tool**, run by hand after git has stopped on a conflict:

```
git config --global mergetool.ifc3way.cmd 'python -m ifc3way "$BASE" "$LOCAL" "$REMOTE" "$MERGED"'
git config --global mergetool.ifc3way.trustExitCode true
git merge main                    # stops on the IFC file
git mergetool --tool=ifc3way
git commit
```

The side that keeps its ids is theirs (`%B`, `$REMOTE`, the branch merged in) by default, and ours is renumbered,
so that ids on the branch merged in stay as they are; `--renumber theirs` keeps ours instead. Owner history resolves
to the side that keeps its ids. To merge main into a working branch, the default keeps main's ids; to merge a working
branch into main, add `--renumber theirs` so that main's ids still stay (a second tool, for example
`mergetool.ifc3way-main.cmd` with `--renumber theirs`). In `git rebase` git swaps the roles: ours is the branch
rebased onto, so `--renumber theirs` keeps that branch's ids. When git stops, `git merge --abort` undoes the merge.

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
ifcmerge itself is only run as a black box, in a separate project, to produce reference results for the corpus, and
only its outputs (`reference.ifc` or `reference.txt` in each case folder) come into this repository.

## Licence

IFC Three-Way Merge is licensed under the GNU Affero General Public License v3.0 or later ([LICENSE](LICENSE)). The copyright
holder also lets [Dataspatium](https://github.com/marwiss/Dataspatium), the OpenCDE client that copies
`src/ifc3way.js`, use that copy under Dataspatium's own licence. The IFC schemas that the tables in both versions are
generated from are buildingSMART's and are not part of this repository.
